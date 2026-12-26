import { listCatalogProducts } from "./catalog.js";
import { orderService } from "./order.service.js";
import { LedgerEntry } from "../payments/ledger.model.js";
import { WebhookEvent } from "../webhooks/webhookEvent.model.js";

export const orderController = {
  listProducts(req, res) {
    res.status(200).json({
      success: true,
      data: listCatalogProducts(),
    });
  },

  async createOrder(req, res, next) {
    try {
      const order = await orderService.createOrder(req.body);
      res.status(201).json({
        success: true,
        message: "Order created with server-side pricing",
        data: order,
      });
    } catch (err) {
      next(err);
    }
  },

  async listOrders(req, res, next) {
    try {
      const orders = await orderService.listOrders();
      res.status(200).json({
        success: true,
        count: orders.length,
        data: orders,
      });
    } catch (err) {
      next(err);
    }
  },

  async getOrder(req, res, next) {
    try {
      const order = await orderService.getOrderById(req.params.id);
      const [ledgerEntries, webhookEvents] = await Promise.all([
        LedgerEntry.find({ orderId: order._id }).sort({ createdAt: 1 }).lean(),
        WebhookEvent.find({ orderId: order._id }).sort({ createdAt: 1 }).lean(),
      ]);

      res.status(200).json({
        success: true,
        data: {
          order,
          ledgerEntries,
          webhookEvents,
        },
      });
    } catch (err) {
      next(err);
    }
  },

  async createCheckout(req, res, next) {
    try {
      const result = await orderService.createCheckoutSession(req.params.id);
      res.status(200).json({
        success: true,
        message: "Checkout session ready",
        data: {
          orderId: result.order._id,
          status: result.order.status,
          sessionId: result.sessionId,
          checkoutUrl: result.checkoutUrl,
        },
      });
    } catch (err) {
      next(err);
    }
  },

  async refundOrder(req, res, next) {
    try {
      const reason = req.body?.reason || "requested_by_customer";
      const result = await orderService.refundOrder(req.params.id, reason);

      res.status(200).json({
        success: true,
        message: "Order refunded successfully",
        data: {
          order: result.order,
          refundId: result.refund.id,
          refundStatus: result.refund.status,
        },
      });
    } catch (err) {
      next(err);
    }
  },
};
