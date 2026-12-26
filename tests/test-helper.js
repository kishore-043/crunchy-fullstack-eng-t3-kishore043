process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Order } from "../src/modules/orders/order.model.js";
import { WebhookEvent } from "../src/modules/webhooks/webhookEvent.model.js";
import { LedgerEntry } from "../src/modules/payments/ledger.model.js";
import { resetStripeClient } from "../src/config/stripe.js";

let mongoServer = null;

function resolveBinaryOptions() {
  const cachedPath = path.join(
    os.homedir(),
    ".cache",
    "mongodb-binaries",
    "mongod-x64-win32-5.0.19.exe"
  );
  if (fs.existsSync(cachedPath)) {
    return { systemBinary: cachedPath };
  }
  return undefined;
}

export async function initTestDB() {
  if (mongoose.connection.readyState === 0) {
    const binary = resolveBinaryOptions();
    mongoServer = await MongoMemoryServer.create(binary ? { binary } : undefined);
    await mongoose.connect(mongoServer.getUri());
  }
  await cleanCollections();
}

export async function cleanCollections() {
  resetStripeClient();
  if (mongoose.connection.readyState !== 0) {
    await Promise.all([
      Order.deleteMany({}),
      WebhookEvent.deleteMany({}),
      LedgerEntry.deleteMany({}),
    ]);
  }
}

export async function closeTestDB() {
  await cleanCollections();
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (mongoServer) {
    await mongoServer.stop();
    mongoServer = null;
  }
}
