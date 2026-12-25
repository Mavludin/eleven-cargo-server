import Fastify, { type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import cron from "node-cron";
import { z } from "zod";

import { sendAlert } from "./alerts";
import { authRoutes } from "./auth";
import { CNY_RATE_CRON_SCHEDULE, runScheduledCnyRateUpdate, updateCnyRate } from "./cnyRate";
import { env } from "./config";
import { ImportAlreadyRunningError, runOrdersImport } from "./importOrders";
import { getImportStatus, recordImportFailure, recordImportSuccess } from "./importStatus";

const MAX_REPORTED_DUPLICATES = 50;

const importRunQuerySchema = z
  .object({
    maxUserReassignments: z.string().regex(/^\d+$/).transform(Number).optional(),
  })
  .strict();

const cnyRateRunQuerySchema = z
  .object({
    maxRateChangePercent: z.string().regex(/^\d+$/).transform(Number).optional(),
  })
  .strict();

const formatCodes = (codes: string[]) => {
  const more = codes.length > MAX_REPORTED_DUPLICATES ? " и др." : "";
  return `${codes.slice(0, MAX_REPORTED_DUPLICATES).join(", ")}${more}`;
};

const isJobRequestAuthorized = (request: FastifyRequest) => {
  return Boolean(env.JOB_TOKEN) && request.headers["x-job-token"] === env.JOB_TOKEN;
};

export const buildServer = () => {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
    },
    trustProxy: env.TRUST_PROXY,
  });

  app.register(cors, {
    origin: env.CORS_ORIGIN === "*" ? true : env.CORS_ORIGIN,
    methods: ["GET", "POST", "OPTIONS"],
  });

  app.register(authRoutes);

  const executeImport = async (trigger: "cron" | "manual", maxUserReassignments?: number) => {
    try {
      app.log.info({ trigger, maxUserReassignments }, "Orders import started");
      const stats = await runOrdersImport(trigger, maxUserReassignments);
      recordImportSuccess();
      app.log.info({ trigger, stats }, "Orders import completed");

      const exportedCount = stats.created + stats.updated;
      const duplicateCount = stats.duplicateOrderCodes.length;
      const duplicateUserCount = stats.duplicateUserCodes.length;
      const collisionCount = stats.codeCollisions.length;
      const unrecognizedDateCount = stats.unrecognizedDates.length;
      if (
        exportedCount > 0 ||
        duplicateCount > 0 ||
        duplicateUserCount > 0 ||
        collisionCount > 0 ||
        unrecognizedDateCount > 0 ||
        stats.pushRecipients > 0
      ) {
        await sendAlert({
          title: "Успешная выгрузка Google Sheet -> Firestore",
          description: [
            `Триггер: ${trigger}`,
            `Выгружено: ${exportedCount}`,
            `Создано: ${stats.created}`,
            `Обновлено: ${stats.updated}`,
            `Пропущено (нет клиента): ${stats.skippedMissingUsers}`,
            `Пропущено (нет номера накладной): ${stats.skippedMissingOrderCodes}`,
            `Пуши: ${stats.pushNotificationsSent} (${stats.pushRecipients} получателей)`,
            duplicateCount > 0 &&
              `Номера накладных повторяются в таблице (${duplicateCount}), выгружен груз с более поздней датой прибытия:${formatCodes(stats.duplicateOrderCodes)}`,
            duplicateUserCount > 0 &&
              `Один код у нескольких клиентов (${duplicateUserCount}), их строки пропущены (${stats.skippedDuplicateUsers}) - исправьте коды в админке: ${formatCodes(stats.duplicateUserCodes)}`,
            collisionCount > 0 &&
              `Номер накладной уже занят прошлым грузом (${collisionCount}), строки не выгружены. Новому грузу допишите приписку к номеру, а если груз тот же - поправьте его дату прибытия в админке: ${formatCodes(stats.codeCollisions)}`,
            unrecognizedDateCount > 0 &&
              `Дата оплаты или прибытия не распознана (${unrecognizedDateCount}) и не выгружена - исправьте в таблице на ДД.ММ.ГГГГ: ${formatCodes(stats.unrecognizedDates)}`,
          ]
            .filter(Boolean)
            .join("\n"),
        });
      }

      return stats;
    } catch (error) {
      if (error instanceof ImportAlreadyRunningError) {
        app.log.warn({ trigger }, error.message);
        throw error;
      }

      recordImportFailure();
      const message = error instanceof Error ? error.message : "Unknown import error";
      app.log.error({ trigger, err: error }, "Orders import failed");

      await sendAlert({
        title: "Ошибка импорта Google Sheet -> Firestore",
        description: [
          `Причина: ${message}`,
          `Spreadsheet: ${env.GOOGLE_SPREADSHEET_ID}`,
          `Лист: ${env.GOOGLE_SHEET_NAME}`,
        ].join("\n"),
      });

      throw error;
    }
  };

  app.get("/health", async () => ({ ok: true }));
  app.get("/status", async (_request, reply) => {
    const status = getImportStatus();
    return reply.code(status.ok ? 200 : 503).send(status);
  });
  app.get("/", async () => ({ ok: true, service: "eleven-cargo-import" }));

  app.post("/jobs/import-orders/run", async (request, reply) => {
    if (!isJobRequestAuthorized(request)) {
      return reply.code(401).send({ message: "Unauthorized" });
    }

    const query = importRunQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply
        .code(400)
        .send({ message: "Only maxUserReassignments is allowed, as a non-negative integer" });
    }

    try {
      const stats = await executeImport("manual", query.data.maxUserReassignments);
      return { ok: true, stats };
    } catch (error) {
      if (error instanceof ImportAlreadyRunningError) {
        return reply.code(409).send({ message: error.message });
      }

      throw error;
    }
  });

  app.post("/jobs/cny-rate/run", async (request, reply) => {
    if (!isJobRequestAuthorized(request)) {
      return reply.code(401).send({ message: "Unauthorized" });
    }

    const query = cnyRateRunQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ message: "Only maxRateChangePercent is allowed, as a non-negative integer" });
    }

    try {
      const result = await updateCnyRate(query.data.maxRateChangePercent);
      return { ok: true, ...result };
    } catch (error) {
      request.log.error({ err: error }, "CNY rate update failed");
      const message = error instanceof Error ? error.message : "Unknown CNY rate error";
      return reply.code(502).send({ message });
    }
  });

  if (env.CRON_ENABLED) {
    cron.schedule(
      env.CRON_SCHEDULE,
      async () => {
        await executeImport("cron");
      },
      {
        timezone: env.CRON_TZ,
      },
    );

    if (env.CNY_RATE_SOURCE_URL) {
      cron.schedule(CNY_RATE_CRON_SCHEDULE, () => runScheduledCnyRateUpdate(app.log), {
        timezone: env.CRON_TZ,
      });
    } else {
      app.log.warn("CNY rate updates disabled: CNY_RATE_SOURCE_URL is not set");
    }
  } else {
    app.log.warn("CRON disabled by CRON_ENABLED=false");
  }

  if (!env.JOB_TOKEN) {
    app.log.warn("Manual jobs disabled: JOB_TOKEN is not set");
  }

  return app;
};
