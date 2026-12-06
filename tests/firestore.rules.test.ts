import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import firebase from "firebase/compat/app";
import "firebase/compat/firestore";

type Firestore = firebase.firestore.Firestore;

let env: RulesTestEnvironment;

const guest = () => env.unauthenticatedContext().firestore();
const client = (uid: string) => env.authenticatedContext(uid).firestore();
const admin = () => env.authenticatedContext("admin", { admin: true }).firestore();

const profileQuery = (db: Firestore, userId: string) =>
  db.collection("users").where("id", "==", userId).limit(1).get();
const ordersQuery = (db: Firestore, userIds: string[]) =>
  db.collection("orders").where("userId", "in", userIds).get();
const pushToken = (token: string) => ({ token, platform: "ios", updatedAt: new Date().toISOString() });
const deleteValue = () => firebase.firestore.FieldValue.delete();

before(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-eleven-cargo",
    firestore: { rules: readFileSync(path.join(__dirname, "..", "firestore.rules"), "utf8") },
  });
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await Promise.all([
      db.doc("users/alice").set({ id: "alice", code: "A1", linkedUsersIds: ["bob"], pushTokens: { d1: pushToken("t1") } }),
      db.doc("users/bob").set({ id: "bob", code: "B1", linkedUsersIds: [] }),
      db.doc("users/carol").set({ id: "carol", code: "C1" }),
      db.doc("orders/alice-order").set({ userId: "alice", code: "1" }),
      db.doc("orderInternals/alice-order").set({ density: 100, carrierRate: 3, carrierCost: 30, profit: 20 }),
      db.doc("orders/bob-order").set({ userId: "bob", code: "2" }),
      db.doc("orders/carol-order").set({ userId: "carol", code: "3" }),
      db.doc("config/app").set({ minVersion: "2.1.0" }),
      db.doc("config/cnyRate").set({ rate: 12 }),
      db.doc("screens/about").set({ title: "About", content: "<p>x</p>" }),
      db.doc("credentials/alice").set({ passwordHash: "hash" }),
    ]);
  });
});

after(async () => {
  await env.cleanup();
});

describe("guest: signed out, or app 2.0.5 without Firebase Auth", () => {
  test("reads config before sign-in", async () => {
    await assertSucceeds(guest().doc("config/app").get());
  });

  test("cannot read users", async () => {
    await assertFails(guest().collection("users").get());
    await assertFails(guest().doc("users/alice").get());
    await assertFails(profileQuery(guest(), "alice"));
  });

  test("cannot read orders", async () => {
    await assertFails(guest().collection("orders").get());
    await assertFails(ordersQuery(guest(), ["alice"]));
    await assertFails(guest().doc("orders/alice-order").get());
    await assertFails(guest().doc("orderInternals/alice-order").get());
  });

  test("cannot change push tokens", async () => {
    await assertFails(guest().doc("users/alice").update({ "pushTokens.d1": deleteValue() }));
    await assertFails(guest().doc("users/alice").update({ "pushTokens.d9": pushToken("evil") }));
  });
});

describe("client", () => {
  test("reads own profile by query and by id", async () => {
    await assertSucceeds(profileQuery(client("alice"), "alice"));
    await assertSucceeds(client("alice").doc("users/alice").get());
  });

  test("cannot read other profiles", async () => {
    await assertFails(profileQuery(client("alice"), "bob"));
    await assertFails(client("alice").doc("users/bob").get());
    await assertFails(client("alice").collection("users").get());
  });

  test("reads own orders and orders of linked users", async () => {
    await assertSucceeds(ordersQuery(client("alice"), ["alice", "bob"]));
    await assertSucceeds(client("alice").doc("orders/bob-order").get());
    await assertSucceeds(ordersQuery(client("carol"), ["carol"]));
  });

  test("cannot read orders of users that are not linked", async () => {
    await assertFails(ordersQuery(client("alice"), ["alice", "carol"]));
    await assertFails(ordersQuery(client("bob"), ["bob", "alice"]));
    await assertFails(client("alice").doc("orders/carol-order").get());
    await assertFails(client("alice").collection("orders").get());
  });

  test("cannot read or write internals of own orders", async () => {
    await assertFails(client("alice").doc("orderInternals/alice-order").get());
    await assertFails(client("alice").collection("orderInternals").get());
    await assertFails(client("alice").doc("orderInternals/alice-order").set({ profit: 0 }));
  });

  test("reads config, but not screens or credentials", async () => {
    await assertSucceeds(client("alice").doc("config/cnyRate").get());
    await assertFails(client("alice").collection("screens").get());
    await assertFails(client("alice").doc("credentials/alice").get());
  });

  test("adds and removes own push token", async () => {
    await assertSucceeds(client("alice").doc("users/alice").update({ "pushTokens.d2": pushToken("t2") }));
    await assertSucceeds(client("alice").doc("users/alice").update({ "pushTokens.d1": deleteValue() }));
  });

  test("cannot change other fields of own profile", async () => {
    await assertFails(client("alice").doc("users/alice").update({ code: "C1" }));
    await assertFails(client("alice").doc("users/alice").update({ linkedUsersIds: ["bob", "carol"] }));
    await assertFails(client("alice").doc("users/alice").update({ id: "carol" }));
    await assertFails(client("alice").doc("users/alice").update({ "pushTokens.d2": pushToken("t2"), code: "C1" }));
  });

  test("cannot write other profiles, orders or config", async () => {
    await assertFails(client("alice").doc("users/bob").update({ "pushTokens.d9": pushToken("evil") }));
    await assertFails(client("alice").doc("users/new").set({ id: "new", code: "N1" }));
    await assertFails(client("alice").doc("orders/alice-order").update({ code: "9" }));
    await assertFails(client("alice").doc("config/app").set({ minVersion: "0" }));
  });
});

