import test, { describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";

import app from "../src/app.js";
import { Order } from "../src/modules/orders/order.model.js";
import { setStripeClient } from "../src/config/stripe.js";
import {
  PAYMENT_STATES,
  isLegalTransition,
  assertLegalTransition,
} from "../src/modules/orders/order.stateMachine.js";
import { initTestDB, closeTestDB, cleanCollections } from "./test-helper.js";

describe("Server-Side Pricing, State Machine & Gateway Timeout", () => {
  before(async () => {
    await initTestDB();
  });

  after(async () => {
    await closeTestDB();
  });

  beforeEach(async () => {
    await cleanCollections();
  });

  test("Order calculates amount strictly server-side from catalog", async () => {
    const res = await request(app)
      .post("/api/v1/orders")
      .send({
        customerEmail: "buyer@example.com",
        items: [
          { productId: "prod_pro_course", quantity: 2 }, // 2 * 4900 = 9800
          { productId: "prod_cloud_credits", quantity: 1 }, // 1 * 1500 = 1500
        ],
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.amount, 11300);
    assert.equal(res.body.data.status, "created");
  });

  test("Amount tampering in request body is rejected (client amount never trusted)", async () => {
    const res = await request(app)
      .post("/api/v1/orders")
      .send({
        customerEmail: "tamper@example.com",
        items: [{ productId: "prod_pro_course", quantity: 1 }],
        amount: 1, // Attacker tries to pay $0.01
        total: 1,
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, "VALIDATION_ERROR");

    const count = await Order.countDocuments({ customerEmail: "tamper@example.com" });
    assert.equal(count, 0);
  });

  test("State machine enforces legal transitions and rejects illegal ones", () => {
    assert.equal(isLegalTransition(PAYMENT_STATES.CREATED, PAYMENT_STATES.PENDING), true);
    assert.equal(isLegalTransition(PAYMENT_STATES.PENDING, PAYMENT_STATES.PAID), true);
    assert.equal(isLegalTransition(PAYMENT_STATES.PAID, PAYMENT_STATES.REFUNDED), true);
    assert.equal(isLegalTransition(PAYMENT_STATES.PENDING, PAYMENT_STATES.FAILED), true);

    // Illegal transitions
    assert.equal(isLegalTransition(PAYMENT_STATES.CREATED, PAYMENT_STATES.REFUNDED), false);
    assert.equal(isLegalTransition(PAYMENT_STATES.REFUNDED, PAYMENT_STATES.PAID), false);
    assert.equal(isLegalTransition(PAYMENT_STATES.REFUNDED, PAYMENT_STATES.REFUNDED), false);
    assert.equal(isLegalTransition(PAYMENT_STATES.FAILED, PAYMENT_STATES.PAID), false);
    assert.equal(isLegalTransition(PAYMENT_STATES.PAID, PAYMENT_STATES.CREATED), false);

    assert.throws(
      () => assertLegalTransition(PAYMENT_STATES.CREATED, PAYMENT_STATES.REFUNDED),
      { code: "INVALID_STATE_TRANSITION", statusCode: 409 }
    );
  });

  test("Checkout session creation transitions created -> pending and uses Stripe idempotencyKey", async () => {
    let capturedParams = null;
    let capturedOptions = null;

    setStripeClient({
      checkout: {
        sessions: {
          create: async (params, options) => {
            capturedParams = params;
            capturedOptions = options;
            return {
              id: "cs_test_12345",
              payment_intent: "pi_test_12345",
              url: "https://checkout.stripe.com/c/pay/cs_test_12345",
            };
          },
        },
      },
    });

    const orderRes = await request(app)
      .post("/api/v1/orders")
      .send({
        customerEmail: "checkout@example.com",
        items: [{ productId: "prod_security_audit", quantity: 1 }],
      });
    const orderId = orderRes.body.data._id;

    const checkoutRes = await request(app)
      .post(`/api/v1/orders/${orderId}/checkout`)
      .send();

    assert.equal(checkoutRes.status, 200);
    assert.equal(checkoutRes.body.data.status, "pending");
    assert.equal(checkoutRes.body.data.sessionId, "cs_test_12345");
    assert.equal(capturedParams.line_items[0].price_data.unit_amount, 2900);
    assert.equal(capturedOptions.idempotencyKey, `checkout_session_${orderId}`);
  });

  test("Gateway timeout returns 504 GATEWAY_TIMEOUT and keeps order in 'created' for safe retry", async () => {
    setStripeClient({
      checkout: {
        sessions: {
          create: async () => {
            const err = new Error("Request timed out");
            err.type = "StripeConnectionError";
            err.code = "ETIMEDOUT";
            throw err;
          },
        },
      },
    });

    const orderRes = await request(app)
      .post("/api/v1/orders")
      .send({
        customerEmail: "timeout@example.com",
        items: [{ productId: "prod_pro_course", quantity: 1 }],
      });
    const orderId = orderRes.body.data._id;

    const checkoutRes = await request(app)
      .post(`/api/v1/orders/${orderId}/checkout`)
      .send();

    assert.equal(checkoutRes.status, 504);
    assert.equal(checkoutRes.body.error.code, "GATEWAY_TIMEOUT");

    const orderAfter = await Order.findById(orderId);
    assert.equal(orderAfter.status, "created");
  });
});
