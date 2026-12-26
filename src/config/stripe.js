import Stripe from "stripe";
import { env } from "./env.js";
import { AppError } from "../utils/AppError.js";

const defaultStripe = new Stripe(env.STRIPE_SECRET_KEY, {
  timeout: env.GATEWAY_TIMEOUT_MS,
  maxNetworkRetries: 1,
});

let activeStripeClient = defaultStripe;

export function getStripeClient() {
  return activeStripeClient;
}

/**
 * Test hook to inject a mock/stub Stripe client in automated tests
 */
export function setStripeClient(client) {
  activeStripeClient = client;
}

export function resetStripeClient() {
  activeStripeClient = defaultStripe;
}

/**
 * Enforces a hard application-level timeout around Stripe API calls
 * so hanging gateway connections never exhaust server workers.
 */
export async function withGatewayTimeout(
  promiseFactory,
  timeoutMs = env.GATEWAY_TIMEOUT_MS,
  operationName = "gateway_request"
) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new AppError(
          `Payment gateway timed out during ${operationName} after ${timeoutMs}ms. Please safely retry with the same order.`,
          504,
          "GATEWAY_TIMEOUT"
        )
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([promiseFactory(), timeoutPromise]);
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    if (
      err?.type === "StripeConnectionError" ||
      err?.code === "ETIMEDOUT" ||
      err?.code === "ECONNABORTED"
    ) {
      throw new AppError(
        `Payment gateway connection error during ${operationName}: ${err.message}`,
        504,
        "GATEWAY_TIMEOUT"
      );
    }
    if (err?.type === "StripeInvalidRequestError") {
      throw new AppError(
        `Payment gateway rejected request (${operationName}): ${err.message}`,
        400,
        "GATEWAY_INVALID_REQUEST"
      );
    }
    throw new AppError(
      `Payment gateway error during ${operationName}: ${err?.message || "Unknown error"}`,
      502,
      "GATEWAY_ERROR"
    );
  } finally {
    clearTimeout(timer);
  }
}
