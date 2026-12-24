import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, before, describe, mock, test } from "node:test";

import bcrypt from "bcryptjs";
import Fastify, { type FastifyInstance } from "fastify";

const PASSWORD_HASH = bcrypt.hashSync("secret-1", 4);
const TWIN_PASSWORD_HASH = bcrypt.hashSync("secret-2", 4);

const USERS = [
  { id: "client", code: "ZA-1", passwordHash: PASSWORD_HASH },
  { id: "upper-twin", code: "ZB-2", passwordHash: PASSWORD_HASH },
  { id: "mixed-twin", code: "Zb-2", passwordHash: TWIN_PASSWORD_HASH },
  { id: "locked", code: "ZC-3", passwordHash: PASSWORD_HASH },
];

const toSnapshot = (data: Record<string, unknown> | undefined, id: string) => ({
  id,
  get: (field: string) => data?.[field],
});

const fakeCollection = (name: string) => ({
  where: (_field: string, _operator: string, code: string) => ({
    limit: () => ({
      get: async () => {
        const docs = USERS.filter((user) => user.code === code).map((user) => toSnapshot(user, user.id));

        return { docs, size: docs.length, empty: docs.length === 0 };
      },
    }),
  }),
  doc: (id: string) => ({
    get: async () => toSnapshot(name === "credentials" ? USERS.find((user) => user.id === id) : undefined, id),
  }),
});

describe("POST /auth/login", () => {
  let app: FastifyInstance;

  const login = (code: string, password: string) => {
    return app.inject({ method: "POST", url: "/auth/login", payload: { code, password } });
  };

  before(async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    Object.assign(process.env, {
      FIREBASE_PROJECT_ID: "demo-eleven-cargo",
      FIREBASE_CLIENT_EMAIL: "test@demo-eleven-cargo.iam.gserviceaccount.com",
      FIREBASE_PRIVATE_KEY: privateKey,
      GOOGLE_SPREADSHEET_ID: "test",
    });

    const { db } = await import("../src/firebase");
    const { authRoutes } = await import("../src/auth");

    mock.method(db, "collection", fakeCollection);

    app = Fastify();
    await app.register(authRoutes);
  });

  after(() => app.close());

  test("accepts the code in any case and returns it as stored", async () => {
    for (const code of ["ZA-1", "za-1", "Za-1", " za-1 "]) {
      const response = await login(code, "secret-1");

      assert.equal(response.statusCode, 200, code);
      assert.equal(response.json().user.id, "client");
      assert.equal(response.json().user.code, "ZA-1");
    }
  });

  test("prefers the exact code when two clients differ only by case", async () => {
    assert.equal((await login("Zb-2", "secret-2")).json().user.id, "mixed-twin");
    assert.equal((await login("ZB-2", "secret-1")).json().user.id, "upper-twin");
    assert.equal((await login("Zb-2", "secret-1")).statusCode, 401);
  });

  test("rejects an unknown code", async () => {
    assert.equal((await login("zz-9", "secret-1")).statusCode, 401);
  });

  test("counts failed attempts across all spellings of a code", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await login(attempt % 2 === 0 ? "zc-3" : "ZC-3", "wrong");

      assert.equal(response.statusCode, 401);
    }

    assert.equal((await login("Zc-3", "secret-1")).statusCode, 429);
    assert.equal((await login("ZC-3", "secret-1")).statusCode, 429);
  });
});
