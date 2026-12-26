# CrunchyCode Task 3 — Payments, and Everything That Goes Wrong

A production-minded **Stripe (Test Mode)** payment integration built with Node.js, Express 5, MongoDB/Mongoose, Zod, and Pino—engineered around server-side pricing, cryptographically verified webhooks, strict idempotency, an explicit payment finite state machine, refund handling, and automated ledger reconciliation.

---

## Key Guarantees & Deliverables

- **Stripe Test-Mode Checkout (`POST /api/v1/orders/:id/checkout`)**: Full end-to-end flow with minimal Checkout UI (`public/index.html`, `public/success.html`, `public/cancel.html`).
- **Server-Side Pricing (`src/modules/orders/catalog.js`)**: Orders are priced strictly from `PRODUCT_CATALOG`. Client-supplied `amount`, `total`, or `price` fields are rejected with `400 VALIDATION_ERROR`.
- **Signed Webhook Endpoint (`POST /api/v1/webhooks/stripe`)**: Mounted with `express.raw({ type: "application/json" })` prior to `express.json()` so `stripe.webhooks.constructEvent` verifies the raw payload signature. Unsigned or tampered requests are rejected with `400`.
- **Strict Webhook Idempotency (`src/modules/webhooks/webhookEvent.model.js`)**: Every verified `event.id` is recorded with a MongoDB `unique` index. Delivering the same webhook 5 times yields **1 state change** and **4 idempotent no-op acknowledgements**.
- **Explicit Payment State Machine (`src/modules/orders/order.stateMachine.js`)**:
  - States: `created`, `pending`, `paid`, `failed`, `refunded`
  - Legal transitions only: `created -> pending | failed`, `pending -> paid | failed`, `paid -> refunded`
  - Enforced atomically via conditional `Order.findOneAndUpdate` to prevent race conditions.
- **Refund Flow (`POST /api/v1/orders/:id/refund`)**: Issues Stripe refunds with `idempotencyKey`, transitions `paid -> refunded`, records a refund `LedgerEntry`, and rejects double-refunds (`409 INVALID_STATE_TRANSITION`).
- **Reconciliation Script (`scripts/reconcile.js`)**: Audits local MongoDB orders against Stripe gateway records and reports `STATUS_MISMATCH`, `AMOUNT_MISMATCH`, `MISSING_IN_GATEWAY`, and `MISSING_IN_LEDGER`.
- **Failure Mode Analysis (`FAILURE_MODES.md`)**: Detailed engineering breakdown of all 6 failure modes.

---

## Setup & Running Locally

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Environment (`.env`)
Copy `.env.example` to `.env` and fill in your **Stripe Test-Mode** keys (`sk_test_...`, `pk_test_...`, `whsec_...`) and MongoDB URI:
```bash
cp .env.example .env
```
> **Guardrail:** `src/config/env.js` explicitly refuses to boot if `sk_live_`, `pk_live_`, or `rk_live_` keys are ever supplied.

### 3. Start the Server
```bash
npm run dev
```
Open `http://localhost:5000` in your browser.

### 4. Forward Real Test Webhooks Locally (Stripe CLI or ngrok)
**Using Stripe CLI:**
```bash
stripe listen --forward-to localhost:5000/api/v1/webhooks/stripe
```
Copy the printed `whsec_...` signing secret into `STRIPE_WEBHOOK_SECRET` in `.env`.

**Or using ngrok:**
```bash
ngrok http 5000
```
Register `https://<your-ngrok-id>.ngrok-free.app/api/v1/webhooks/stripe` in your Stripe Test Mode Developers -> Webhooks dashboard for `checkout.session.completed`, `checkout.session.expired`, `payment_intent.payment_failed`, and `charge.refunded`.

---

