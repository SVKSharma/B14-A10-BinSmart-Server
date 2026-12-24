import http from "node:http";
import { createApp } from "./app.js";
import { connectDatabase, disconnectDatabase } from "./config/database.js";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";

async function main(): Promise<void> {
  await connectDatabase();

  const app = createApp();
  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(env.port, () => {
      server.off("error", reject);
      resolve();
    });
  });

  logger.info(
    { port: env.port, clientUrl: env.clientUrl },
    "Bin Smart API listening",
  );

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down server");

    const force = setTimeout(() => {
      logger.error("Forced shutdown after timeout");
      server.closeAllConnections();
      process.exit(1);
    }, 10_000);
    force.unref();

    server.close((closeError) => {
      clearTimeout(force);
      if (closeError) {
        logger.error({ err: closeError }, "Error while closing HTTP server");
      }
      void disconnectDatabase()
        .catch((error: unknown) => {
          logger.error({ err: error }, "Error while disconnecting MongoDB");
        })
        .finally(() => {
          process.exit(closeError ? 1 : 0);
        });
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  logger.fatal({ err: error }, "Failed to start server");
  process.exitCode = 1;
});