describe("admin", () => {
  test("needs the admin claim to be boolean true", async () => {
    await assertFails(env.authenticatedContext("x", { admin: "true" }).firestore().collection("users").get());
    await assertFails(env.authenticatedContext("x", { admin: false }).firestore().collection("orders").get());
  });

  test("reads whole collections, queries and missing documents", async () => {
    await assertSucceeds(admin().collection("users").get());
    await assertSucceeds(admin().collection("orders").get());
    await assertSucceeds(admin().collection("screens").get());
    await assertSucceeds(admin().doc("orderInternals/alice-order").get());
    await assertSucceeds(admin().collection("users").where("code", "==", "A1").limit(2).get());
    await assertSucceeds(admin().doc("users/missing").get());
  });

  test("creates, updates and deletes users, orders, order internals and screens", async () => {
    const db = admin();
    await assertSucceeds(db.doc("users/new").set({ id: "new", code: "N1", createdate: new Date().toISOString() }));
    await assertSucceeds(db.doc("users/new").update({ firstname: "Name", linkedUsersIds: ["alice"] }));
    await assertSucceeds(db.doc("users/new").delete());
    await assertSucceeds(db.doc("orders/new-order").set({ userId: "bob", code: "4" }));
    await assertSucceeds(db.doc("orderInternals/new-order").set({ carrierRate: 3, profit: 1 }));
    await assertSucceeds(db.doc("orders/alice-order").update({ packingList: deleteValue(), paymentDate: null }));
    await assertSucceeds(db.doc("orderInternals/alice-order").set({ profit: 25 }, { merge: true }));
    const batch = db.batch();
    batch.delete(db.doc("orders/new-order"));
    batch.delete(db.doc("orderInternals/new-order"));
    await assertSucceeds(batch.commit());
    await assertSucceeds(db.doc("screens/new").set({ title: "New", content: "" }));
  });

  test("cannot write order internals into orders", async () => {
    const db = admin();
    await assertFails(db.doc("orders/new-order").set({ userId: "bob", code: "4", hiddenInvoice: { orderIncome: 1 } }));
    await assertFails(db.doc("orders/new-order").set({ userId: "bob", code: "4", invoice: { price: 3, amount: 10 } }));
    await assertFails(db.doc("orders/new-order").set({ userId: "bob", code: "4", internals: { profit: 1 } }));
    await assertFails(db.doc("orders/alice-order").update({ "internals.carrierRate": 3 }));
    await assertFails(db.doc("orders/alice-order").update({ hiddenInvoice: null }));
    await assertFails(db.doc("orders/alice-order").update({ "invoice.price": 3 }));
    await assertSucceeds(db.doc("orders/alice-order").update({ invoice: { amount: 10 }, hiddenInvoice: deleteValue() }));
  });

  test("updates an order with old internals only by removing them, deletes it as is", async () => {
    const legacyOrder = { userId: "alice", code: "5", invoice: { price: 3, amount: 10 }, hiddenInvoice: { density: 100 } };
    await env.withSecurityRulesDisabled(async (context) => {
      await context.firestore().doc("orders/legacy-1").set(legacyOrder);
      await context.firestore().doc("orders/legacy-2").set(legacyOrder);
    });

    const db = admin();
    await assertFails(db.doc("orders/legacy-1").update({ code: "6" }));
    await assertSucceeds(db.doc("orders/legacy-1").update({ code: "6", invoice: { amount: 10 }, hiddenInvoice: deleteValue() }));
    await assertSucceeds(db.doc("orders/legacy-2").delete());
  });

  test("cannot read credentials or write config", async () => {
    await assertFails(admin().doc("credentials/alice").get());
    await assertFails(admin().doc("config/app").set({ minVersion: "0" }));
  });
});
