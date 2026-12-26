# Payment Failure Modes & Resilience Engineering

**Project:** `crunchy-fullstack-eng-t3-kishore043`  
**Gateway:** Stripe (Test Mode)  
**Scope:** Six real-world payment failure modes, why naive implementations break, and the exact defensive mechanisms implemented and verified in this codebase.

---

## Summary Matrix

| # | Failure Mode | Primary Risk | Implemented Defense | Proof / Test |
|---|---|---|---|---|
| 1 | Duplicate webhook (delivered 5x) | Double fulfillment, duplicate ledger entries | Unique `eventId` index in `WebhookEvent` + atomic state check | `tests/webhooks-idempotency.test.js`, `scripts/replay-webhook.js` |
| 2 | Webhook arrives before redirect | Race condition; redirect shows stale state or overwrites paid state | Redirect never mutates state; `success.html` polls `GET /api/v1/orders/:id` | `tests/webhooks-idempotency.test.js`, `public/success.html` |
| 3 | Tab closed mid-payment | Stuck `pending` order or prematurely marked `paid`/`failed` | Order stays `pending` until `checkout.session.expired` / `completed` webhook | `tests/webhooks-idempotency.test.js`, `public/cancel.html` |
| 4 | Amount tampered in client request | Attacker pays $0.01 for a $49.00 product | Zod `.strict()` rejects client totals + server calculates from `PRODUCT_CATALOG` + webhook verifies `amount_total` | `tests/orders-and-state.test.js`, `src/modules/orders/catalog.js` |
| 5 | Refund of an already-refunded order | Double refund / financial loss / inconsistent ledger | Explicit state machine (`paid -> refunded` only) + atomic `findOneAndUpdate` + Stripe `idempotencyKey` | `tests/refund-and-reconciliation.test.js`, `src/modules/orders/order.stateMachine.js` |
| 6 | Gateway timeout | Hung workers, duplicate Stripe sessions on retry, partial DB state | `withGatewayTimeout` (504), Stripe `idempotencyKey`, state kept `created` until session returns | `tests/orders-and-state.test.js`, `src/config/stripe.js` |

---

## 1. Duplicate Webhook (Same Event Delivered 5 Times)

### What Goes Wrong in Naive Systems
Payment gateways guarantee **at-least-once delivery**, not exactly-once. Network blips, slow responses, or manual retries cause Stripe to deliver the same `evt_...` webhook multiple times (or concurrently). A naive handler re-runs fulfillment, increments counters, or appends duplicate ledger rows on every delivery.

### How Our Code Handles It
1. **Signature Verification First (`src/modules/webhooks/webhook.service.js`):**
   Every request hits `express.raw({ type: "application/json" })` and is verified with `stripe.webhooks.constructEvent(rawBody, signatureHeader, env.STRIPE_WEBHOOK_SECRET)`. Unsigned or tampered payloads are rejected immediately with `400`.
2. **Database-Backed Idempotency Key (`src/modules/webhooks/webhookEvent.model.js`):**
   `WebhookEvent` defines a `unique: true` index on `eventId`. Before touching the `Order`, `webhookService.processStripeWebhook` calls `WebhookEvent.create({ eventId: event.id, ... })`.
   - On delivery #1, the insert succeeds, the order transitions `pending -> paid` atomically, and one `LedgerEntry` (`sourceEventId: event.id`) is written.
   - On deliveries #2–#5, MongoDB throws `E11000` (duplicate key). We catch `err.code === 11000`, increment `deliveryCount` for audit visibility, and return `200 OK` with `{ duplicate: true, stateChanged: false }` so Stripe stops retrying.
3. **Atomic Conditional Transition (`src/modules/orders/order.service.js`):**
   Even if two *different* Stripe events (e.g., `checkout.session.completed` and `payment_intent.succeeded`) arrive simultaneously, `Order.findOneAndUpdate({ _id, status: { $in: ["pending"] } }, ...)` guarantees only one transition to `paid` succeeds.

---

## 2. Webhook Arrives Before the Redirect

### What Goes Wrong in Naive Systems
Stripe frequently fires `checkout.session.completed` *before* the user's browser finishes loading `success_url`. Worse, naive apps mark the order `paid` inside the `success_url` route—either trusting an unverified redirect URL or clobbering state if the webhook already settled the order.

### How Our Code Handles It
1. **Redirect Never Mutates Payment State (`public/success.html`):**
   `success.html` does **not** trigger any state-changing endpoint. It reads `order_id` from the query string and polls `GET /api/v1/orders/:id`.
2. **Webhook-Authoritative Settlement:**
   - If the webhook arrived *before* the redirect, the very first poll to `GET /api/v1/orders/:id` returns `status: "paid"` and immediately displays `"Payment Confirmed!"`.
   - If the redirect arrives *before* the webhook, `GET /api/v1/orders/:id` returns `status: "pending"`, and `success.html` displays `"Status: PENDING (Waiting for webhook...)"` while polling until the verified webhook arrives.
3. **Resilience to Pre-Pending Race (`src/modules/webhooks/webhook.service.js`):**
   If `checkout.session.completed` arrives before the checkout route finishes writing `pending`, the webhook handler safely steps `created -> pending -> paid` while preserving full state machine audit history.

---

## 3. User Closes the Tab Mid-Payment

