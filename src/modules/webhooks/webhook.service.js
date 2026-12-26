import { WebhookEvent } from "./webhookEvent.model.js";
import { Order } from "../orders/order.model.js";
import { orderService } from "../orders/order.service.js";
import { PAYMENT_STATES, isLegalTransition } from "../orders/order.stateMachine.js";
import { LedgerEntry } from "../payments/ledger.model.js";
import { getStripeClient } from "../../config/stripe.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { logger } from "../../logger.js";

async function findOrderForStripeObject(obj) {
  const orderId = obj?.metadata?.orderId;
  if (orderId) {
    const byId = await Order.findById(orderId);
    if (byId) return byId;
  }

  if (obj?.id && obj.object === "checkout.session") {
    const bySession = await Order.findOne({ stripeSessionId: obj.id });
    if (bySession) return bySession;
  }

  const paymentIntentId =
    typeof obj?.payment_intent === "string"
      ? obj.payment_intent
      : obj?.payment_intent?.id || (obj?.object === "payment_intent" ? obj.id : null);

  if (paymentIntentId) {
    return Order.findOne({ stripePaymentIntentId: paymentIntentId });
  }

  return null;
}

export const webhookService = {
  /**
   * Verifies Stripe signature on raw body, enforces idempotency via unique eventId,
   * and drives legal order state transitions.
   */
  async processStripeWebhook(rawBody, signatureHeader) {
    if (!signatureHeader) {
      throw new AppError(
        "Missing Stripe-Signature header. Unsigned webhook requests are rejected.",
        400,
        "MISSING_WEBHOOK_SIGNATURE"
      );
    }

    if (!rawBody || (!Buffer.isBuffer(rawBody) && typeof rawBody !== "string")) {
      throw new AppError(
        "Raw request body is required for webhook signature verification",
        400,
        "INVALID_WEBHOOK_PAYLOAD"
      );
    }

    const stripe = getStripeClient();
    let event;

    try {
      event = stripe.webhooks.constructEvent(
        rawBody,
        signatureHeader,
        env.STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      logger.warn(
        { err: err.message },
        "Rejected Stripe webhook with invalid signature"
      );
      throw new AppError(
        `Webhook signature verification failed: ${err.message}`,
        400,
        "INVALID_WEBHOOK_SIGNATURE"
      );
    }

    // Idempotency gate: claim event.id atomically in MongoDB
    let webhookRecord;
    try {
      webhookRecord = await WebhookEvent.create({
        eventId: event.id,
        eventType: event.type,
        status: "processing",
        deliveryCount: 1,
      });
    } catch (err) {
      if (err.code === 11000) {
        const existing = await WebhookEvent.findOneAndUpdate(
          { eventId: event.id },
          { $inc: { deliveryCount: 1 } },
          { new: true }
        );

        logger.info(
          {
            eventId: event.id,
            eventType: event.type,
            deliveryCount: existing?.deliveryCount,
          },
          "Duplicate webhook received — skipped idempotently"
        );

        return {
          received: true,
          duplicate: true,
          stateChanged: false,
          eventId: event.id,
          eventType: event.type,
          deliveryCount: existing?.deliveryCount ?? 2,
          outcome: "duplicate_ignored",
        };
      }
      throw err;
    }

    try {
      const obj = event.data?.object;
      const order = await findOrderForStripeObject(obj);

      if (!order) {
        webhookRecord.status = "ignored";
        webhookRecord.outcome = "order_not_found";
        webhookRecord.processedAt = new Date();
        await webhookRecord.save();

        return {
          received: true,
          duplicate: false,
          stateChanged: false,
          eventId: event.id,
          eventType: event.type,
          outcome: "order_not_found",
        };
      }

      webhookRecord.orderId = order._id;
      let stateChanged = false;
      let outcome = "ignored";

      switch (event.type) {
        case "checkout.session.completed": {
          if (obj.payment_status && obj.payment_status !== "paid") {
            outcome = "awaiting_async_payment";
            break;
          }

          if (
            typeof obj.amount_total === "number" &&
            obj.amount_total !== order.amount
          ) {
            logger.error(
              {
                orderId: order._id,
                expectedAmount: order.amount,
                receivedAmount: obj.amount_total,
                eventId: event.id,
              },
              "CRITICAL: Gateway amount mismatch on checkout.session.completed"
            );
            outcome = "amount_mismatch_blocked";
            break;
          }

          if (order.status === PAYMENT_STATES.PAID) {
            outcome = "already_paid";
            break;
          }

          // If checkout webhook raced ahead of local pending save, transition created -> pending first
          if (order.status === PAYMENT_STATES.CREATED) {
            await orderService.transitionOrder({
              orderId: order._id,
              toState: PAYMENT_STATES.PENDING,
              reason: "Implicit pending before settlement webhook",
              eventId: event.id,
              updates: {
                stripeSessionId: order.stripeSessionId || obj.id,
              },
            });
          }

          const paymentIntentId =
            typeof obj.payment_intent === "string"
              ? obj.payment_intent
              : obj.payment_intent?.id || order.stripePaymentIntentId;

          const paidOrder = await orderService.transitionOrder({
            orderId: order._id,
            toState: PAYMENT_STATES.PAID,
            reason: `Stripe webhook ${event.type}`,
            eventId: event.id,
            updates: {
              stripeSessionId: order.stripeSessionId || obj.id,
              stripePaymentIntentId: paymentIntentId,
              paidAt: new Date(),
            },
          });

          try {
            await LedgerEntry.create({
              orderId: paidOrder._id,
              type: "charge",
              amount: paidOrder.amount,
              currency: paidOrder.currency,
              gatewayPaymentIntentId: paymentIntentId,
              gatewaySessionId: paidOrder.stripeSessionId,
              sourceEventId: event.id,
            });
          } catch (ledgerErr) {
            if (ledgerErr.code !== 11000) throw ledgerErr;
          }

          stateChanged = true;
          outcome = "marked_paid";
          break;
        }

        case "payment_intent.succeeded": {
          if (
            typeof obj.amount_received === "number" &&
            obj.amount_received > 0 &&
            obj.amount_received !== order.amount
          ) {
            outcome = "amount_mismatch_blocked";
            break;
          }

          if (order.status === PAYMENT_STATES.PAID) {
            outcome = "already_paid";
            break;
          }

          if (!isLegalTransition(order.status, PAYMENT_STATES.PAID)) {
            outcome = `illegal_transition_ignored_${order.status}_to_paid`;
            break;
          }

          const paidOrder = await orderService.transitionOrder({
            orderId: order._id,
            toState: PAYMENT_STATES.PAID,
            reason: `Stripe webhook ${event.type}`,
            eventId: event.id,
            updates: {
              stripePaymentIntentId: order.stripePaymentIntentId || obj.id,
              paidAt: new Date(),
            },
          });

          try {
            await LedgerEntry.create({
              orderId: paidOrder._id,
              type: "charge",
              amount: paidOrder.amount,
              currency: paidOrder.currency,
              gatewayPaymentIntentId: obj.id,
              gatewaySessionId: paidOrder.stripeSessionId,
              sourceEventId: event.id,
            });
          } catch (ledgerErr) {
            if (ledgerErr.code !== 11000) throw ledgerErr;
          }

          stateChanged = true;
          outcome = "marked_paid";
          break;
        }

        case "checkout.session.expired":
        case "payment_intent.payment_failed": {
          if (order.status === PAYMENT_STATES.FAILED) {
            outcome = "already_failed";
            break;
          }

          if (!isLegalTransition(order.status, PAYMENT_STATES.FAILED)) {
            outcome = `illegal_transition_ignored_${order.status}_to_failed`;
            break;
          }

          await orderService.transitionOrder({
            orderId: order._id,
            toState: PAYMENT_STATES.FAILED,
            reason: `Stripe webhook ${event.type}`,
            eventId: event.id,
            updates: {
              failedAt: new Date(),
            },
          });

          stateChanged = true;
          outcome = "marked_failed";
          break;
        }

        case "charge.refunded": {
          if (order.status === PAYMENT_STATES.REFUNDED) {
            outcome = "already_refunded";
            break;
          }

          if (!isLegalTransition(order.status, PAYMENT_STATES.REFUNDED)) {
            outcome = `illegal_transition_ignored_${order.status}_to_refunded`;
            break;
          }

          const refundId = obj.refunds?.data?.[0]?.id || null;

          const refundedOrder = await orderService.transitionOrder({
            orderId: order._id,
            toState: PAYMENT_STATES.REFUNDED,
            reason: `Stripe webhook ${event.type}`,
            eventId: event.id,
            updates: {
              stripeRefundId: order.stripeRefundId || refundId,
              refundedAt: new Date(),
            },
          });

          try {
            await LedgerEntry.create({
              orderId: refundedOrder._id,
              type: "refund",
              amount: refundedOrder.amount,
              currency: refundedOrder.currency,
              gatewayPaymentIntentId: refundedOrder.stripePaymentIntentId,
              gatewaySessionId: refundedOrder.stripeSessionId,
              gatewayRefundId: refundId,
              sourceEventId: event.id,
            });
          } catch (ledgerErr) {
            if (ledgerErr.code !== 11000) throw ledgerErr;
          }

          stateChanged = true;
          outcome = "marked_refunded";
          break;
        }

        default: {
          outcome = `unhandled_event_type_${event.type}`;
        }
      }

      webhookRecord.status = stateChanged ? "processed" : "ignored";
      webhookRecord.outcome = outcome;
      webhookRecord.processedAt = new Date();
      await webhookRecord.save();

      return {
        received: true,
        duplicate: false,
        stateChanged,
        eventId: event.id,
        eventType: event.type,
        orderId: order._id.toString(),
        outcome,
      };
    } catch (err) {
      // Remove incomplete processing lock so genuine transient errors can be retried by Stripe
      await WebhookEvent.deleteOne({ _id: webhookRecord._id }).catch(() => {});
      throw err;
    }
  },
};
