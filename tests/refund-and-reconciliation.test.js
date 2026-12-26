import test, { describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import mongoose from "mongoose";

import app from "../src/app.js";
import { Order } from "../src/modules/orders/order.model.js";
import { LedgerEntry } from "../src/modules/payments/ledger.model.js";
import { setStripeClient } from "../src/config/stripe.js";
import { reconcileRecords } from "../src/modules/payments/reconciliation.service.js";
import { initTestDB, closeTestDB, cleanCollections } from "./test-helper.js";

describe("Refund Flow & Reconciliation", () => {
  before(async () => {
    await initTestDB();
  });

  after(async () => {
    await closeTestDB();
  });

  beforeEach(async () => {
    await cleanCollections();
  });

  test("Refund flow succeeds for a paid order and rejects double-refund (already-refunded)", async () => {
    let refundApiCalls = 0;
    setStripeClient({
      refunds: {
        create: async (params, options) => {
          refundApiCalls += 1;
          assert.equal(params.payment_intent, "pi_test_refund_001");
          assert.ok(options.idempotencyKey.startsWith("refund_order_"));
          return {
            id: "re_test_001",
            status: "succeeded",
          };
        },
      },
    });

    const paidOrder = await Order.create({
      customerEmail: "refund@example.com",
      items: [
        {
          productId: "prod_pro_course",
          name: "Full-Stack Engineering Mastery Pass",
          unitAmount: 4900,
          quantity: 1,
          subtotal: 4900,
        },
      ],
      amount: 4900,
      currency: "usd",
      status: "paid",
      stripeSessionId: "cs_test_refund_001",
      stripePaymentIntentId: "pi_test_refund_001",
      paidAt: new Date(),
    });

    // First refund: succeeds (paid -> refunded)
    const firstRefund = await request(app)
      .post(`/api/v1/orders/${paidOrder._id}/refund`)
      .send({ reason: "requested_by_customer" });

    assert.equal(firstRefund.status, 200);
    assert.equal(firstRefund.body.data.order.status, "refunded");
    assert.equal(firstRefund.body.data.refundId, "re_test_001");
    assert.equal(refundApiCalls, 1);

    const ledgerRefunds = await LedgerEntry.countDocuments({
      orderId: paidOrder._id,
      type: "refund",
    });
    assert.equal(ledgerRefunds, 1);

    // Second refund attempt on already-refunded order: MUST fail with 409 and NOT call Stripe
    const secondRefund = await request(app)
      .post(`/api/v1/orders/${paidOrder._id}/refund`)
      .send();

    assert.equal(secondRefund.status, 409);
    assert.equal(secondRefund.body.error.code, "INVALID_STATE_TRANSITION");
    assert.equal(refundApiCalls, 1);
  });

  test("Refund is rejected for unpaid ('created' or 'pending') orders", async () => {
    const pendingOrder = await Order.create({
      customerEmail: "unpaid@example.com",
      items: [
        {
          productId: "prod_cloud_credits",
          name: "Sandbox Infrastructure Pack",
          unitAmount: 1500,
          quantity: 1,
          subtotal: 1500,
        },
      ],
      amount: 1500,
      currency: "usd",
      status: "pending",
    });

    const res = await request(app)
      .post(`/api/v1/orders/${pendingOrder._id}/refund`)
      .send();

    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "INVALID_STATE_TRANSITION");
  });

  test("Reconciliation detects status, amount, missing-in-gateway, and missing-in-ledger mismatches", () => {
    const id1 = new mongoose.Types.ObjectId();
    const id2 = new mongoose.Types.ObjectId();
    const id3 = new mongoose.Types.ObjectId();
    const id4 = new mongoose.Types.ObjectId();

    const localOrders = [
      { _id: id1, status: "paid", amount: 4900, currency: "usd", stripePaymentIntentId: "pi_1" },
      { _id: id2, status: "pending", amount: 2900, currency: "usd", stripePaymentIntentId: "pi_2" },
      { _id: id3, status: "paid", amount: 1500, currency: "usd", stripePaymentIntentId: "pi_3" },
      { _id: id4, status: "paid", amount: 4900, currency: "usd", stripePaymentIntentId: "pi_4" },
    ];

    const gatewayRecords = [
      { orderId: id1.toString(), paymentIntentId: "pi_1", status: "paid", amount: 4900, currency: "usd" },
      { orderId: id2.toString(), paymentIntentId: "pi_2", status: "paid", amount: 2900, currency: "usd" },
      { orderId: id3.toString(), paymentIntentId: "pi_3", status: "paid", amount: 4900, currency: "usd" },
      { orderId: new mongoose.Types.ObjectId().toString(), paymentIntentId: "pi_orphan", status: "paid", amount: 2900, currency: "usd" },
    ];

    const report = reconcileRecords(localOrders, gatewayRecords);
    assert.equal(report.healthy, false);
    assert.equal(report.mismatchCount, 4);

    const types = report.mismatches.map((m) => m.type).sort();
    assert.deepEqual(types, [
      "AMOUNT_MISMATCH",
      "MISSING_IN_GATEWAY",
      "MISSING_IN_LEDGER",
      "STATUS_MISMATCH",
    ]);
  });
});
