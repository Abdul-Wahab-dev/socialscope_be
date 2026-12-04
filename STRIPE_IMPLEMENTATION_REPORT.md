# Stripe Implementation Report for Paddle Migration

## 1. Project and payment context

- Backend: Node.js 20+, TypeScript, Express 5
- Database: PostgreSQL through Sequelize
- Stripe SDK dependency: `stripe` `^22.6.2`
- Primary payment service: `src/services/payment.service.ts`
- Stripe SDK integration: `src/integrations/stripe.integration.ts`
- Stripe client: `src/libs/stripe.ts`
- Payment HTTP controller/routes: `src/controllers/payment.controller.ts`, `src/routes/payment.routes.ts`
- Payment database model: `src/models/payment.model.ts`
- Payment schema: `migrations/sqls/20260925195809-create-brand-search-payments-up.sql`

The project supports two paid purposes:

1. `creator_registration` — a creator pays a one-time listing fee to set `CreatorProfile.isListed` to `true`.
2. `search_credits` — a brand buys a search-credit package, which increments `User.searchCredits` after payment.

Free-payment cases also exist:

- The first configured number of creators can receive a free “founding creator” listing.
- A creator listing configured at a zero fee is activated for free.
- These bypass the payment gateway and create a succeeded `payments` record with provider `founding`.

Development without Stripe credentials uses a mock payment flow. Real payments are only enabled when `STRIPE_SECRET_KEY` is present.

## 2. Environment configuration

Environment variables are parsed and validated in `src/configs/env.ts`:

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `CURRENCY` (defaults to `usd`)
- `CREATOR_REGISTRATION_FEE_CENTS` (defaults to `300`)
- `FRONTEND_URL`
- `API_PREFIX`
- `APP_NAME`

The example environment file documents Stripe settings in `.env.example`:

```env
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
```

The mode is derived once:

```ts
export const paymentsMocked = !env.STRIPE_SECRET_KEY;
```

Therefore:

- missing Stripe secret key → mock mode;
- Stripe secret key present → Stripe mode;
- production never permits the mock confirmation endpoint.

`src/services/meta.service.ts` exposes the mode publicly as:

```json
{
  "paymentsMode": "mock" // or "stripe"
}
```

For a Paddle migration, use the equivalent Paddle mode variables and public mode value, e.g. `paddle` instead of `mock`/`stripe`, unless backward compatibility requires preserving current frontend values.

## 3. Stripe client initialization

`src/libs/stripe.ts` initializes the SDK:

```ts
import Stripe from "stripe";
import { env } from "../configs/env";

export const stripe: Stripe | null = env.STRIPE_SECRET_KEY
  ? new Stripe(env.STRIPE_SECRET_KEY)
  : null;
```

The integration layer returns a `503 PAYMENTS_NOT_CONFIGURED` error if a payment operation is attempted while no client exists.

## 4. Payment catalog and API contract

Search-credit packages are configured in `src/configs/app.config.ts`:

| Package ID | Name    | Credits |       Price |
| ---------- | ------- | ------: | ----------: |
| `starter`  | Starter |      30 |   500 cents |
| `growth`   | Growth  |     100 | 1,200 cents |
| `agency`   | Agency  |     300 | 3,000 cents |

The checkout request uses Zod in `src/validations/payment.validation.ts`.

Creator registration:

```json
{
  "purpose": "creator_registration",
  "publishConsent": true
}
```

Search credits:

```json
{
  "purpose": "search_credits",
  "packageId": "starter"
}
```

Authenticated endpoint:

- `POST /api/v1/payments/checkout`
- Authentication required by `src/routes/payment.routes.ts`
- Zod validation required
- Response status: `201`
- Standard success envelope:

```json
{
  "success": true,
  "data": {
    "activated": false,
    "paymentId": "uuid",
    "checkoutUrl": "https://checkout.stripe.com/..."
  }
}
```

Free creator activation may return:

```json
{
  "success": true,
  "data": {
    "activated": true,
    "paymentId": null,
    "checkoutUrl": null
  }
}
```

