import type { DocumentData, DocumentSnapshot, Firestore, QueryDocumentSnapshot, WriteBatch } from "firebase-admin/firestore";

import { connect, getArg } from "./lib";

const FIRESTORE_BATCH_LIMIT = 500;
const GET_ALL_CHUNK_SIZE = 100;
const AUTH_LOOKUP_LIMIT = 100;
const AUTHOR_FIELDS = ["createdby", "updatedby"];
const HIDDEN_INVOICE_KEYS = ["density", "transAmount", "orderIncome"];

const LEGACY_PATHS: Record<string, string> = {
  density: "hiddenInvoice.density",
  carrierRate: "invoice.price",
  carrierCost: "hiddenInvoice.transAmount",
  profit: "hiddenInvoice.orderIncome",
};

type OrderPlan = {
  order: QueryDocumentSnapshot;
  internals?: DocumentSnapshot;
  moved: Record<string, number>;
  update: DocumentData;
};

type UserPlan = {
  user: QueryDocumentSnapshot;
  update: DocumentData;
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const isLegacyDataValid = (order: DocumentSnapshot) => {
  const hiddenInvoice: unknown = order.get("hiddenInvoice");
  if (hiddenInvoice != null && !isRecord(hiddenInvoice)) return false;
  if (isRecord(hiddenInvoice) && Object.keys(hiddenInvoice).some((key) => !HIDDEN_INVOICE_KEYS.includes(key))) return false;

  return Object.values(LEGACY_PATHS).every((legacyPath) => {
    const value: unknown = order.get(legacyPath);
    return value == null || (typeof value === "number" && Number.isFinite(value));
  });
};

const hasLegacyNumbers = (order: DocumentSnapshot) => {
  return Object.values(LEGACY_PATHS).some((legacyPath) => typeof order.get(legacyPath) === "number");
};

const getAuthorEmails = (docs: QueryDocumentSnapshot[]) => {
  const values = docs.flatMap((doc) => AUTHOR_FIELDS.map((field): unknown => doc.get(field)));
  const emails = values.filter((value): value is string => typeof value === "string" && value.includes("@"));

  return [...new Set(emails.map((email) => email.toLowerCase()))];
};

const getUidByEmail = async (emails: string[]) => {
  const { getAuth } = await import("firebase-admin/auth");
  const uidByEmail = new Map<string, string>();

  for (let i = 0; i < emails.length; i += AUTH_LOOKUP_LIMIT) {
    const { users } = await getAuth().getUsers(emails.slice(i, i + AUTH_LOOKUP_LIMIT).map((email) => ({ email })));

    for (const user of users) {
      if (user.email) uidByEmail.set(user.email.toLowerCase(), user.uid);
    }
  }

  return uidByEmail;
};

const commitInChunks = async <T>(db: Firestore, items: T[], perBatch: number, add: (batch: WriteBatch, item: T) => void) => {
  for (let i = 0; i < items.length; i += perBatch) {
    const batch = db.batch();
    items.slice(i, i + perBatch).forEach((item) => add(batch, item));

    try {
      await batch.commit();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Batch failed, data changed while the script was running? ${reason}. Run the same command again.`);
    }
  }
};

const main = async () => {
  const argv = process.argv.slice(2);
  const { db, projectId } = await connect(getArg(argv, "env"));
  const { FieldValue } = await import("firebase-admin/firestore");
  const isWrite = getArg(argv, "confirm-project") === projectId;

  console.log(`Project: ${projectId} | mode: ${isWrite ? "write" : "dry-run"}`);

  const orders = (await db.collection("orders").get()).docs;
  const users = (await db.collection("users").get()).docs;
  const authorEmails = getAuthorEmails([...orders, ...users]);
  const uidByEmail = await getUidByEmail(authorEmails);

  const getAuthorUpdate = (doc: DocumentSnapshot) => {
    const update: DocumentData = {};

    for (const field of AUTHOR_FIELDS) {
      const value: unknown = doc.get(field);
      if (typeof value !== "string" || !value.includes("@")) continue;
      update[field] = uidByEmail.get(value.toLowerCase()) ?? FieldValue.delete();
    }

    return update;
  };

  const invalidOrderIds = orders.filter((order) => !isLegacyDataValid(order)).map((order) => order.id);
  const validOrders = orders.filter((order) => !invalidOrderIds.includes(order.id));
  const ordersToMove = validOrders.filter(hasLegacyNumbers);
  const internalsById = new Map<string, DocumentSnapshot>();

  for (let i = 0; i < ordersToMove.length; i += GET_ALL_CHUNK_SIZE) {
    const chunk = ordersToMove.slice(i, i + GET_ALL_CHUNK_SIZE);
    const snapshots = await db.getAll(...chunk.map((order) => db.collection("orderInternals").doc(order.id)));
    snapshots.forEach((snapshot) => internalsById.set(snapshot.id, snapshot));
  }

  let keptValues = 0;
  const orderPlans: OrderPlan[] = [];

  for (const order of validOrders) {
    const internals = internalsById.get(order.id);
    const moved: Record<string, number> = {};
    const update = getAuthorUpdate(order);

    for (const [key, legacyPath] of Object.entries(LEGACY_PATHS)) {
      const value: unknown = order.get(legacyPath);
      if (typeof value !== "number") continue;

      if (internals?.get(key) === undefined) {
        moved[key] = value;
      } else {
        keptValues += 1;
      }
    }

    if (order.get("hiddenInvoice") !== undefined) update.hiddenInvoice = FieldValue.delete();
    if (order.get("invoice.price") !== undefined) update["invoice.price"] = FieldValue.delete();
    if (Object.keys(update).length > 0) orderPlans.push({ order, internals, moved, update });
  }

  const userPlans: UserPlan[] = users
    .map((user) => {
      const update = getAuthorUpdate(user);
      if (user.get("pasword") !== undefined) update.pasword = FieldValue.delete();
      return { user, update };
    })
    .filter(({ update }) => Object.keys(update).length > 0);

  const withMoved = orderPlans.filter(({ moved }) => Object.keys(moved).length > 0);

  console.table({
    "orders total": orders.length,
    "orders to update": orderPlans.length,
    "internals to create": withMoved.filter(({ internals }) => !internals?.exists).length,
    "internals to fill (document exists)": withMoved.filter(({ internals }) => internals?.exists).length,
    "legacy values dropped (internals already set)": keptValues,
    "users to update (createdby/updatedby, pasword)": userPlans.length,
    "users with plaintext pasword": userPlans.filter(({ user }) => user.get("pasword") !== undefined).length,
  });

  if (authorEmails.length > 0) {
    console.table(Object.fromEntries(authorEmails.map((email) => [email, uidByEmail.get(email) ?? "no account, field deleted"])));
  }

  if (invalidOrderIds.length > 0) {
    console.log(`Skipped, unexpected hiddenInvoice or invoice.price (fix by hand): ${invalidOrderIds.join(", ")}`);
  }

  if (!isWrite) {
    console.log(`Dry run. Back up with export-firestore.ts, then pass --confirm-project=${projectId} to write`);
    return;
  }

  await commitInChunks(db, orderPlans, FIRESTORE_BATCH_LIMIT / 2, (batch, { order, internals, moved, update }) => {
    if (Object.keys(moved).length > 0) {
      if (internals?.exists && internals.updateTime) {
        batch.update(internals.ref, moved, { lastUpdateTime: internals.updateTime });
      } else {
        batch.create(db.collection("orderInternals").doc(order.id), moved);
      }
    }

    batch.update(order.ref, update, { lastUpdateTime: order.updateTime });
  });

  await commitInChunks(db, userPlans, FIRESTORE_BATCH_LIMIT, (batch, { user, update }) => {
    batch.update(user.ref, update, { lastUpdateTime: user.updateTime });
  });

  console.log(`Updated orders: ${orderPlans.length}, users: ${userPlans.length}. Run without --confirm-project to check: every counter should be 0`);
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
