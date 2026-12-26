import mongoose from "mongoose";
import { ALL_PAYMENT_STATES, PAYMENT_STATES } from "./order.stateMachine.js";

const orderItemSchema = new mongoose.Schema(
  {
    productId: { type: String, required: true },
    name: { type: String, required: true },
    unitAmount: { type: Number, required: true, min: 1 },
    quantity: { type: Number, required: true, min: 1 },
    subtotal: { type: Number, required: true, min: 1 },
  },
  { _id: false }
);

const stateHistorySchema = new mongoose.Schema(
  {
    from: { type: String, enum: [...ALL_PAYMENT_STATES, null], default: null },
    to: { type: String, enum: ALL_PAYMENT_STATES, required: true },
    reason: { type: String, required: true },
    eventId: { type: String, default: null },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    customerEmail: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    items: {
      type: [orderItemSchema],
      required: true,
      validate: [(arr) => arr.length > 0, "Order must contain at least one item"],
    },
    amount: {
      type: Number,
      required: true,
      min: 1, // Always stored in smallest currency unit (cents)
    },
    currency: {
      type: String,
      required: true,
      default: "usd",
      lowercase: true,
    },
    status: {
      type: String,
      enum: ALL_PAYMENT_STATES,
      default: PAYMENT_STATES.CREATED,
      required: true,
      index: true,
    },
    stripeSessionId: {
      type: String,
      default: null,
      index: true,
    },
    stripePaymentIntentId: {
      type: String,
      default: null,
      index: true,
    },
    stripeRefundId: {
      type: String,
      default: null,
    },
    checkoutUrl: {
      type: String,
      default: null,
    },
    stateChangeCount: {
      type: Number,
      default: 1, // 1 = initial creation
      required: true,
    },
    stateHistory: {
      type: [stateHistorySchema],
      default: [],
    },
    paidAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    refundedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
  }
);

export const Order = mongoose.model("Order", orderSchema);