Other payment endpoints:

- `GET /api/v1/payments` — list the current user's 100 most recent payments
- `GET /api/v1/payments/:id` — retrieve one owned payment
- `POST /api/v1/payments/:id/mock-confirm` — development-only mock success operation
- `POST /api/v1/payments/webhook` — provider webhook, outside normal authenticated routes

Payment list/detail responses deliberately exclude `providerSessionId` and `metadata`.

## 5. Checkout-session creation

`src/integrations/stripe.integration.ts` exposes `createCheckoutSession(p)`.

Input fields:

- `paymentId`
- `userId`
- `email`
- `name`
- `description`
- `amountCents`
- `currency`
- `successUrl`
- `cancelUrl`

Stripe Checkout is created with:

- mode: `payment`
- customer email
- one quantity-one line item
- amount in minor units
- currency from application configuration
- 1-hour session expiration
- success and cancel URLs
- internal metadata linking the session to the SocialScope payment row
- idempotency key based on `paymentId`

Relevant Stripe calls:

```ts
client().checkout.sessions.create(
  {
    mode: "payment",
    customer_email: p.email,
    client_reference_id: p.paymentId,
    metadata: { paymentId: p.paymentId, userId: p.userId },
    payment_intent_data: {
      metadata: { paymentId: p.paymentId },
    },
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: p.currency,
          unit_amount: p.amountCents,
          product_data: {
            name: p.name,
            description: p.description,
          },
        },
      },
    ],
    success_url: p.successUrl,
    cancel_url: p.cancelUrl,
    expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
  },
  { idempotencyKey: `checkout_${p.paymentId}` }
);
```

The generated Stripe Checkout session ID is persisted as `payment.providerSessionId`.

The success and cancellation URLs are generated as:

- `{FRONTEND_URL}/checkout/success?paymentId={payment.id}`
- `{FRONTEND_URL}/checkout/cancelled?paymentId={payment.id}`

The frontend must not treat browser redirect success as payment confirmation. The backend fulfillment authority is the webhook and database transaction.

For Paddle, the requested report should specify an equivalent provider checkout transaction containing:

- an internal payment ID,
- user ID,
- email,
- product name and description,
- amount in minor units,
- currency,
- success/cancel URLs,
- custom data/metadata for `paymentId` and `userId`,
- provider transaction/session ID persistence,
- an idempotency/retry strategy,
- provider-native cancellation or expiration behavior.

## 6. Payment record lifecycle

The `payments` table has these relevant fields:

- `id`
- `user_id`
- `purpose`
- `status`
- `amount_cents`
- `currency`
- `credits`
- `package_id`
- `provider`
- `provider_session_id`
- `provider_payment_id`
- `paid_at`
- `metadata`
- `created_at`
- `updated_at`

Enums:

- purpose: `creator_registration`, `search_credits`
- status: `pending`, `succeeded`, `failed`, `cancelled`

The Sequelize model in `src/models/payment.model.ts` mirrors this schema.

A normal paid checkout creates a payment first with status `pending`, then creates the provider checkout. This guarantees a local record exists before redirecting the user.

Provider values:

- `stripe` — hosted Stripe Checkout
- `mock` — development checkout simulation
- `founding` — free activation, whether founding-slot or zero fee

One codebase-compatible Paddle migration should add `paddle` to provider representation and preserve existing provider values for migration compatibility.

## 7. Creator registration flow

`PaymentService.creatorRegistrationCheckout()` performs these checks:

1. The authenticated user must have role `creator`.
2. A `CreatorProfile` must exist for the user.
3. The profile must not already be listed.
4. The profile listing checklist must be ready.
5. Publish consent is recorded on `publishConsentAt`.

The checklist comes from `creatorService.listingChecklist(profile)` and validates that required profile data and social-account requirements are complete.

Free cases:

- if a configured founding slot is available, or
- if `creatorRegistrationFeeCents === 0`

then the backend creates a succeeded `payments` row and sets the profile:

