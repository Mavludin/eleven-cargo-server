import { FieldValue } from "firebase-admin/firestore";

import { db } from "./firebase";
import { fetchSheetRows } from "./googleSheets";
import {
  getMissingRequiredColumns,
  generateOrderItem,
  isImportTableValid,
  parseDate,
  parseObject,
  toImportOrderItems,
} from "./utils";
import { sendNewOrdersPushNotifications } from "./pushNotifications";
import type { ImportOrderItem, ImportStats, OrderItem, UserItem } from "./types";

const FIRESTORE_BATCH_LIMIT = 500;
const FIRESTORE_IN_LIMIT = 30;

const chunkArray = <T>(items: T[], chunkSize: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
};

const getUsersData = async () => {
  const snapshot = await db.collection("users").get();
  const users = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })) as UserItem[];

  const byCode = users.reduce<Record<string, UserItem | undefined>>((acc, user) => {
    acc[user.code] = user;
    return acc;
  }, {});

  return { users, byCode };
};

const getOrdersMapByCodes = async (codes: string[]) => {
  const uniqueCodes = Array.from(new Set(codes.filter(Boolean)));
  const result: Record<string, OrderItem | undefined> = {};

  if (uniqueCodes.length === 0) return result;

  const ordersCollection = db.collection("orders");

  for (const chunk of chunkArray(uniqueCodes, FIRESTORE_IN_LIMIT)) {
    const snapshot = await ordersCollection.where("code", "in", chunk).get();

    for (const doc of snapshot.docs) {
      const order = { id: doc.id, ...doc.data() } as OrderItem;
      result[order.code] = order;
    }
  }

  return result;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
};

const isSameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;

  if (typeof a === "object" && typeof b === "object") {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  return false;
};

const isPatchApplied = (
  patch: Record<string, unknown>,
  existing: Record<string, unknown>,
): boolean => {
  return Object.entries(patch).every(([key, value]) => {
    const current = existing[key];

    if (isPlainObject(value)) {
      return isPlainObject(current) && isPatchApplied(value, current);
    }

    return isSameValue(value, current);
  });
};

const getArrivalTime = (item: ImportOrderItem) => {
  const arrivalDate = parseDate(item["Дата прибытия мск\""]);
  return arrivalDate ? Date.parse(arrivalDate) : Number.POSITIVE_INFINITY;
};

const keepNewestRowPerOrderCode = (items: ImportOrderItem[]) => {
  const newestIndexByCode = new Map<string, number>();
  const duplicateCodes = new Set<string>();

  items.forEach((item, index) => {
    const code = item["Номер накладной"]?.trim();
    if (!code) return;

    const keptIndex = newestIndexByCode.get(code);
    if (keptIndex === undefined) {
      newestIndexByCode.set(code, index);
      return;
    }

    duplicateCodes.add(code);
    if (getArrivalTime(item) >= getArrivalTime(items[keptIndex])) {
      newestIndexByCode.set(code, index);
    }
  });

  const uniqueItems = items.filter((item, index) => {
    const code = item["Номер накладной"]?.trim();
    return !code || newestIndexByCode.get(code) === index;
  });

  return { uniqueItems, duplicateCodes: Array.from(duplicateCodes) };
};

type PendingCreate = {
  type: "create";
  code: string;
  data: Record<string, unknown>;
};

type PendingUpdate = {
  type: "update";
  id: string;
  data: Record<string, unknown>;
};

type PendingWrite = PendingCreate | PendingUpdate;

const flushBatches = async (writes: PendingWrite[]) => {
  for (let i = 0; i < writes.length; i += FIRESTORE_BATCH_LIMIT) {
    const chunk = writes.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const batch = db.batch();

    for (const write of chunk) {
      if (write.type === "create") {
        const ref = db.collection("orders").doc();
        batch.set(ref, write.data);
      } else {
        const ref = db.collection("orders").doc(write.id);
        batch.set(ref, write.data, { merge: true });
      }
    }

    await batch.commit();
  }
};

export class ImportAlreadyRunningError extends Error {
  constructor() {
    super("Импорт заказов уже выполняется");
  }
}

