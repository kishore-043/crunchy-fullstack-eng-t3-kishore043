import app from "./app.js";
import { connectDB, disconnectDB } from "./config/db.js";
import { env } from "./config/env.js";
import { logger } from "./logger.js";

async function startServer() {
  try {
    await connectDB();

    const server = app.listen(env.PORT, () => {
      logger.info(
        { port: env.PORT, env: env.NODE_ENV },
        `Crunchy Payments API running on port ${env.PORT}`
      );
    });

    const shutdown = async (signal) => {
      logger.info({ signal }, "Shutdown signal received. Closing server...");
      server.close(async () => {
        await disconnectDB();
        process.exit(0);
      });

      setTimeout(() => {
        logger.fatal("Forced shutdown after timeout");
        process.exit(1);
      }, 10000).unref();
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  } catch (err) {
    logger.fatal({ err }, "Fatal startup error");
    process.exit(1);
  }
}

startServer();