## API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/v1/products` | List authoritative server-side product catalog |
| `POST` | `/api/v1/orders` | Create order (server calculates amount; rejects client amounts) |
| `GET` | `/api/v1/orders` | List all orders |
| `GET` | `/api/v1/orders/:id` | Get order details, ledger entries, and webhook history |
| `POST` | `/api/v1/orders/:id/checkout` | Create Stripe Test Checkout Session (`created -> pending`) |
| `POST` | `/api/v1/orders/:id/refund` | Refund a `paid` order (`paid -> refunded`; rejects double-refunds) |
| `POST` | `/api/v1/webhooks/stripe` | Verified Stripe webhook handler (raw body + idempotent) |

---

## Verification, Replay Evidence & Reconciliation

### Run Automated Test Suite (13/13 Passing)
```bash
npm test
```

### Run Webhook Replay Evidence (5x Delivery + Unsigned Rejection)
```bash
npm run replay-webhook
```
Observed output:
```text
=== Test 1: Unsigned Webhook Rejection ===
Status: 400 | Code: MISSING_WEBHOOK_SIGNATURE
Message: Missing Stripe-Signature header. Unsigned webhook requests are rejected.

=== Test 2: Replaying Signed Webhook 5 Times ===
Delivery #1 -> HTTP 200 | duplicate=false | stateChanged=true | outcome=marked_paid
Delivery #2 -> HTTP 200 | duplicate=true | stateChanged=false | outcome=duplicate_ignored
Delivery #3 -> HTTP 200 | duplicate=true | stateChanged=false | outcome=duplicate_ignored
Delivery #4 -> HTTP 200 | duplicate=true | stateChanged=false | outcome=duplicate_ignored
Delivery #5 -> HTTP 200 | duplicate=true | stateChanged=false | outcome=duplicate_ignored

=== Final Database Evidence ===
Order ID:                6b0e7ec0f6d0026d5e451ebb
Final Order Status:      paid
Total State Changes:     3 (1 created + 1 pending + 1 paid = 3; only 1 change from 5 webhooks)
Ledger Charge Entries:   1
Webhook Delivery Count:  5
```

### Run Reconciliation Script
Against intentionally mismatched demo dataset:
```bash
npm run reconcile:demo
```
Observed output:
```text
=== Running Reconciliation Script (--demo mode with intentional mismatches) ===

Checked At:            2026-12-01T07:53:06.039Z
Local Orders Audited:  4
Gateway Records Read:  4
Mismatches Found:      4
Ledger Healthy:        false

DETECTED MISMATCHES:
------------------------------------------------------------------------
[1] STATUS_MISMATCH (HIGH)
    Order ID:       6b0e7ce28099db749e088b15
    Local State:    pending (amount: 2900)
    Gateway State:  paid (amount: 2900)
    Detail:         Local DB status is 'pending', whereas Stripe gateway reports 'paid'.
------------------------------------------------------------------------
[2] AMOUNT_MISMATCH (CRITICAL)
    Order ID:       6b0e7ce28099db749e088b16
    Local State:    paid (amount: 1500)
    Gateway State:  paid (amount: 4900)
    Detail:         Local order amount (1500 usd) != gateway amount (4900 usd).
------------------------------------------------------------------------
[3] MISSING_IN_GATEWAY (CRITICAL)
    Order ID:       6b0e7ce28099db749e088b17
    Local State:    paid (amount: 4900)
    Gateway State:  MISSING (amount: N/A)
    Detail:         Local order is 'paid' but no corresponding Stripe record was found.
------------------------------------------------------------------------
[4] MISSING_IN_LEDGER (CRITICAL)
    Order ID:       6b0e7ce28099db749e088b18
    Local State:    MISSING (amount: N/A)
    Gateway State:  paid (amount: 2900)
    Detail:         Stripe has a 'paid' payment (pi_test_orphan_gateway_005) with no matching local order.
------------------------------------------------------------------------
```

Against live MongoDB + Stripe Test Mode:
```bash
npm run reconcile
```
