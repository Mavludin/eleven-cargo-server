import { randomUUID } from "node:crypto";

import { FieldValue, type DocumentReference } from "firebase-admin/firestore";

import { env } from "./config";
import { db } from "./firebase";
import { fetchSheetRows } from "./googleSheets";
import {
  DEFAULT_MAX_USER_REASSIGNMENTS,
  ensureReassignmentsWithinLimit,
  findUserByCode,
  getCalendarDate,
  getMissingRequiredColumns,
  generateOrderInternals,
  generateOrderItem,
  getImportLeaseBusyUntil,
  hasUnrecognizedDate,
  indexUsersByCode,
  isImportTableValid,
  isLaterShipmentWithSameCode,
  parseDate,
  parseObject,
  toImportOrderItems,
  type UserReassignment,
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

  return { users, ...indexUsersByCode(users) };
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

const orderInternalsRef = (orderId: string) => db.collection("orderInternals").doc(orderId);
const pushQueueRef = (orderId: string) => db.collection("pushQueue").doc(orderId);

const getOrderInternalsByIds = async (orderIds: string[]) => {
  const result: Record<string, Record<string, unknown> | undefined> = {};

  for (const chunk of chunkArray(orderIds, FIRESTORE_BATCH_LIMIT)) {
    const snapshots = await db.getAll(...chunk.map(orderInternalsRef));

    for (const snapshot of snapshots) {
      result[snapshot.id] = snapshot.data();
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

type PendingWrite = {
  ref: DocumentReference;
  data: Record<string, unknown>;
  merge: boolean;
};

const flushBatches = async (writesByOrder: PendingWrite[][]) => {
  let batch = db.batch();
  let batchSize = 0;

  for (const writes of writesByOrder) {
    if (batchSize + writes.length > FIRESTORE_BATCH_LIMIT) {
      await batch.commit();
      batch = db.batch();
      batchSize = 0;
    }

    for (const write of writes) {
      batch.set(write.ref, write.data, { merge: write.merge });
    }
    batchSize += writes.length;
  }

  if (batchSize > 0) await batch.commit();
};

const getQueuedOrdersByOwner = async (orderIds: string[]) => {
  const ordersByOwner = new Map<string, string[]>();

  for (const chunk of chunkArray(orderIds, FIRESTORE_BATCH_LIMIT)) {
    const snapshots = await db.getAll(...chunk.map((orderId) => db.collection("orders").doc(orderId)));

    for (const snapshot of snapshots) {
      const userId: unknown = snapshot.get("userId");
      const code: unknown = snapshot.get("code");
      if (typeof userId !== "string" || typeof code !== "string") continue;

      const codes = ordersByOwner.get(userId) ?? [];
      codes.push(code);
      ordersByOwner.set(userId, codes);
    }
  }

  return ordersByOwner;
};

const sendQueuedPushNotifications = async (users: UserItem[]) => {
  const queue = await db.collection("pushQueue").get();
  if (queue.empty) return { recipients: 0, sent: 0 };

  const ordersByOwner = await getQueuedOrdersByOwner(queue.docs.map((doc) => doc.id));
  const pushStats = await sendNewOrdersPushNotifications(ordersByOwner, users);
  if (pushStats.recipients > 0 && pushStats.sent === 0) {
    throw new Error("No push was delivered, the queue is kept for the next run");
  }

  for (const chunk of chunkArray(queue.docs, FIRESTORE_BATCH_LIMIT)) {
    const batch = db.batch();
    chunk.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }

  return pushStats;
};

const IMPORT_LEASE_MS = 15 * 60 * 1000;
const processId = randomUUID();

const importLeaseRef = () => db.collection("jobLocks").doc("ordersImport");

const formatLeaseTime = (time: number) => {
  const roundedUpToMinute = Math.ceil(time / 60_000) * 60_000;
  return new Intl.DateTimeFormat("ru-RU", { timeZone: env.CRON_TZ, hour: "2-digit", minute: "2-digit" }).format(
    roundedUpToMinute,
  );
};

export class ImportAlreadyRunningError extends Error {
  constructor(busyUntil?: number) {
    super(
      busyUntil === undefined
        ? "Импорт заказов уже выполняется"
        : `Импорт заказов уже выполняется в другом процессе, блокировка снимется не позже ${formatLeaseTime(busyUntil)} (${env.CRON_TZ})`,
    );
  }
}

const acquireImportLease = async () => {
  const busyUntil = await db.runTransaction(async (transaction) => {
    const ref = importLeaseRef();
    const snapshot = await transaction.get(ref);
    const now = snapshot.readTime.toMillis();
    const owner: unknown = snapshot.get("owner");
    const expiresAt: unknown = snapshot.get("expiresAt");
    const leaseBusyUntil = getImportLeaseBusyUntil({ owner, expiresAt }, processId, now);
    if (leaseBusyUntil !== undefined) return leaseBusyUntil;

    transaction.set(ref, { owner: processId, expiresAt: new Date(now + IMPORT_LEASE_MS).toISOString() });
    return undefined;
  });

  if (busyUntil !== undefined) throw new ImportAlreadyRunningError(busyUntil);
};

const releaseImportLease = async () => {
  try {
    await db.runTransaction(async (transaction) => {
      const ref = importLeaseRef();
      const snapshot = await transaction.get(ref);
      if (snapshot.get("owner") === processId) transaction.delete(ref);
    });
  } catch (error) {
    console.error("Import lease release failed:", error);
  }
};

let isImportRunning = false;

export const isOrdersImportRunning = () => isImportRunning;

export const runOrdersImport = async (
  trigger: "cron" | "manual",
  maxUserReassignments = DEFAULT_MAX_USER_REASSIGNMENTS,
): Promise<ImportStats> => {
  if (isImportRunning) throw new ImportAlreadyRunningError();

  isImportRunning = true;

  try {
    await acquireImportLease();
    return await importOrders(trigger, maxUserReassignments);
  } finally {
    await releaseImportLease();
    isImportRunning = false;
  }
};

const importOrders = async (
  trigger: "cron" | "manual",
  maxUserReassignments: number,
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

  const { users, ...usersByCode } = await getUsersData();
  const userCodeById = new Map(users.map((user) => [user.id, user.code]));
  const { uniqueItems, duplicateCodes } = keepNewestRowPerOrderCode(importItems);

  const orderCodes = uniqueItems
    .map((item) => item["Номер накладной"]?.trim())
    .filter((code): code is string => Boolean(code));

  const ordersMap = await getOrdersMapByCodes(orderCodes);
  const internalsMap = await getOrderInternalsByIds(
    Object.values(ordersMap).flatMap((order) => (order ? [order.id] : [])),
  );

  const stats: ImportStats = {
    totalRows: sheetRows.length,
    validRows: importItems.length,
    created: 0,
    updated: 0,
    skippedMissingUsers: 0,
    skippedDuplicateUsers: 0,
    skippedMissingOrderCodes: 0,
    skippedEmptyRows: Math.max(0, sheetRows.length - importItems.length - 1),
    pushRecipients: 0,
    pushNotificationsSent: 0,
    duplicateOrderCodes: duplicateCodes,
    duplicateUserCodes: [],
    codeCollisions: [],
    unrecognizedDates: [],
  };

  const today = getCalendarDate(env.CRON_TZ);

  const pendingWrites: PendingWrite[][] = [];
  const skippedDuplicateUserCodes = new Set<string>();
  const reassignments: UserReassignment[] = [];

  for (const item of uniqueItems) {
    const orderCode = item["Номер накладной"]?.trim();
    if (!orderCode) {
      stats.skippedMissingOrderCodes += 1;
      continue;
    }

    const { code: userCode, isDuplicate, user } = findUserByCode(usersByCode, item["КОД"]);
    if (isDuplicate) {
      stats.skippedDuplicateUsers += 1;
      skippedDuplicateUserCodes.add(userCode);
      continue;
    }

    if (!user) {
      stats.skippedMissingUsers += 1;
      continue;
    }

    if (hasUnrecognizedDate(item)) stats.unrecognizedDates.push(orderCode);

    const parsedOrder = parseObject(generateOrderItem(item)) as Partial<OrderItem>;
    const internals = parseObject(generateOrderInternals(item));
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

      const orderRef = db.collection("orders").doc();
      pendingWrites.push([
        { ref: orderRef, data, merge: false },
        { ref: orderInternalsRef(orderRef.id), data: internals, merge: false },
        { ref: pushQueueRef(orderRef.id), data: { createdAt: data.createdate }, merge: false },
      ]);
      stats.created += 1;
      continue;
    }

    const patch: Partial<OrderItem> = { ...parsedOrder, userId: user.id };
    const { arrivalDate, paymentDate, ...shipmentPatch } = patch;

    if (
      !isPatchApplied(shipmentPatch, existingOrder) &&
      isLaterShipmentWithSameCode(orderCode, arrivalDate, existingOrder.arrivalDate, today)
    ) {
      stats.codeCollisions.push(orderCode);
      continue;
    }

    if (existingOrder.userId !== user.id) {
      reassignments.push({
        orderCode,
        fromUserCode: userCodeById.get(existingOrder.userId) ?? existingOrder.userId,
        toUserCode: userCode,
      });
    }

    const isStoredPackingListStale = packingList !== undefined || existingOrder.userId !== user.id;
    const shouldDeletePackingList =
      isStoredPackingListStale && patch.packingList === undefined && Object.hasOwn(existingOrder, "packingList");
    const writes: PendingWrite[] = [];

    if (shouldDeletePackingList || !isPatchApplied(patch, existingOrder)) {
      const data = shouldDeletePackingList ? { ...patch, packingList: FieldValue.delete() } : patch;
      writes.push({ ref: db.collection("orders").doc(existingOrder.id), data, merge: true });
    }

    if (!isPatchApplied(internals, internalsMap[existingOrder.id] ?? {})) {
      writes.push({ ref: orderInternalsRef(existingOrder.id), data: internals, merge: true });
    }

    if (writes.length === 0) continue;

    pendingWrites.push(writes);
    stats.updated += 1;
  }

  ensureReassignmentsWithinLimit(reassignments, maxUserReassignments);
  stats.duplicateUserCodes = Array.from(skippedDuplicateUserCodes);
  stats.duplicateOrderCodes = duplicateCodes.filter((code) => !stats.codeCollisions.includes(code));

  await flushBatches(pendingWrites);

  if (trigger === "cron") {
    try {
      const pushStats = await sendQueuedPushNotifications(users);
      stats.pushRecipients = pushStats.recipients;
      stats.pushNotificationsSent = pushStats.sent;
    } catch (error) {
      console.error("Push notifications failed:", error);
    }
  }

  return stats;
};
