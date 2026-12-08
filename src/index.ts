import cron from "node-cron";

import { env } from "./config";
import { isOrdersImportRunning } from "./importOrders";
import { buildServer } from "./server";

const CRON_SHUTDOWN_TIMEOUT_MS = 60_000;

const start = async () => {
  const app = buildServer();
  let isShuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    app.log.info({ signal }, "Shutting down");

    try {
      await cron.shutdown(CRON_SHUTDOWN_TIMEOUT_MS);
      await app.close();
      if (isOrdersImportRunning()) app.log.warn("Orders import interrupted by shutdown");
      app.log.info("Shutdown complete");
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, "Shutdown failed");
      process.exit(1);
    }
  };

  process.on("SIGTERM", (signal) => void shutdown(signal));
  process.on("SIGINT", (signal) => void shutdown(signal));

  try {
    await app.listen({ port: env.PORT, host: "0.0.0.0" });
    app.log.info(
      {
        port: env.PORT,
        cron: env.CRON_SCHEDULE,
        timezone: env.CRON_TZ,
        spreadsheetId: env.GOOGLE_SPREADSHEET_ID,
        sheetName: env.GOOGLE_SHEET_NAME,
        gid: env.GOOGLE_SHEET_GID,
      },
      "Backend started",
    );
  } catch (error) {
    app.log.fatal({ err: error }, "Failed to start server");
    process.exit(1);
  }
};

void start();
