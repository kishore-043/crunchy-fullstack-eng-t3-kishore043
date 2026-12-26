import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),

  PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(5000),

  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),

  APP_BASE_URL: z
    .string()
    .url()
    .default("http://localhost:5000"),

  MONGODB_URI: z
    .string()
    .min(1, "MONGODB_URI is required"),

  STRIPE_SECRET_KEY: z
    .string()
    .min(1, "STRIPE_SECRET_KEY is required")
    .refine(
      (val) => !val.startsWith("sk_live_") && !val.startsWith("rk_live_"),
      "Live Stripe secret keys (sk_live_/rk_live_) are strictly forbidden! Use sk_test_ keys only."
    ),

  STRIPE_PUBLISHABLE_KEY: z
    .string()
    .min(1, "STRIPE_PUBLISHABLE_KEY is required")
    .refine(
      (val) => !val.startsWith("pk_live_"),
      "Live Stripe publishable keys (pk_live_) are strictly forbidden! Use pk_test_ keys only."
    ),

  STRIPE_WEBHOOK_SECRET: z
    .string()
    .min(1, "STRIPE_WEBHOOK_SECRET is required"),

  GATEWAY_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(500)
    .max(30000)
    .default(8000),
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  console.error("Invalid environment configuration:");
  for (const issue of result.error.issues) {
    console.error(`- ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = Object.freeze(result.data);
