import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import pinoHttp from "pino-http";

import { logger } from "./logger.js";
import { AppError } from "./utils/AppError.js";
import { errorHandler } from "./middleware/error-handler.js";
import orderRoutes from "./modules/orders/order.routes.js";
import webhookRoutes from "./modules/webhooks/webhook.routes.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Request IDs and structured HTTP logs
app.use(
  pinoHttp({
    logger,
    genReqId: (req, res) => {
      const requestId = randomUUID();
      res.setHeader("X-Request-ID", requestId);
      return requestId;
    },
  })
);

// CRITICAL: Mount webhook routes BEFORE express.json() so Stripe receives the exact raw body buffer
app.use("/api/v1/webhooks", webhookRoutes);

// Parse JSON bodies for all other routes
app.use(express.json({ limit: "1mb" }));

// Serve minimal Checkout UI
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    status: "healthy",
    requestId: req.id,
  });
});

// Versioned Order & Payment API
app.use("/api/v1", orderRoutes);

// Unknown routes
app.use((req, res, next) => {
  next(
    new AppError(`Cannot ${req.method} ${req.originalUrl}`, 404, "NOT_FOUND")
  );
});

// Centralized error handler
app.use(errorHandler);

export default app;
