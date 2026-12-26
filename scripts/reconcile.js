import mongoose from "mongoose";
import { connectDB, disconnectDB } from "../src/config/db.js";
import { Order } from "../src/modules/orders/order.model.js";
import {
  reconcileRecords,
  runLiveStripeReconciliation,
} from "../src/modules/payments/reconciliation.service.js";

async function runDemoReconciliation() {
  console.log("=== Running Reconciliation Script (--demo mode with intentional mismatches) ===\n");

  const order1Id = new mongoose.Types.ObjectId();
  const order2Id = new mongoose.Types.ObjectId();
  const order3Id = new mongoose.Types.ObjectId();
  const order4Id = new mongoose.Types.ObjectId();
  const orphanOrderId = new mongoose.Types.ObjectId().toString();

  // Simulated local DB orders
  const localOrders = [
    {
      _id: order1Id,
      status: "paid",
      amount: 4900,
      currency: "usd",
      stripeSessionId: "cs_test_healthy_001",
      stripePaymentIntentId: "pi_test_healthy_001",
    },
    {
      // Mismatch 1: Webhook was missed; local still says 'pending' while Stripe settled 'paid'
      _id: order2Id,
      status: "pending",
      amount: 2900,
      currency: "usd",
      stripeSessionId: "cs_test_missed_webhook_002",
      stripePaymentIntentId: "pi_test_missed_webhook_002",
    },
    {
      // Mismatch 2: Local says $15.00 (1500), Stripe charged $49.00 (4900)
      _id: order3Id,
      status: "paid",
      amount: 1500,
      currency: "usd",
      stripeSessionId: "cs_test_amount_drift_003",
      stripePaymentIntentId: "pi_test_amount_drift_003",
    },
    {
      // Mismatch 3: Local says 'paid', but gateway has no record of it
      _id: order4Id,
      status: "paid",
      amount: 4900,
      currency: "usd",
      stripeSessionId: "cs_test_ghost_local_004",
      stripePaymentIntentId: "pi_test_ghost_local_004",
    },
  ];

  // Simulated Stripe gateway records
  const gatewayRecords = [
    {
      orderId: order1Id.toString(),
      sessionId: "cs_test_healthy_001",
      paymentIntentId: "pi_test_healthy_001",
      status: "paid",
      amount: 4900,
      currency: "usd",
    },
    {
      orderId: order2Id.toString(),
      sessionId: "cs_test_missed_webhook_002",
      paymentIntentId: "pi_test_missed_webhook_002",
      status: "paid",
      amount: 2900,
      currency: "usd",
    },
    {
      orderId: order3Id.toString(),
      sessionId: "cs_test_amount_drift_003",
      paymentIntentId: "pi_test_amount_drift_003",
      status: "paid",
      amount: 4900,
      currency: "usd",
    },
    {
      // Mismatch 4: Gateway charged a customer, but local DB lost the order record
      orderId: orphanOrderId,
      sessionId: "cs_test_orphan_gateway_005",
      paymentIntentId: "pi_test_orphan_gateway_005",
      status: "paid",
      amount: 2900,
      currency: "usd",
    },
  ];

  const report = reconcileRecords(localOrders, gatewayRecords);
  printReport(report);
}

async function runDatabaseReconciliation() {
  console.log("=== Running Live Stripe Test-Mode Reconciliation ===\n");
  await connectDB();
  try {
    const report = await runLiveStripeReconciliation();
    printReport(report);
  } finally {
    await disconnectDB();
  }
}

function printReport(report) {
  console.log(`Checked At:            ${report.checkedAt}`);
  console.log(`Local Orders Audited:  ${report.localOrderCount}`);
  console.log(`Gateway Records Read:  ${report.gatewayRecordCount}`);
  console.log(`Mismatches Found:      ${report.mismatchCount}`);
  console.log(`Ledger Healthy:        ${report.healthy}\n`);

  if (report.mismatches.length === 0) {
    console.log("SUCCESS: All local order records match the payment gateway.");
    return;
  }

  console.log("DETECTED MISMATCHES:");
  console.log("------------------------------------------------------------------------");
  for (const [idx, m] of report.mismatches.entries()) {
    console.log(`[${idx + 1}] ${m.type} (${m.severity})`);
    console.log(`    Order ID:       ${m.orderId ?? "N/A"}`);
    console.log(`    Local State:    ${m.localStatus ?? "MISSING"} (amount: ${m.localAmount ?? "N/A"})`);
    console.log(`    Gateway State:  ${m.gatewayStatus ?? "MISSING"} (amount: ${m.gatewayAmount ?? "N/A"})`);
    console.log(`    Detail:         ${m.detail}`);
    console.log("------------------------------------------------------------------------");
  }
}

const isDemo = process.argv.includes("--demo");

(isDemo ? runDemoReconciliation() : runDatabaseReconciliation()).catch((err) => {
  console.error("Reconciliation failed:", err.message);
  process.exit(1);
});
