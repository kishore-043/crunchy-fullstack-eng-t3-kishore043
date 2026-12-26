import mongoose from "mongoose";

/**
 * Immutable financial ledger recording settled charges and refunds.
 * Used by the reconciliation script to audit local books against Stripe records.
 */
const ledgerEntrySchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: ["charge", "refund"],
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
    },
    currency: {
      type: String,
      required: true,
      default: "usd",
    },
    gatewayPaymentIntentId: {
      type: String,
      default: null,
      index: true,
    },
    gatewaySessionId: {
      type: String,
      default: null,
    },
    gatewayRefundId: {
      type: String,
      default: null,
    },
    sourceEventId: {
      type: String,
      required: true,
      unique: true, // Prevents duplicate ledger entries from replayed events
    },
  },
  {
    timestamps: true,
  }
);

export const LedgerEntry = mongoose.model("LedgerEntry", ledgerEntrySchema);
