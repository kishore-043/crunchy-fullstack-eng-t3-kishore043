import mongoose from "mongoose";

/**
 * Stores every verified Stripe webhook event ID with a unique index.
 * Attempting to process the same eventId again triggers E11000 duplicate key error,
 * guaranteeing strict idempotency even under concurrent webhook delivery.
 */
const webhookEventSchema = new mongoose.Schema(
  {
    eventId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    eventType: {
      type: String,
      required: true,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: ["processing", "processed", "ignored", "failed"],
      default: "processing",
      required: true,
    },
    deliveryCount: {
      type: Number,
      default: 1,
      required: true,
    },
    outcome: {
      type: String,
      default: null,
    },
    processedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

export const WebhookEvent = mongoose.model("WebhookEvent", webhookEventSchema);
