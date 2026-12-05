// import type Stripe from "stripe";
import {
  constructWebhookEvent,
  createCheckoutSession,
  type PaddleTransactionData,
} from "../integrations/paddle.integration";
import { appConfig } from "../configs/app.config";
import { env, isProd, paymentsMocked } from "../configs/env";
import { sequelize } from "../configs/database";
import { CreatorProfile, Payment, SocialAccount, User } from "../models";
// import {
//   constructWebhookEvent,
//   createCheckoutSession,
// } from "../integrations/stripe.integration";
import { logger } from "../libs/logger";
import { ApiError } from "../utils/api-error";
import type { AuthUser } from "../types";
import type { CheckoutInput } from "../validations/payment.validation";
import { creatorService } from "./creator.service";

export class PaymentService {
  async createCheckout(authUser: AuthUser, input: CheckoutInput) {
    const user = await User.findByPk(authUser.id);
    if (!user) throw ApiError.unauthorized();

    if (input.purpose === "creator_registration")
      return this.creatorRegistrationCheckout(user);

    if (user.role !== "brand")
      throw ApiError.forbidden("Search packs are available to brand accounts");
    const pkg = appConfig.searchCreditPackages.find(
      (p) => p.id === input.packageId
    );
    if (!pkg)
      throw ApiError.validation([
        { field: "packageId", message: "Unknown package" },
      ]);

    const payment = await Payment.create({
      userId: user.id,
      purpose: "search_credits",
      amountCents: pkg.priceCents,
      currency: appConfig.currency,
      credits: pkg.credits,
      packageId: pkg.id,
      provider: paymentsMocked ? "mock" : "stripe",
    });
    return this.startCheckout(
      payment,
      user,
      `${pkg.name} search pack`,
      `${pkg.credits} creator searches`
    );
  }

  async listMine(userId: string) {
    return Payment.findAll({
      where: { userId },
      attributes: { exclude: ["providerSessionId", "metadata"] },
      order: [["createdAt", "DESC"]],
      limit: 100,
    });
  }

  async getMine(userId: string, id: string) {
    const payment = await Payment.findOne({
      where: { id, userId },
      attributes: { exclude: ["providerSessionId", "metadata"] },
    });
    if (!payment) throw ApiError.notFound("Payment not found");
    return payment;
  }

  /** Dev helper: simulates a successful checkout when Stripe is not configured. */
  async confirmMock(userId: string, id: string) {
    if (!paymentsMocked || isProd) throw ApiError.notFound();
    const payment = await Payment.findOne({ where: { id, userId } });
    if (!payment) throw ApiError.notFound("Payment not found");
    await this.fulfill(payment.id, `mock_${Date.now()}`);
    return this.getMine(userId, id);
  }

  async handlePaddleWebhook(rawBody: Buffer, signature: string | undefined) {
    const event = await constructWebhookEvent(rawBody, signature);

    const data = event.data as unknown as PaddleTransactionData;

    switch (event.eventType) {
      case "transaction.completed": {
        const payment = await this.validatePaddleTransaction(data);

        await this.fulfill(payment.id, data.id);

        break;
      }

      case "transaction.canceled": {
        if (!data.customData?.paymentId) {
          logger.warn("Paddle cancellation without paymentId");
          break;
        }

        await Payment.update(
          { status: "cancelled" },
          {
            where: {
              id: data.customData.paymentId,
              provider: "paddle",
              providerSessionId: data.id,
              status: "pending",
            },
          }
        );

        break;
      }

      case "transaction.payment_failed": {
        // A failed payment attempt is not necessarily a
        // permanently failed transaction.
        logger.warn(`Paddle payment attempt failed for transaction ${data.id}`);

        break;
      }

      case "transaction.past_due": {
        logger.warn(`Paddle transaction is past due: ${data.id}`);

        break;
      }

      default: {
        logger.debug(`Unhandled Paddle event ${event.eventType}`);
      }
    }

    return { received: true };
  }

