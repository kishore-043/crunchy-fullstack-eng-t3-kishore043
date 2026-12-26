import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import Stripe from "stripe";
import { env } from "../src/config/env.js";
import app from "../src/app.js";
import { Order } from "../src/modules/orders/order.model.js";
import { WebhookEvent } from "../src/modules/webhooks/webhookEvent.model.js";
import { LedgerEntry } from "../src/modules/payments/ledger.model.js";

/**
 * Demonstrates two core security & reliability guarantees end-to-end:
 * 1. Unsigned webhook requests are rejected (HTTP 400).
 * 2. The exact same signed Stripe webhook delivered 5 times results in EXACTLY ONE state change.
 */
async function connectStorage() {
  const useMemory = process.argv.includes("--memory") || !process.argv.includes("--live-db");
  if (!useMemory) {
    await mongoose.connect(env.MONGODB_URI);
    return null;
  }

  const cachedPath = path.join(
    os.homedir(),
    ".cache",
    "mongodb-binaries",
    "mongod-x64-win32-5.0.19.exe"
  );
  const mongoServer = await MongoMemoryServer.create(
    fs.existsSync(cachedPath) ? { binary: { systemBinary: cachedPath } } : undefined
  );
  await mongoose.connect(mongoServer.getUri());
  return mongoServer;
}

async function main() {
  const mongoServer = await connectStorage();

  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const stripe = new Stripe(env.STRIPE_SECRET_KEY);

  let createdOrderId = null;
  const eventId = `evt_replay_demo_${Date.now()}`;

  try {
    // 1. Create an order server-side
    const createRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        customerEmail: "replay.demo@example.com",
        items: [{ productId: "prod_pro_course", quantity: 1 }],
      }),
    });
    const createJson = await createRes.json();
    createdOrderId = createJson.data._id;

    // Move order to 'pending' (simulating checkout session creation)
    const sessionId = `cs_test_replay_${Date.now()}`;
    const paymentIntentId = `pi_test_replay_${Date.now()}`;
    await Order.findByIdAndUpdate(createdOrderId, {
      status: "pending",
      stripeSessionId: sessionId,
      stripePaymentIntentId: paymentIntentId,
      $inc: { stateChangeCount: 1 },
    });

    const payloadObj = {
      id: eventId,
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          object: "checkout.session",
          payment_status: "paid",
          payment_intent: paymentIntentId,
          amount_total: 4900,
          currency: "usd",
          metadata: {
            orderId: createdOrderId,
          },
        },
      },
    };
    const rawPayload = JSON.stringify(payloadObj);

    // 2. Test unsigned request rejection
    console.log("=== Test 1: Unsigned Webhook Rejection ===");
    const unsignedRes = await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rawPayload,
    });
    const unsignedBody = await unsignedRes.json();
    console.log(`Status: ${unsignedRes.status} | Code: ${unsignedBody.error?.code}`);
    console.log(`Message: ${unsignedBody.error?.message}\n`);

    // 3. Replay the exact same signed webhook 5 times
    console.log("=== Test 2: Replaying Signed Webhook 5 Times ===");
    const signature = stripe.webhooks.generateTestHeaderString({
      payload: rawPayload,
      secret: env.STRIPE_WEBHOOK_SECRET,
    });

    for (let i = 1; i <= 5; i++) {
      const res = await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "stripe-signature": signature,
        },
        body: rawPayload,
      });
      const body = await res.json();
      console.log(
        `Delivery #${i} -> HTTP ${res.status} | duplicate=${body.duplicate} | stateChanged=${body.stateChanged} | outcome=${body.outcome}`
      );
    }

    // 4. Inspect final DB state
    const finalOrder = await Order.findById(createdOrderId).lean();
    const ledgerCount = await LedgerEntry.countDocuments({ orderId: createdOrderId });
    const webhookDoc = await WebhookEvent.findOne({ eventId }).lean();

    console.log("\n=== Final Database Evidence ===");
    console.log(`Order ID:                ${createdOrderId}`);
    console.log(`Final Order Status:      ${finalOrder.status}`);
    console.log(`Total State Changes:     ${finalOrder.stateChangeCount} (1 created + 1 pending + 1 paid = 3; only 1 change from 5 webhooks)`);
    console.log(`Ledger Charge Entries:   ${ledgerCount}`);
    console.log(`Webhook Delivery Count:  ${webhookDoc.deliveryCount}`);
  } finally {
    if (createdOrderId) {
      await Promise.all([
        Order.deleteOne({ _id: createdOrderId }),
        WebhookEvent.deleteOne({ eventId }),
        LedgerEntry.deleteMany({ orderId: createdOrderId }),
      ]);
    }
    server.close();
    await mongoose.disconnect();
    if (mongoServer) {
      await mongoServer.stop();
    }
  }
}

main().catch((err) => {
  console.error("Replay demo failed:", err);
  process.exit(1);
});
