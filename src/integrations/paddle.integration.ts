import { getPaddleClient } from "../libs/paddle";
import { env } from "../configs/env";
import { ApiError } from "../utils/api-error";

interface CheckoutParams {
  paymentId: string;
  userId: string;
  priceId: string;
}

export interface PaddleTransactionData {
  id: string;
  status: string;
  customData?: {
    paymentId?: string;
    userId?: string;
  } | null;
  currencyCode: string;
  details?: {
    totals?: {
      subtotal?: string;
      currencyCode?: string;
    };
  } | null;
}

export async function createCheckoutSession(
  params: CheckoutParams
): Promise<{ id: string; url: string }> {
  const client = getPaddleClient();

  // if (!env.PADDLE_CHECKOUT_URL) {
  //   throw new ApiError(
  //     503,
  //     "Paddle checkout URL is not configured",
  //     "PAYMENTS_NOT_CONFIGURED"
  //   );
  // }

  console.log("createCheckoutSession", params);

  try {
    const transaction = await client.transactions.create({
      items: [
        {
          priceId: params.priceId,
          quantity: 1,
        },
      ],

      customData: {
        paymentId: params.paymentId,
        userId: params.userId,
      },

      checkout: {
        // url: env.PADDLE_CHECKOUT_URL,
        url: `https://socialscope.co/checkout?paymentId=${params.paymentId}`,
      },
    });

    if (!transaction.checkout?.url) {
      throw ApiError.badGateway("Paddle did not return a checkout URL");
    }

    console.log("Paddle transaction created:", transaction);

    return {
      id: transaction.id,
      url: transaction.checkout.url,
    };
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }

    throw error;
  }
}

/**
 * Verify Paddle webhook signature and parse the event.
 */
export async function constructWebhookEvent(
  rawBody: Buffer,
  signature: string | undefined
) {
  if (!env.PADDLE_WEBHOOK_SECRET) {
    throw new ApiError(
      503,
      "Webhook secret not configured",
      "PAYMENTS_NOT_CONFIGURED"
    );
  }
  console.log("constructWebhookEvent", { rawBody, signature });
  if (!signature) {
    throw ApiError.badRequest("Missing Paddle signature");
  }

  if (!Buffer.isBuffer(rawBody)) {
    throw ApiError.badRequest("Invalid webhook body");
  }

  try {
    const client = getPaddleClient();

    return await client.webhooks.unmarshal(
      rawBody.toString("utf8"),
      env.PADDLE_WEBHOOK_SECRET,
      signature
    );
  } catch {
    throw ApiError.badRequest("Invalid Paddle signature");
  }
}
