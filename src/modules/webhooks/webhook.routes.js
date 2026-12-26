import { Router } from "express";
import express from "express";
import { webhookController } from "./webhook.controller.js";

const router = Router();

// Stripe signature verification requires the raw, unparsed byte buffer
router.post(
  "/stripe",
  express.raw({ type: "application/json" }),
  webhookController.handleStripe
);

export default router;