  /** Idempotent: safe to call multiple times for the same payment (webhook retries). */
  async fulfill(paymentId: string, providerPaymentId: string | null) {
    await sequelize.transaction(async (transaction) => {
      const payment = await Payment.findByPk(paymentId, {
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      if (!payment) throw ApiError.notFound("Payment not found");
      if (payment.status === "succeeded") return;

      payment.status = "succeeded";
      payment.paidAt = new Date();
      payment.providerPaymentId = providerPaymentId;
      await payment.save({ transaction });

      if (payment.purpose === "creator_registration") {
        await CreatorProfile.update(
          { isListed: true, listedAt: new Date() },
          { where: { userId: payment.userId }, transaction }
        );
      } else {
        await User.increment("searchCredits", {
          by: payment.credits,
          where: { id: payment.userId },
          transaction,
        });
      }
    });
    logger.info(`Payment ${paymentId} fulfilled`);
  }

  // ---------------------------------------------------------------------------

  private async creatorRegistrationCheckout(user: User) {
    if (user.role !== "creator")
      throw ApiError.forbidden("Only creators can activate a creator listing");
    const profile = await CreatorProfile.findOne({
      where: { userId: user.id },
      include: [
        { model: SocialAccount, as: "socialAccounts", attributes: ["id"] },
      ],
    });
    if (!profile) throw ApiError.notFound("Creator profile not found");
    if (profile.isListed)
      throw ApiError.conflict("Your profile is already listed");

    const checklist = creatorService.listingChecklist(profile);
    if (!checklist.ready) {
      throw ApiError.validation(
        checklist.items
          .filter((i) => !i.done)
          .map((i) => ({ field: i.key, message: i.label })),
        "Complete your profile before activating your listing"
      );
    }

    // Record the creator's explicit consent to publish their profile and stats (checked before go-live)
    await profile.update({ publishConsentAt: new Date() });

    // Founding creators (launch promo) and a zero fee skip the checkout entirely
    const foundingUsed =
      appConfig.foundingCreatorFreeSlots > 0
        ? await CreatorProfile.count({ where: { isFounding: true } })
        : 0;
    const isFounding = foundingUsed < appConfig.foundingCreatorFreeSlots;
    if (isFounding || appConfig.creatorRegistrationFeeCents === 0) {
      await sequelize.transaction(async (transaction) => {
        await Payment.create(
          {
            userId: user.id,
            purpose: "creator_registration",
            status: "succeeded",
            amountCents: 0,
            currency: appConfig.currency,
            provider: "founding",
            paidAt: new Date(),
            metadata: {
              reason: isFounding ? "founding_creator" : "free_listing",
            },
          },
          { transaction }
        );
        await profile.update(
          { isListed: true, isFounding, listedAt: new Date() },
          { transaction }
        );
      });
      return { activated: true, checkoutUrl: null, paymentId: null };
    }

    const payment = await Payment.create({
      userId: user.id,
      purpose: "creator_registration",
      amountCents: appConfig.creatorRegistrationFeeCents,
      currency: appConfig.currency,
      provider: paymentsMocked ? "mock" : "stripe",
    });
    return this.startCheckout(
      payment,
      user,
      `${env.APP_NAME} creator listing`,
      "One-time verified creator registration fee"
    );
  }

  private async startCheckout(
    payment: Payment,
    user: User,
    _name: string,
    _description: string
  ) {
    console.log("paymentsMocked", paymentsMocked);
    console.log("payment", payment);

    if (paymentsMocked) {
      return {
        activated: false,
        paymentId: payment.id,
        checkoutUrl: `${env.FRONTEND_URL}/checkout/mock?paymentId=${payment.id}`,
      };
    }

    const priceId = this.getPaddlePriceId(payment.purpose, payment.packageId);

    console.log("priceId", priceId);
    const session = await createCheckoutSession({
      paymentId: payment.id,
      userId: user.id,
      priceId,
    });

    await payment.update({
      provider: "paddle",
      providerSessionId: session.id,
    });

    return {
      activated: false,
      paymentId: payment.id,
      checkoutUrl: session.url,
    };
  }
  private getPaddlePriceId(
    purpose: "creator_registration" | "search_credits",
    packageId?: string | null
  ): string {
    const priceIds: Record<string, string | undefined> = {
      creator_registration: "pri_01m8ckt6nd0f5kkey9xhkjw31n",

      starter: env.PADDLE_SEARCH_STARTER_PRICE_ID,
      growth: env.PADDLE_SEARCH_GROWTH_PRICE_ID,
      agency: env.PADDLE_SEARCH_AGENCY_PRICE_ID,
    };

    const key =
      purpose === "creator_registration" ? "creator_registration" : packageId;

    const priceId = key ? priceIds[key] : undefined;

    if (!priceId) {
      throw new ApiError(
        503,
        `Paddle price is not configured for ${key}`,
        "PAYMENTS_NOT_CONFIGURED"
      );
    }

    return priceId;
  }

  private async validatePaddleTransaction(data: PaddleTransactionData) {
    const paymentId = data.customData?.paymentId;
    const userId = data.customData?.userId;

    if (!paymentId || !userId) {
      throw ApiError.badRequest(
        "Missing payment metadata in Paddle transaction"
      );
    }

    const payment = await Payment.findByPk(paymentId);

    if (!payment) {
      throw ApiError.notFound("Payment not found");
    }

    if (payment.userId !== userId) {
      throw ApiError.badRequest("Payment user mismatch");
    }

    if (payment.provider !== "paddle") {
      throw ApiError.badRequest("Invalid payment provider");
    }

    if (payment.providerSessionId !== data.id) {
      throw ApiError.badRequest("Paddle transaction ID mismatch");
    }

    if (data.status !== "completed") {
      throw ApiError.badRequest("Paddle transaction is not completed");
    }

    if (data.currencyCode.toLowerCase() !== payment.currency.toLowerCase()) {
      throw ApiError.badRequest("Payment currency mismatch");
    }

    const subtotal = data.details?.totals?.subtotal;

    if (subtotal == null || BigInt(subtotal) !== BigInt(payment.amountCents)) {
      throw ApiError.badRequest("Payment amount mismatch");
    }

    return payment;
  }
}

export const paymentService = new PaymentService();