- `isListed: true`
- `isFounding`
- `listedAt: now`

No provider checkout or webhook is needed.

For a paid case, the service creates:

- purpose `creator_registration`
- amount `CREATOR_REGISTRATION_FEE_CENTS`
- currency `CURRENCY`
- provider `mock` or `stripe`

and then calls the shared checkout starter.

## 8. Search-credit purchase flow

`PaymentService.createCheckout()` validates that:

1. the user exists;
2. the purpose is a valid checkout purpose;
3. the user role is `brand` for search-credit purchases;
4. the package ID exists in `appConfig.searchCreditPackages`.

For a valid package, the backend creates a `pending` payment with:

- purpose `search_credits`
- package ID
- credit count
- package price in cents
- configured currency
- provider `mock` or `stripe`

It then invokes the shared checkout starter.

## 9. Mock payment flow

If `paymentsMocked` is true:

- no provider API is called;
- the backend returns:

```text
{FRONTEND_URL}/checkout/mock?paymentId={payment.id}
```

- a frontend mock page calls:
  `POST /api/v1/payments/{paymentId}/mock-confirm`
- the endpoint rejects mock confirmation in production;
- it loads the owned payment;
- it calls the same `fulfill()` method used by the Stripe webhook.

Mock confirmation uses `providerPaymentId = mock_${timestamp}`.

The mock flow exists for local development only and must not be exposed by the Paddle implementation in production.

## 10. Webhook mounting and raw body requirement

In `src/app.ts`, the webhook route is mounted before `express.json()`:

```ts
app.post(
  `${env.API_PREFIX}/payments/webhook`,
  express.raw({ type: "application/json", limit: "1mb" }),
  stripeWebhook
);
```

This is required because Stripe signature verification uses the exact unparsed request bytes.

The route is not under `authenticate`, and it is mounted outside normal JSON middleware.

### Expected local and deployed webhook configuration

- Local: `stripe listen --forward-to localhost:4000/api/v1/payments/webhook`
- Production: configure a Stripe webhook for the deployed `/api/v1/payments/webhook`

The README requires these events:

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`
- `checkout.session.expired`

For Paddle, preserve the raw request bytes and verify the vendor signature using Paddle's recommended cryptographic verification mechanism before processing events.

## 11. Stripe webhook signature verification

`constructWebhookEvent(rawBody, signature)` in `src/integrations/stripe.integration.ts`:

1. returns `503 PAYMENTS_NOT_CONFIGURED` if `STRIPE_WEBHOOK_SECRET` is absent;
2. returns `400 Missing Stripe signature` if the header is absent;
3. uses `stripe.webhooks.constructEvent(...)` with:
   - raw body;
   - `stripe-signature` header;
   - webhook secret;
4. converts verification or parsing failure to `400 Invalid Stripe signature`.

The controller reads the raw body and header:

```ts
export const stripeWebhook = async (req: Request, res: Response) => {
  const result = await paymentService.handleStripeWebhook(
    req.body as Buffer,
    req.get("stripe-signature")
  );
  res.json(result);
};
```

## 12. Stripe event handling

`PaymentService.handleStripeWebhook()` switches on `event.type`.

### Successful payment events

Handled as success:

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`

It casts the Stripe object to `Stripe.Checkout.Session`, requires:

- `session.payment_status === "paid"`; and
- `session.metadata.paymentId`.

Provider payment ID resolution:

```ts
const providerPaymentId =
  typeof session.payment_intent === "string"
    ? session.payment_intent
    : (session.payment_intent?.id ?? null);
```

It then calls:

```ts
fulfill(session.metadata.paymentId, providerPaymentId);
```

### Expired/cancelled/failed events

Handled:

- `checkout.session.expired` → local status `cancelled`
- `checkout.session.async_payment_failed` → local status `failed`

The update only changes rows that are still `pending`, preventing an expired event from overriding a later successful fulfillment.

Unhandled events are logged but not returned as an error:

