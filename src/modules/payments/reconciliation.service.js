import { Order } from "../orders/order.model.js";
import { getStripeClient, withGatewayTimeout } from "../../config/stripe.js";
import { env } from "../../config/env.js";

/**
 * Compares local MongoDB order records against Stripe gateway PaymentIntent/Session records.
 * Detects:
 *  - STATUS_MISMATCH (e.g., Stripe succeeded, local DB still pending/created/failed)
 *  - AMOUNT_MISMATCH (gateway charged different amount than local order)
 *  - MISSING_IN_GATEWAY (local order claims paid/refunded but no matching gateway record found)
 *  - MISSING_IN_LEDGER (gateway has a succeeded payment not reflected in local orders)
 */
export function reconcileRecords(localOrders, gatewayRecords) {
  const mismatches = [];
  const gatewayByOrderId = new Map();
  const gatewayBySessionId = new Map();
  const gatewayByPaymentIntentId = new Map();

  for (const gw of gatewayRecords) {
    if (gw.orderId) gatewayByOrderId.set(String(gw.orderId), gw);
    if (gw.sessionId) gatewayBySessionId.set(gw.sessionId, gw);
    if (gw.paymentIntentId) gatewayByPaymentIntentId.set(gw.paymentIntentId, gw);
  }

  const matchedGatewayKeys = new Set();

  for (const order of localOrders) {
    const oid = String(order._id);
    const gw =
      gatewayByOrderId.get(oid) ||
      (order.stripeSessionId && gatewayBySessionId.get(order.stripeSessionId)) ||
      (order.stripePaymentIntentId &&
        gatewayByPaymentIntentId.get(order.stripePaymentIntentId)) ||
      null;

    if (!gw) {
      if (["paid", "refunded"].includes(order.status)) {
        mismatches.push({
          type: "MISSING_IN_GATEWAY",
          severity: "CRITICAL",
          orderId: oid,
          localStatus: order.status,
          localAmount: order.amount,
          gatewayStatus: null,
          gatewayAmount: null,
          detail: `Local order is '${order.status}' but no corresponding Stripe record was found.`,
        });
      }
      continue;
    }

    matchedGatewayKeys.add(gw.paymentIntentId || gw.sessionId || gw.orderId);

    // Normalize gateway status to our state machine
    if (gw.status !== order.status) {
      mismatches.push({
        type: "STATUS_MISMATCH",
        severity: "HIGH",
        orderId: oid,
        localStatus: order.status,
        gatewayStatus: gw.status,
        localAmount: order.amount,
        gatewayAmount: gw.amount,
        detail: `Local DB status is '${order.status}', whereas Stripe gateway reports '${gw.status}'.`,
      });
    }

    if (typeof gw.amount === "number" && gw.amount !== order.amount) {
      mismatches.push({
        type: "AMOUNT_MISMATCH",
        severity: "CRITICAL",
        orderId: oid,
        localStatus: order.status,
        gatewayStatus: gw.status,
        localAmount: order.amount,
        gatewayAmount: gw.amount,
        detail: `Local order amount (${order.amount} ${order.currency}) != gateway amount (${gw.amount} ${gw.currency || order.currency}).`,
      });
    }
  }

  for (const gw of gatewayRecords) {
    const key = gw.paymentIntentId || gw.sessionId || gw.orderId;
    if (!matchedGatewayKeys.has(key) && ["paid", "refunded"].includes(gw.status)) {
      mismatches.push({
        type: "MISSING_IN_LEDGER",
        severity: "CRITICAL",
        orderId: gw.orderId || null,
        localStatus: null,
        gatewayStatus: gw.status,
        localAmount: null,
        gatewayAmount: gw.amount,
        gatewayPaymentIntentId: gw.paymentIntentId || null,
        detail: `Stripe has a '${gw.status}' payment (${gw.paymentIntentId || gw.sessionId}) with no matching local order.`,
      });
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    localOrderCount: localOrders.length,
    gatewayRecordCount: gatewayRecords.length,
    mismatchCount: mismatches.length,
    healthy: mismatches.length === 0,
    mismatches,
  };
}

/**
 * Fetches recent Checkout Sessions / PaymentIntents from Stripe Test Mode
 * and reconciles them against local MongoDB orders.
 */
export async function runLiveStripeReconciliation({ limit = 100 } = {}) {
  const stripe = getStripeClient();

  const [localOrders, stripeSessions] = await Promise.all([
    Order.find().lean(),
    withGatewayTimeout(
      () => stripe.checkout.sessions.list({ limit, expand: ["data.payment_intent"] }),
      env.GATEWAY_TIMEOUT_MS,
      "reconcile_list_sessions"
    ),
  ]);

  const gatewayRecords = stripeSessions.data.map((session) => {
    const pi =
      typeof session.payment_intent === "object" ? session.payment_intent : null;
    let normalizedStatus = "pending";

    if (pi?.latest_charge && pi.amount_refunded > 0) {
      normalizedStatus = "refunded";
    } else if (session.payment_status === "paid" || pi?.status === "succeeded") {
      normalizedStatus = "paid";
    } else if (session.status === "expired" || pi?.status === "canceled") {
      normalizedStatus = "failed";
    }

    return {
      orderId: session.metadata?.orderId || null,
      sessionId: session.id,
      paymentIntentId: pi?.id || (typeof session.payment_intent === "string" ? session.payment_intent : null),
      status: normalizedStatus,
      amount: session.amount_total,
      currency: session.currency,
    };
  });

  return reconcileRecords(localOrders, gatewayRecords);
}
