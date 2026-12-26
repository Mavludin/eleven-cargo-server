import { isValid, parseISO } from "date-fns";
import { z } from "zod";

import {
  REQUIRED_ORDER_ITEM_KEYS,

  type ImportOrderItem,
  type OrderInternals,
  type OrderItem,
} from "./types";

const DATE_PATTERN = /^(\d{1,2})([-/.,])(\d{1,2})\2(20\d{2})$/;
const DOT_DECIMAL_PATTERN = /^(?:\d*|\d{1,3}(?:,\d{3})+)\.\d+$/;
const NUMERIC_COLUMNS = new Set([
  "Вес",
  "Куб",
  "Плотность",
  "Сумма/",
  "Страховка",
  "Сумма \nстраховки",
  "Цена",
  "перегруз",
  "Наш тариф",
  "Сумма/$",
  "Прибыль с заказа",
]);

const sanitizeNumericValue = (value: string) => {
  return value.replace(/[^0-9,.\-]/g, "").trim();
};

export const parseNumericField = (value = "") => {
  const sign = value.trim().startsWith("-") ? -1 : 1;
  const formatted = value.replace(/[^0-9,.]/g, "");
  const normalized = DOT_DECIMAL_PATTERN.test(formatted)
    ? formatted.replaceAll(",", "")
    : formatted.replaceAll(".", "").replaceAll(",", ".");
  const amount = Number.parseFloat(normalized);

  return Number.isFinite(amount) ? sign * amount : undefined;
};

const parseNumericOrZero = (value?: string) => {
  return parseNumericField(value) ?? 0;
};