```ts
logger.debug(`Unhandled Stripe event ${event.type}`);
```

The webhook response is:

```json
{ "received": true }
```

Paddle event implementation should use the same pattern: verify first, extract internal payment ID from trusted custom data/metadata, handle a successful transaction once, and handle cancellation/failure/expiration only while the local row is pending.

## 13. Idempotent fulfillment and business effects

`PaymentService.fulfill()` is the central payment-success implementation.

It runs inside a Sequelize/PostgreSQL transaction and locks the payment row:

```ts
await sequelize.transaction(async (transaction) => {
  const payment = await Payment.findByPk(paymentId, {
    lock: transaction.LOCK.UPDATE,
    transaction,
  });

  if (!payment) throw ApiError.notFound("Payment not found");
  if (payment.status === "succeeded") return;

  // update payment, then apply business effects
});
```

On success:

- status becomes `succeeded`;
- `paidAt` becomes the server current time;
- `providerPaymentId` stores the provider's payment/transaction ID;
- the database transaction is committed.

For `creator_registration`:

- `CreatorProfile.isListed = true`
- `listedAt = now`
- `userId` must match the payment row

For `search_credits`:

- increments `User.searchCredits` by `payment.credits`

The row lock and success-status guard make repeated webhook delivery safe. This also makes the fulfillment logic reusable by mock confirmation.

A Paddle implementation must keep fulfillment behind a row lock and avoid granting credits or listing a profile outside the transaction.

## 14. Failure and status behavior

A payment only becomes failed/cancelled when a provider event explicitly updates a row with status `pending`.

The backend does not expose Stripe secrets or session/payment provider IDs in normal payment list/detail responses.

Provider checkout creation errors propagate through the normal API error middleware.

Missing provider configuration causes `503` with code `PAYMENTS_NOT_CONFIGURED`.

Invalid webhook signatures and missing signature headers return `400`-level validation/payment errors.

## 15. Database migration and model changes

No provider-specific migration columns need to be removed for Paddle. The existing generic schema is suitable as a migration base:

- `provider_session_id`
- `provider_payment_id`
- `provider`
- `metadata`

For Paddle migration, verify whether Paddle IDs exceed 255 characters. If so, create a migration that increases these string limits. Provider-specific endpoint names and event names should be isolated in integration code, not duplicated throughout the service.

## 16. Paddle migration requirements for ChatGPT

The generated Paddle implementation should preserve these project-level abstractions and behavior:

1. Keep `createCheckout`, `fulfill`, `listMine`, `getMine`, and payment purpose rules at the service layer.
2. Replace only the provider client/integration details where practical.
3. Support mock, Paddle, and founding/free provider values.
4. Create a local pending payment before requesting provider checkout.
5. Persist the provider transaction/session ID after checkout creation.
6. Verify Paddle webhook signatures over raw request bytes.
7. Mount the webhook before JSON body parsing.
8. Keep provider custom data containing at least `paymentId` and `userId`.
9. Resolve the provider payment/transaction ID safely for storage.
10. Fulfill success only after verifying the transaction is paid/succeeded and belongs to the local payment.
11. Do not fulfill merely because the browser returned to the success URL.
12. Use one PostgreSQL transaction for status and business effects.
13. Lock the payment row and return without duplicate fulfillment if already succeeded.
14. Update pending payments to failed/cancelled on provider cancellation/failure/expiration events.
15. Treat retries and duplicate webhook delivery as normal, not errors.
16. Preserve existing API response envelopes and endpoint names unless an explicit breaking frontend change is requested.
17. Prevent mock confirmation in production.
18. Exclude provider session ID and metadata from user-facing payment list/detail responses.
19. Add provider-specific environment variables, e.g. Paddle API key, webhook signing secret, and environment/sandbox configuration.
20. Add Paddle to public `paymentsMode` while maintaining an explicit and testable mock mode.
21. Add a migration for provider enum/model constraints if provider is implemented as a database enum or constrained value.
22. Add tests for checkout creation, signature verification, success fulfillment, duplicate delivery, failure/cancellation, free cases, and mock mode.

