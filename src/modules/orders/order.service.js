import { Order } from "./order.model.js";
import { LedgerEntry } from "../payments/ledger.model.js";
import { calculateOrderPricing } from "./catalog.js";
import {
  PAYMENT_STATES,
  assertLegalTransition,
  getAllowedFromStates,
  isLegalTransition,
} from "./order.stateMachine.js";
import { getStripeClient, withGatewayTimeout } from "../../config/stripe.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { logger } from "../../logger.js";

export const orderService = {
  /**
   * Create an order strictly from server-side catalog pricing.
   * Starts in 'created' state.
   */
  async createOrder({ customerEmail, items }) {
    const pricing = calculateOrderPricing(items);

    const order = await Order.create({
      customerEmail,
      items: pricing.items,
      amount: pricing.totalAmount,
      currency: pricing.currency,
      status: PAYMENT_STATES.CREATED,
      stateChangeCount: 1,
      stateHistory: [
        {
          from: null,
          to: PAYMENT_STATES.CREATED,
          reason: "Order created with server-calculated pricing",
        },
      ],
    });

    logger.info(
      { orderId: order._id, amount: order.amount, currency: order.currency },
      "Order created server-side"
    );

    return order;
  },

  async listOrders() {
    return Order.find().sort({ createdAt: -1 }).lean();
  },

  async getOrderById(orderId) {
    const order = await Order.findById(orderId);
    if (!order) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }
    return order;
  },

  /**
   * Atomically transitions an order from a legal source state to target state.
   * Uses conditional update to eliminate race conditions across concurrent requests/webhooks.
   */
  async transitionOrder({ orderId, toState, reason, eventId = null, updates = {} }) {
    const current = await Order.findById(orderId);
    if (!current) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }

    assertLegalTransition(current.status, toState);

    const allowedFrom = getAllowedFromStates(toState);

    const updated = await Order.findOneAndUpdate(
      { _id: orderId, status: { $in: allowedFrom } },
      {
        $set: {
          status: toState,
          ...updates,
        },
        $inc: { stateChangeCount: 1 },
        $push: {
          stateHistory: {
            from: current.status,
            to: toState,
            reason,
            eventId,
            at: new Date(),
          },
        },
      },
      { new: true }
    );

    if (!updated) {
      // Concurrent state mutation occurred between read and update
      const latest = await Order.findById(orderId);
      throw new AppError(
        `Concurrent state conflict: cannot transition order from '${latest?.status}' to '${toState}'`,
        409,
        "INVALID_STATE_TRANSITION"
      );
    }

    return updated;
  },

  /**
   * Creates a Stripe Test-Mode Checkout Session for an order and transitions created -> pending.
   * Safe against retries/timeouts via Stripe idempotency keys.
   */
  async createCheckoutSession(orderId) {
    const order = await this.getOrderById(orderId);

    // If session already exists and order is pending, return existing URL idempotently
    if (order.status === PAYMENT_STATES.PENDING && order.checkoutUrl) {
      return {
        order,
        sessionId: order.stripeSessionId,
        checkoutUrl: order.checkoutUrl,
      };
    }

    if (!isLegalTransition(order.status, PAYMENT_STATES.PENDING)) {
      throw new AppError(
        `Cannot initiate checkout for order in '${order.status}' state`,
        409,
        "INVALID_STATE_TRANSITION"
      );
    }

    const stripe = getStripeClient();

    const session = await withGatewayTimeout(
      () =>
        stripe.checkout.sessions.create(
          {
            mode: "payment",
            customer_email: order.customerEmail,
            line_items: order.items.map((item) => ({
              price_data: {
                currency: order.currency,
                product_data: {
                  name: item.name,
                },
                unit_amount: item.unitAmount,
              },
              quantity: item.quantity,
            })),
            metadata: {
              orderId: order._id.toString(),
            },
            payment_intent_data: {
              metadata: {
                orderId: order._id.toString(),
              },
            },
            success_url: `${env.APP_BASE_URL}/success.html?order_id=${order._id.toString()}&session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${env.APP_BASE_URL}/cancel.html?order_id=${order._id.toString()}`,
          },
          {
            idempotencyKey: `checkout_session_${order._id.toString()}`,
          }
        ),
      env.GATEWAY_TIMEOUT_MS,
      "create_checkout_session"
    );

    const updatedOrder = await this.transitionOrder({
      orderId: order._id,
      toState: PAYMENT_STATES.PENDING,
      reason: "Stripe Checkout Session created",
      updates: {
        stripeSessionId: session.id,
        stripePaymentIntentId:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : session.payment_intent?.id || null,
        checkoutUrl: session.url,
      },
    });

    logger.info(
      { orderId: updatedOrder._id, sessionId: session.id },
      "Checkout session initiated and order moved to pending"
    );

    return {
      order: updatedOrder,
      sessionId: session.id,
      checkoutUrl: session.url,
    };
  },

  /**
   * Issues a Stripe refund for a paid order and enforces paid -> refunded transition.
   * Prevents double-refunds and refunds on unpaid/failed orders.
   */
  async refundOrder(orderId, reason = "requested_by_customer") {
    const order = await this.getOrderById(orderId);

    // Strictly enforce legal state transition (only 'paid' -> 'refunded')
    assertLegalTransition(order.status, PAYMENT_STATES.REFUNDED);

    if (!order.stripePaymentIntentId) {
      throw new AppError(
        "Order has no associated Stripe PaymentIntent ID to refund",
        400,
        "MISSING_PAYMENT_INTENT"
      );
    }

    const stripe = getStripeClient();

    const refund = await withGatewayTimeout(
      () =>
        stripe.refunds.create(
          {
            payment_intent: order.stripePaymentIntentId,
            reason,
            metadata: {
              orderId: order._id.toString(),
            },
          },
          {
            idempotencyKey: `refund_order_${order._id.toString()}`,
          }
        ),
      env.GATEWAY_TIMEOUT_MS,
      "create_refund"
    );

    const updatedOrder = await this.transitionOrder({
      orderId: order._id,
      toState: PAYMENT_STATES.REFUNDED,
      reason: `Refund processed via gateway (${refund.id})`,
      updates: {
        stripeRefundId: refund.id,
        refundedAt: new Date(),
      },
    });

    // Record refund entry in local ledger idempotently
    try {
      await LedgerEntry.create({
        orderId: updatedOrder._id,
        type: "refund",
        amount: updatedOrder.amount,
        currency: updatedOrder.currency,
        gatewayPaymentIntentId: updatedOrder.stripePaymentIntentId,
        gatewaySessionId: updatedOrder.stripeSessionId,
        gatewayRefundId: refund.id,
        sourceEventId: `api_refund_${refund.id}`,
      });
    } catch (err) {
      if (err.code !== 11000) throw err;
    }

    logger.info(
      { orderId: updatedOrder._id, refundId: refund.id },
      "Order refunded successfully"
    );

    return {
      order: updatedOrder,
      refund,
    };
  },
};