export const parseDate = (value: string) => {
  if (!value) return null;

  const parts = DATE_PATTERN.exec(value.trim());
  if (!parts) return null;

  const [, day, , month, year] = parts;
  const dateISO = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}T00:00:00.000Z`;
  return isValid(parseISO(dateISO)) ? dateISO : null;
};

const isUnrecognizedDate = (value: string) => {
  return /\d/.test(value) && parseDate(value) === null;
};

export const hasUnrecognizedDate = (order: ImportOrderItem) => {
  return isUnrecognizedDate(order["оплачено дата"]) || isUnrecognizedDate(order["Дата прибытия мск\""]);
};

export const getArrivalTime = (order: ImportOrderItem) => {
  const value = order["Дата прибытия мск\""];
  const arrivalDate = parseDate(value);
  if (arrivalDate) return Date.parse(arrivalDate);

  return isUnrecognizedDate(value) ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
};

export const getCalendarDate = (timeZone: string, date = new Date()) => {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
};

const DAY_MS = 24 * 60 * 60 * 1000;
const CODE_DATE_PATTERN = /^(\d{2})(\d{2})$/;

const toDayTime = (value: unknown) => {
  if (typeof value !== "string") return undefined;

  const time = Date.parse(`${value.slice(0, 10)}T00:00:00.000Z`);
  return Number.isNaN(time) ? undefined : time;
};

export const isLaterShipmentWithSameCode = (
  code: string,
  arrivalDate: string | null | undefined,
  existingArrivalDate: unknown,
  today: string,
) => {
  const existingArrival = toDayTime(existingArrivalDate);
  const anchor = toDayTime(arrivalDate ?? today);
  const codeDate = CODE_DATE_PATTERN.exec(code.split("-")[2] ?? "");
  if (existingArrival === undefined || anchor === undefined || !codeDate) return false;

  const day = Number(codeDate[1]);
  const month = Number(codeDate[2]) - 1;
  const latestDeparture = anchor + DAY_MS;
  const latestYear = new Date(latestDeparture).getUTCFullYear();
  const year = Date.UTC(latestYear, month, day) > latestDeparture ? latestYear - 1 : latestYear;
  const departure = new Date(Date.UTC(year, month, day));

  if (departure.getUTCMonth() !== month || departure.getUTCDate() !== day) return false;

  return departure.getTime() > existingArrival + DAY_MS;
};

type Hash = {
  [key: string]: Hash | unknown;
};

export const parseObject = (data: Hash): Hash => {
  const sanitizedData: Hash = {};

  for (const key in data) {
    if (Object.prototype.toString.call(data[key]) === "[object Object]") {
      sanitizedData[key] = parseObject(data[key] as Hash);
    } else if (data[key] !== undefined && data[key] !== null) {
      sanitizedData[key] = typeof data[key] === "string" ? data[key].trim() : data[key];
    }
  }

  return sanitizedData;
};

export const isImportTableValid = (item: Record<string, string>) => {
  return REQUIRED_ORDER_ITEM_KEYS.every((key) => Object.hasOwn(item, key));
};

export const getMissingRequiredColumns = (item: Record<string, string>) => {
  return REQUIRED_ORDER_ITEM_KEYS.filter((key) => !Object.hasOwn(item, key));
};

export const generateOrderItem = (order: ImportOrderItem): Partial<OrderItem> => {
  return {
    code: order["Номер накладной"].trim(),
    paymentDate: parseDate(order["оплачено дата"]),
    arrivalDate: parseDate(order["Дата прибытия мск\""]),
    deliveryPeriod: order["Тип дороги"],
    invoice: {
      title: order.Наименование,
      weight: parseNumericField(order.Вес),
      volume: parseNumericOrZero(order.Куб),
      goods: parseNumericField(order.Страховка),
      percent: 1,
      insurance: parseNumericOrZero(order["Сумма \nстраховки"]),
      package: parseNumericOrZero(order["Наша упаковка"]),
      packageType: order["Вид упаковки"]?.trim() || "",
      offload: parseNumericOrZero(order.перегруз),
      elevenRate: parseNumericOrZero(order["Наш тариф"]),
      finalPrice: parseNumericOrZero(order["Сумма/$"]),
    },
  };
};

export const generateOrderInternals = (order: ImportOrderItem): OrderInternals => {
  return {
    density: parseNumericOrZero(order.Плотность),
    carrierRate: parseNumericField(order.Цена),
    carrierCost: parseNumericOrZero(order["Сумма/"]),
    profit: parseNumericOrZero(order["Прибыль с заказа"]),
  };
};

export const toImportOrderItems = (rows: string[][]): ImportOrderItem[] => {
  if (rows.length < 2) return [];

  const header = rows[0].map((cell) => cell ?? "");

  return rows.slice(1).reduce<ImportOrderItem[]>((acc, row) => {
    const item = header.reduce<Record<string, string>>((itemAcc, key, index) => {
      const rawValue = row[index] ?? "";
      itemAcc[key] = NUMERIC_COLUMNS.has(key) ? sanitizeNumericValue(rawValue) : rawValue;
      return itemAcc;
    }, {});

    const hasAnyValue = Object.values(item).some((value) => value.trim().length > 0);
    if (!hasAnyValue) return acc;

    acc.push(item as ImportOrderItem);
    return acc;
  }, []);
};

const MAX_REPORTED_REASSIGNMENTS = 10;

export const DEFAULT_MAX_USER_REASSIGNMENTS = 20;

export type UserReassignment = {
  orderCode: string;
  fromUserCode: string;
  toUserCode: string;
};

export type UsersByCode<T> = {
  byCode: Map<string, T>;
  duplicateCodes: Set<string>;
};

export const indexUsersByCode = <T extends { code?: unknown }>(users: T[]): UsersByCode<T> => {
  const byCode = new Map<string, T>();
  const duplicateCodes = new Set<string>();

  for (const user of users) {
    const code =
      typeof user.code === "string" || typeof user.code === "number" ? String(user.code).trim() : "";
    if (!code) continue;

    if (byCode.has(code)) duplicateCodes.add(code);
    byCode.set(code, user);
  }

  for (const code of duplicateCodes) byCode.delete(code);

  return { byCode, duplicateCodes };
};

export const findUserByCode = <T>({ byCode, duplicateCodes }: UsersByCode<T>, rawCode = "") => {
  const code = rawCode.trim();

  return { code, isDuplicate: duplicateCodes.has(code), user: byCode.get(code) };
};

export const ensureReassignmentsWithinLimit = (reassignments: UserReassignment[], limit: number) => {
  if (reassignments.length <= limit) return;

  const examples = reassignments
    .slice(0, MAX_REPORTED_REASSIGNMENTS)
    .map(({ orderCode, fromUserCode, toUserCode }) => `${orderCode}: ${fromUserCode} → ${toUserCode}`)
    .join(", ");
  const more = reassignments.length > MAX_REPORTED_REASSIGNMENTS ? " и др." : "";

  throw new Error(
    `Импорт остановлен, ничего не записано: у ${reassignments.length} грузов меняется клиент (порог ${limit}). ` +
      `Проверьте столбец «КОД»; если так задумано - запустите импорт вручную с maxUserReassignments=${reassignments.length}. ` +
      `Примеры: ${examples}${more}`,
  );
};

export const getImportLeaseBusyUntil = (lease: { owner: unknown; expiresAt: unknown }, owner: string, now: number) => {
  if (lease.owner === owner || typeof lease.expiresAt !== "string") return undefined;

  const expiresAt = Date.parse(lease.expiresAt);
  return expiresAt > now ? expiresAt : undefined;
};

const telegramSuccessSchema = z.object({ ok: z.literal(true) });

export const isTelegramSuccess = (responseText: string) => {
  try {
    return telegramSuccessSchema.safeParse(JSON.parse(responseText)).success;
  } catch {
    return false;
  }
};