## 17. Suggested Paddle implementation boundaries

A Paddle migration should use a structure equivalent to:

```text
src/libs/paddle.ts                         Paddle SDK/client initialization
src/integrations/paddle.integration.ts     Paddle checkout and webhook verification
src/services/payment.service.ts            Provider-neutral payment lifecycle and fulfillment
src/controllers/payment.controller.ts      HTTP endpoints
src/routes/payment.routes.ts               Authenticated payment endpoints
src/app.ts                                 Raw Paddle webhook route before JSON parsing
src/configs/env.ts                         Paddle credentials and mode
src/models/payment.model.ts                 Generic payment storage
migrations/...                             Provider constraints/index updates if required
```

The recommended contract for the Paddle integration module is:

```ts
interface CheckoutParams {
  paymentId: string;
  userId: string;
  email: string;
  name: string;
  description: string;
  amountCents: number;
  currency: string;
  successUrl: string;
  cancelUrl: string;
}

createCheckoutSession(params): Promise<{ id: string; url: string }>
constructWebhookEvent(rawBody: Buffer, headers: unknown): PaddleEvent
```

Exact Paddle types and SDK methods should be adapted to the installed Paddle SDK or REST API version.

## 18. Security checklist for Paddle migration

- Never trust the browser success redirect to grant entitlements.
- Verify Paddle webhook signatures and timestamps.
- Keep Paddle secrets only in server environment variables.
- Store the internal `paymentId` in Paddle custom data, not in client-controlled application state.
- Validate that the Paddle transaction and local payment are in an allowed status and that currency/amount match where practical.
- Prevent cross-user fulfillment: load and authorize by internal payment/user data carefully.
- Use idempotency for checkout creation and duplicate processing for webhooks.
- Apply row locking and a unique provider transaction ID strategy where appropriate.
- Return a provider success acknowledgment only after local event processing succeeds.
- Log provider event IDs and local payment IDs without logging secrets or sensitive customer data.
- Preserve the 1 MB raw webhook body limit unless provider payloads require an explicitly justified increase.

## 19. Key files to share with ChatGPT

For implementation in ChatGPT, share this report together with:

- `src/services/payment.service.ts`
- `src/integrations/stripe.integration.ts`
- `src/libs/stripe.ts`
- `src/controllers/payment.controller.ts`
- `src/routes/payment.routes.ts`
- `src/app.ts`
- `src/models/payment.model.ts`
- `src/configs/env.ts`
- `src/configs/app.config.ts`
- `src/validations/payment.validation.ts`
- `src/types/index.ts`
- `src/services/meta.service.ts`
- `migrations/sqls/20260925195809-create-brand-search-payments-up.sql`
- `package.json`
- `.env.example`

## 20. Suggested prompt to send to ChatGPT

```text
Using the attached Stripe implementation report and relevant source files, replace Stripe with Paddle while preserving all existing SocialScope business behavior and API compatibility.

Requirements:
- Keep the existing payment purposes, data model, checkout endpoints, mock development mode, and fulfillment behavior.
- Use provider-neutral abstractions in payment.service.ts.
- Add a Paddle SDK/REST integration module and Paddle client initialization.
- Use Paddle sandbox/production environment variables.
- Preserve raw-body webhook handling and cryptographic signature verification.
- Extract the SocialScope paymentId from trusted Paddle custom data/metadata.
- Fulfill payments idempotently in a PostgreSQL transaction with row locking.
- Activate creator listings and add search credits using existing models and transaction patterns.
- Handle duplicate and retry events without double fulfillment.
- Handle Paddle success, canceled, failed, and expired states appropriately.
- Do not grant entitlements based on the browser redirect alone.
- Update .env.example, README.md, package.json, public paymentsMode, and provider types.
- Include a migration only if provider constraints/field lengths require it.
- Add or update tests and then run typecheck/build.
- Explain every provider-specific mapping between Paddle events and local payment statuses.
```
