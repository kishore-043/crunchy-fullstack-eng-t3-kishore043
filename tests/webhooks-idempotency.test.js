import test, { describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import Stripe from "stripe";

import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { Order } from "../src/modules/orders/order.model.js";
import { WebhookEvent } from "../src/modules/webhooks/webhookEvent.model.js";
import { LedgerEntry } from "../src/modules/payments/ledger.model.js";
import { initTestDB, closeTestDB, cleanCollections } from "./test-helper.js";

const stripe = new Stripe(env.STRIPE_SECRET_KEY);

function buildSignedWebhook(payloadObj) {
  const payload = JSON.stringify(payloadObj);
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: env.STRIPE_WEBHOOK_SECRET,
  });
  return { payload, signature };
}

describe("Webhook Signature Verification & Idempotency", () => {
  before(async () => {
    await initTestDB();
  });

  after(async () => {
    await closeTestDB();
  });

  beforeEach(async () => {
    await cleanCollections();
  });

  test("Unsigned webhook request is rejected with 400 MISSING_WEBHOOK_SIGNATURE", async () => {
    const res = await request(app)
      .post("/api/v1/webhooks/stripe")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ id: "evt_unsigned_1", type: "checkout.session.completed" }));

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, "MISSING_WEBHOOK_SIGNATURE");
  });

  test("Tampered webhook signature is rejected with 400 INVALID_WEBHOOK_SIGNATURE", async () => {
    const res = await request(app)
      .post("/api/v1/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", "t=123456789,v1=deadbeef000000000000000000000000")
      .send(JSON.stringify({ id: "evt_tampered_1", type: "checkout.session.completed" }));

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, "INVALID_WEBHOOK_SIGNATURE");
  });

  test("Idempotency: same signed webhook delivered 5 times results in EXACTLY ONE state change", async () => {
    const orderRes = await request(app)
      .post("/api/v1/orders")
      .send({
        customerEmail: "idem@example.com",
        items: [{ productId: "prod_pro_course", quantity: 1 }],
      });
    const orderId = orderRes.body.data._id;

    await Order.findByIdAndUpdate(orderId, {
      status: "pending",
      stripeSessionId: "cs_test_idem_001",
      stripePaymentIntentId: "pi_test_idem_001",
      $inc: { stateChangeCount: 1 },
    });

    const { payload, signature } = buildSignedWebhook({
      id: "evt_idem_replay_5x",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_idem_001",
          object: "checkout.session",
          payment_status: "paid",
          payment_intent: "pi_test_idem_001",
          amount_total: 4900,
          currency: "usd",
          metadata: { orderId },
        },
      },
    });

    // Deliver the exact same webhook 5 times
    for (let i = 1; i <= 5; i++) {
      const res = await request(app)
        .post("/api/v1/webhooks/stripe")
        .set("Content-Type", "application/json")
        .set("stripe-signature", signature)
        .send(payload);

      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);

      if (i === 1) {
        assert.equal(res.body.duplicate, false);
        assert.equal(res.body.stateChanged, true);
        assert.equal(res.body.outcome, "marked_paid");
      } else {
        assert.equal(res.body.duplicate, true);
        assert.equal(res.body.stateChanged, false);
        assert.equal(res.body.deliveryCount, i);
      }
    }

    const finalOrder = await Order.findById(orderId);
    assert.equal(finalOrder.status, "paid");
    // 1 (created) + 1 (pending) + 1 (paid) = 3 total transitions across 5 webhook deliveries
    assert.equal(finalOrder.stateChangeCount, 3);

    const ledgerCount = await LedgerEntry.countDocuments({ orderId });
    assert.equal(ledgerCount, 1);

    const webhookDoc = await WebhookEvent.findOne({ eventId: "evt_idem_replay_5x" });
    assert.equal(webhookDoc.deliveryCount, 5);
  });

  test("Webhook arriving BEFORE redirect updates order to paid; redirect endpoint never fakes status", async () => {
    const orderRes = await request(app)
      .post("/api/v1/orders")
      .send({
        customerEmail: "race@example.com",
        items: [{ productId: "prod_cloud_credits", quantity: 1 }],
      });
    const orderId = orderRes.body.data._id;

    // Webhook arrives immediately while order is still created/pending
    const { payload, signature } = buildSignedWebhook({
      id: "evt_before_redirect_1",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_race_001",
          object: "checkout.session",
          payment_status: "paid",
          payment_intent: "pi_test_race_001",
          amount_total: 1500,
          currency: "usd",
          metadata: { orderId },
        },
      },
    });

    const whRes = await request(app)
      .post("/api/v1/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", signature)
      .send(payload);

    assert.equal(whRes.status, 200);
    assert.equal(whRes.body.outcome, "marked_paid");

    // Redirect page queries GET /api/v1/orders/:id and reads authoritative DB state
    const getRes = await request(app).get(`/api/v1/orders/${orderId}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.data.order.status, "paid");
  });

  test("Tab closed mid-payment: order stays pending until checkout.session.expired marks it failed", async () => {
    const orderRes = await request(app)
      .post("/api/v1/orders")
      .send({
        customerEmail: "tabclosed@example.com",
        items: [{ productId: "prod_security_audit", quantity: 1 }],
      });
    const orderId = orderRes.body.data._id;

    await Order.findByIdAndUpdate(orderId, {
      status: "pending",
      stripeSessionId: "cs_test_expired_001",
      $inc: { stateChangeCount: 1 },
    });

    const { payload, signature } = buildSignedWebhook({
      id: "evt_expired_001",
      object: "event",
      type: "checkout.session.expired",
      data: {
        object: {
          id: "cs_test_expired_001",
          object: "checkout.session",
          metadata: { orderId },
        },
      },
    });

    const res = await request(app)
      .post("/api/v1/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", signature)
      .send(payload);

    assert.equal(res.status, 200);
    assert.equal(res.body.outcome, "marked_failed");

    const updated = await Order.findById(orderId);
    assert.equal(updated.status, "failed");
  });
});
