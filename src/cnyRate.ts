import type { FastifyBaseLogger } from "fastify";

import { sendAlert } from "./alerts";
import {
  DEFAULT_MAX_RATE_CHANGE_PERCENT,
  ensureRateChangeWithinLimit,
  findLatestCnyRate,
  RateChangeTooLargeError,
  type CnyRate,
} from "./cnyRateFeed";
import { env } from "./config";
import { db } from "./firebase";

export const CNY_RATE_CRON_SCHEDULE = "0 9-21 * * *";

const FETCH_TIMEOUT_MS = 15_000;
const MISSING_RATE_ALERT_HOUR = 16;
const MIN_RATE = 5;
const MAX_RATE = 50;

export type CnyRateUpdateResult = {
  status: "updated" | "unchanged";
  rate: CnyRate;
};

const cnyRateDoc = () => db.collection("config").doc("cnyRate");

const getMoscowDate = (date = new Date()) => {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: env.CRON_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
};

const getMoscowHour = (date = new Date()) => {
  return Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: env.CRON_TZ, hour: "2-digit", hourCycle: "h23" }).format(date),
  );
};

const validateRate = (rate: CnyRate) => {
  if (!Number.isFinite(rate.rate) || rate.rate < MIN_RATE || rate.rate > MAX_RATE) {
    throw new Error(`Курс ${rate.rate} ₽ вне допустимого диапазона ${MIN_RATE}–${MAX_RATE} ₽ (${rate.postUrl})`);
  }
};

const fetchChannelHtml = async (sourceUrl: string) => {
  const response = await fetch(sourceUrl, {
    headers: { "user-agent": "Mozilla/5.0 (compatible; eleven-cargo-rate/1.0)" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Лента канала ответила ${response.status}`);
  }

  return response.text();
};

const readStoredRate = async (): Promise<CnyRate | undefined> => {
  const snapshot = await cnyRateDoc().get();
  const rate: unknown = snapshot.get("rate");
  const rateDate: unknown = snapshot.get("rateDate");
  const postUrl: unknown = snapshot.get("postUrl");

  if (typeof rate !== "number" || typeof rateDate !== "string" || typeof postUrl !== "string") {
    return undefined;
  }

  return { rate, rateDate, postUrl };
};

const isSameRate = (a: CnyRate, b: CnyRate) => {
  return a.rate === b.rate && a.rateDate === b.rateDate && a.postUrl === b.postUrl;
};

export const updateCnyRate = async (
  maxRateChangePercent = DEFAULT_MAX_RATE_CHANGE_PERCENT,
): Promise<CnyRateUpdateResult> => {
  if (!env.CNY_RATE_SOURCE_URL) {
    throw new Error("Не задан адрес ленты канала (CNY_RATE_SOURCE_URL)");
  }

  const latest = findLatestCnyRate(await fetchChannelHtml(env.CNY_RATE_SOURCE_URL), getMoscowDate());
  if (!latest) {
    throw new Error("В ленте канала не найден пост с датой и курсом «от 1 000 ¥»");
  }

  validateRate(latest);

  const stored = await readStoredRate();
  if (stored && (stored.rateDate > latest.rateDate || isSameRate(stored, latest))) {
    return { status: "unchanged", rate: stored };
  }

  if (stored) ensureRateChangeWithinLimit(stored, latest, maxRateChangePercent);

  await cnyRateDoc().set({ ...latest, updatedAt: new Date().toISOString() });
  return { status: "updated", rate: latest };
};

let lastMissingRateAlertDate: string | undefined;
let lastRateChangeAlert: string | undefined;

export const runScheduledCnyRateUpdate = async (log: FastifyBaseLogger) => {
  const today = getMoscowDate();
  let rateDate: string | undefined;
  let failureReason: string | undefined;

  try {
    const result = await updateCnyRate();
    rateDate = result.rate.rateDate;
    log.info({ result }, "CNY rate update completed");
  } catch (error) {
    failureReason = error instanceof Error ? error.message : "Unknown CNY rate error";
    log.error({ err: error }, "CNY rate update failed");

    if (error instanceof RateChangeTooLargeError && failureReason !== lastRateChangeAlert) {
      lastRateChangeAlert = failureReason;
      lastMissingRateAlertDate = today;
      await sendAlert({ title: "Курс юаня не записан: слишком большое изменение", description: failureReason });
    }
  }

  const isAlertDue = getMoscowHour() >= MISSING_RATE_ALERT_HOUR && rateDate !== today;
  if (!isAlertDue || lastMissingRateAlertDate === today) return;

  lastMissingRateAlertDate = today;
  await sendAlert({
    title: "Курс юаня за сегодня не обновлён",
    description: [
      failureReason ? `Причина: ${failureReason}` : `Последний курс в ленте: ${rateDate ?? "нет"}`,
      `Лента: ${env.CNY_RATE_SOURCE_URL ?? "не задана"}`,
    ].join("\n"),
  });
};