let isImportRunning = false;

export const runOrdersImport = async (trigger: "cron" | "manual"): Promise<ImportStats> => {
  if (isImportRunning) throw new ImportAlreadyRunningError();

  isImportRunning = true;

  try {
    return await importOrders(trigger);
  } finally {
    isImportRunning = false;
  }
};

const importOrders = async (
  trigger: "cron" | "manual",
): Promise<ImportStats> => {
  const sheetRows = await fetchSheetRows();
  const importItems = toImportOrderItems(sheetRows);

  if (importItems.length === 0) {
    throw new Error("Таблица пустая или содержит некорректный формат");
  }

  const isTableValid = isImportTableValid(importItems[0]);
  if (!isTableValid) {
    const missingColumns = getMissingRequiredColumns(importItems[0]);
    const missingColumnsText =
      missingColumns.length > 0 ? missingColumns.join(", ") : "Не удалось определить";

    throw new Error(
      `Проверьте наличие всех обязательных столбцов. Отсутствуют: ${missingColumnsText}`,
    );
  }

  const { users, byCode: usersMap } = await getUsersData();
  const { uniqueItems, duplicateCodes } = keepNewestRowPerOrderCode(importItems);

  const orderCodes = uniqueItems
    .map((item) => item["Номер накладной"]?.trim())
    .filter((code): code is string => Boolean(code));

  const ordersMap = await getOrdersMapByCodes(orderCodes);

  const stats: ImportStats = {
    totalRows: sheetRows.length,
    validRows: importItems.length,
    created: 0,
    updated: 0,
    skippedMissingUsers: 0,
    skippedMissingOrderCodes: 0,
    skippedEmptyRows: Math.max(0, sheetRows.length - importItems.length - 1),
    pushRecipients: 0,
    pushNotificationsSent: 0,
    duplicateOrderCodes: duplicateCodes,
  };

  const pendingWrites: PendingWrite[] = [];
  const newOrdersByOwner = new Map<string, string[]>();

  for (const item of uniqueItems) {
    const orderCode = item["Номер накладной"]?.trim();
    if (!orderCode) {
      stats.skippedMissingOrderCodes += 1;
      continue;
    }

    const user = usersMap[item["КОД"]];
    if (!user) {
      stats.skippedMissingUsers += 1;
      continue;
    }

    const parsedOrder = parseObject(generateOrderItem(item)) as Partial<OrderItem>;
    const packingList = item["Упаковочный"];
    if (packingList?.trim()) {
      parsedOrder.packingList = packingList;
    }

    const existingOrder = ordersMap[orderCode];

    if (!existingOrder) {
      const data = {
        ...parsedOrder,
        code: orderCode,
        userId: user.id,
        createdate: new Date().toISOString(),
      };

      pendingWrites.push({ type: "create", code: orderCode, data });
      stats.created += 1;

      const ownerCodes = newOrdersByOwner.get(user.id) ?? [];
      ownerCodes.push(orderCode);
      newOrdersByOwner.set(user.id, ownerCodes);
      continue;
    }

    const patch: Partial<OrderItem> = { ...parsedOrder, userId: user.id };
    const isStoredPackingListStale = packingList !== undefined || existingOrder.userId !== user.id;
    const shouldDeletePackingList =
      isStoredPackingListStale && patch.packingList === undefined && Object.hasOwn(existingOrder, "packingList");
    if (!shouldDeletePackingList && isPatchApplied(patch, existingOrder)) {
      continue;
    }

    const data = shouldDeletePackingList ? { ...patch, packingList: FieldValue.delete() } : patch;
    pendingWrites.push({ type: "update", id: existingOrder.id, data });
    stats.updated += 1;
  }

  await flushBatches(pendingWrites);

  if (trigger === "cron" && newOrdersByOwner.size > 0) {
    try {
      const pushStats = await sendNewOrdersPushNotifications(newOrdersByOwner, users);
      stats.pushRecipients = pushStats.recipients;
      stats.pushNotificationsSent = pushStats.sent;
    } catch (error) {
      console.error("Push notifications failed:", error);
    }
  }

  return stats;
};
