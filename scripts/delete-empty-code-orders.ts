import fs from "node:fs";
import path from "node:path";

import type { DocumentData, QueryDocumentSnapshot } from "firebase-admin/firestore";

import { connect, getArg, resolveOutsideWorkspace } from "./lib";

const FIRESTORE_BATCH_LIMIT = 500;

type EmptyCodeOrder = {
  order: QueryDocumentSnapshot;
  twinCode?: string;
  isTwinPaid: boolean;
};

const getText = (data: DocumentData, field: string) => {
  const value: unknown = data[field];
  return typeof value === "string" ? value : "";
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const getInvoiceValue = (data: DocumentData, field: string) => {
  const invoice: unknown = data.invoice;

  return isRecord(invoice) ? invoice[field] : undefined;
};

const getShipmentKey = (data: DocumentData) => {
  return JSON.stringify([
    getText(data, "arrivalDate"),
    getInvoiceValue(data, "title"),
    getInvoiceValue(data, "weight"),
  ]);
};

const parseArgs = (argv: string[]) => ({
  env: getArg(argv, "env"),
  confirmProject: getArg(argv, "confirm-project"),
  out: getArg(argv, "out"),
  shouldDelete: argv.includes("--delete"),
});

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const { db, projectId } = await connect(args.env);

  console.log(`Project: ${projectId} | mode: ${args.shouldDelete ? "delete" : "dry-run"}`);

  const emptyCodeOrders = (await db.collection("orders").where("code", "==", "").get()).docs;
  const userIds = [...new Set(emptyCodeOrders.map((order) => getText(order.data(), "userId")))];
  const results: EmptyCodeOrder[] = [];

  for (const userId of userIds) {
    const userOrders = (await db.collection("orders").where("userId", "==", userId).get()).docs;
    const codedOrders = userOrders.filter((order) => getText(order.data(), "code").trim() !== "");

    for (const order of emptyCodeOrders.filter((item) => getText(item.data(), "userId") === userId)) {
      const twin = codedOrders.find((coded) => getShipmentKey(coded.data()) === getShipmentKey(order.data()));

      results.push({
        order,
        twinCode: twin ? getText(twin.data(), "code") : undefined,
        isTwinPaid: twin ? getText(twin.data(), "paymentDate") !== "" : false,
      });
    }
  }

  console.table(
    results.map(({ order, twinCode, isTwinPaid }) => ({
      id: order.id,
      userId: getText(order.data(), "userId"),
      createdate: getText(order.data(), "createdate"),
      finalPrice: getInvoiceValue(order.data(), "finalPrice"),
      twinCode: twinCode ?? "-",
      twinPaid: isTwinPaid,
    })),
  );

  const targets = results.filter(({ twinCode }) => twinCode !== undefined);
  const withoutTwin = results.length - targets.length;

  console.log(`Orders with empty code: ${results.length} | with a coded twin (to delete): ${targets.length} | without twin (kept): ${withoutTwin}`);

  if (!args.shouldDelete) {
    console.log(`To delete: --delete --confirm-project=${projectId} --out=<directory outside the repos>`);
    return;
  }

  if (args.confirmProject !== projectId) {
    throw new Error(`Refusing to write: pass --confirm-project=${projectId}`);
  }

  if (!args.out) throw new Error("Pass --out=<directory outside the repos> for the backup of deleted orders");

  const backupPath = path.join(
    resolveOutsideWorkspace(args.out),
    `${projectId}-empty-code-orders-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
  const internalsRef = (orderId: string) => db.collection("orderInternals").doc(orderId);
  const internals = targets.length > 0 ? await db.getAll(...targets.map(({ order }) => internalsRef(order.id))) : [];

  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.writeFileSync(
    backupPath,
    JSON.stringify(
      targets.map(({ order }, index) => ({
        id: order.id,
        createTime: order.createTime.toDate().toISOString(),
        updateTime: order.updateTime.toDate().toISOString(),
        data: order.data(),
        internals: internals[index]?.data() ?? null,
      })),
      null,
      2,
    ),
  );
  console.log(`Backup: ${backupPath}`);

  const ordersPerBatch = FIRESTORE_BATCH_LIMIT / 2;

  for (let i = 0; i < targets.length; i += ordersPerBatch) {
    const batch = db.batch();

    for (const { order } of targets.slice(i, i + ordersPerBatch)) {
      batch.delete(order.ref, { lastUpdateTime: order.updateTime });
      batch.delete(internalsRef(order.id));
    }

    try {
      await batch.commit();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Batch failed, an order changed while the script was running? ${reason}. Run the same command again.`);
    }
  }

  console.log(`Deleted: ${targets.length}`);
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