### What Goes Wrong in Naive Systems
If a user clicks "Pay", opens Stripe Checkout, and closes the browser tab before paying (or hits Cancel), no `success_url` redirect ever fires. Naive apps either leave orphaned orders stuck in `created` forever or never reconcile abandoned sessions.

### How Our Code Handles It
1. **Explicit `pending` State:**
   Creating the Checkout Session moves the order from `created` to `pending` and stores `stripeSessionId` and `checkoutUrl`.
2. **Safe Recovery & Expiration Handling:**
   - If the user returns to the app (`/` or `cancel.html`), the order clearly shows `pending` with a `"Resume Checkout"` link pointing to the existing `checkoutUrl` (reusing the same idempotent session).
   - If the user never returns, Stripe eventually expires the Checkout Session and emits `checkout.session.expired` (or `payment_intent.payment_failed`). Our webhook handler transitions `pending -> failed` and records `failedAt`.
3. **Reconciliation Safety Net (`src/modules/payments/reconciliation.service.js`):**
   If an expiration webhook is missed, `npm run reconcile` compares local `pending` orders against Stripe's session/payment status and flags any drift.

---

## 4. Amount Tampered in Client Request

### What Goes Wrong in Naive Systems
An attacker intercepts the `POST /orders` JSON body in DevTools, Postman, or Burp Suite and sends `{"items": [...], "amount": 1}` (paying $0.01 for a $49.00 course).

### How Our Code Handles It
1. **Strict Input Rejection (`src/modules/orders/order.validation.js`):**
   The Zod request schema uses `.strict()` and only permits `customerEmail` and `items: [{ productId, quantity }]`. Any request containing `amount`, `total`, `price`, `currency`, or `status` is immediately rejected with `400 VALIDATION_ERROR`.
2. **Authoritative Server-Side Catalog (`src/modules/orders/catalog.js`):**
   `calculateOrderPricing(items)` looks up `unitAmount` from the immutable server-side `PRODUCT_CATALOG` and computes `totalAmount` on the backend.
3. **Gateway & Webhook Cross-Check (`src/modules/orders/order.service.js` & `webhook.service.js`):**
   Stripe Checkout Session `line_items` are constructed using server-side `unitAmount` values. When `checkout.session.completed` arrives, the webhook verifies `session.amount_total === order.amount` before marking the order `paid`, blocking settlement and logging a `CRITICAL` alert if they ever disagree.

---

## 5. Refund of an Already-Refunded Order

### What Goes Wrong in Naive Systems
Two support agents click "Refund" at the same time, or a script retries a refund request. A naive endpoint calls `stripe.refunds.create()` unconditionally, either causing duplicate refund errors, issuing multiple partial refunds, or corrupting local ledger balances.

### How Our Code Handles It
1. **Strict Finite State Machine (`src/modules/orders/order.stateMachine.js`):**
   `ALLOWED_TRANSITIONS` defines `paid -> ["refunded"]` and `refunded -> []`. Attempting to refund an order in `refunded`, `created`, `pending`, or `failed` fails immediately at `assertLegalTransition(order.status, "refunded")` with HTTP `409 INVALID_STATE_TRANSITION` **before** calling Stripe.
2. **Stripe Idempotency Key (`src/modules/orders/order.service.js`):**
   Even on the first call, `stripe.refunds.create(..., { idempotencyKey: "refund_order_" + order._id })` ensures Stripe itself will never create two refunds for the same order.
3. **Atomic Conditional DB Update:**
   `Order.findOneAndUpdate({ _id: orderId, status: "paid" }, { $set: { status: "refunded" } })` prevents two concurrent `POST /orders/:id/refund` requests from both succeeding—the loser gets `409 INVALID_STATE_TRANSITION`.
4. **Webhook Convergence (`charge.refunded`):**
   If Stripe also delivers a `charge.refunded` webhook after the API refund already transitioned the order to `refunded`, the webhook handler sees `order.status === "refunded"` and safely logs `already_refunded` without throwing errors or duplicating `LedgerEntry` rows.

---

## 6. Gateway Timeout

### What Goes Wrong in Naive Systems
Stripe's API hangs or experiences packet loss during `checkout.sessions.create` or `refunds.create`. Without explicit timeouts, Node.js sockets stay open until default OS timeouts (~2 minutes), exhausting server capacity. Worse, if the user retries after a timeout, a naive system creates *two* separate Checkout Sessions or *two* refunds.

### How Our Code Handles It
1. **Bounded Gateway Timeout (`src/config/stripe.js`):**
   Both the Stripe SDK (`timeout: env.GATEWAY_TIMEOUT_MS`) and our application-level `withGatewayTimeout` wrapper race the gateway promise against an explicit timer (`8000ms` default). On timeout or `StripeConnectionError`/`ETIMEDOUT`, the API returns a clean `504 GATEWAY_TIMEOUT` JSON response instead of hanging.
2. **State Preservation on Failure (`src/modules/orders/order.service.js`):**
   We do **not** transition the order from `created -> pending` until `stripe.checkout.sessions.create` succeeds, and we do **not** transition `paid -> refunded` until `stripe.refunds.create` succeeds. Thus, a timed-out order remains in a clean, retryable state (`created` or `paid`).
3. **Safe Idempotent Retries:**
   Every outbound Stripe mutation carries a deterministic `idempotencyKey` (`checkout_session_${order._id}` and `refund_order_${order._id}`). If Stripe actually received the first request before the network timed out on the response, retrying returns the exact same Stripe Session or Refund object without double-charging or duplicating resources.
