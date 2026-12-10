import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  ensureReassignmentsWithinLimit,
  findUserByCode,
  getImportLeaseBusyUntil,
  indexUsersByCode,
  type UserReassignment,
} from "../src/utils";

describe("indexUsersByCode", () => {
  test("matches a code without surrounding spaces", () => {
    const { byCode } = indexUsersByCode([{ id: "a", code: " ZA-1 " }]);

    assert.equal(byCode.get("ZA-1")?.id, "a");
  });

  test("leaves out a code shared by several clients", () => {
    const { byCode, duplicateCodes } = indexUsersByCode([
      { id: "a", code: "ZA-1" },
      { id: "b", code: "ZA-1 " },
      { id: "c", code: "ZA-2" },
    ]);

    assert.deepEqual([...duplicateCodes], ["ZA-1"]);
    assert.equal(byCode.has("ZA-1"), false);
    assert.equal(byCode.get("ZA-2")?.id, "c");
  });

  test("ignores clients without a code", () => {
    const { byCode, duplicateCodes } = indexUsersByCode([
      { id: "a", code: "" },
      { id: "b", code: " " },
      { id: "c" },
    ]);

    assert.equal(byCode.size, 0);
    assert.equal(duplicateCodes.size, 0);
  });

  test("keeps a numeric code", () => {
    const { byCode } = indexUsersByCode([{ id: "a", code: 1234 }]);

    assert.equal(byCode.get("1234")?.id, "a");
  });
});

describe("findUserByCode", () => {
  test("finds a client by a sheet code with surrounding spaces", () => {
    const users = indexUsersByCode([{ id: "a", code: "ZA-1" }]);

    assert.deepEqual(findUserByCode(users, " ZA-1 "), {
      code: "ZA-1",
      isDuplicate: false,
      user: { id: "a", code: "ZA-1" },
    });
  });

  test("marks a code shared by several clients instead of picking one", () => {
    const users = indexUsersByCode([
      { id: "a", code: "ZA-1" },
      { id: "b", code: "ZA-1" },
    ]);

    assert.deepEqual(findUserByCode(users, "ZA-1 "), { code: "ZA-1", isDuplicate: true, user: undefined });
  });

  test("finds nobody for an empty or missing code", () => {
    const users = indexUsersByCode([{ id: "a", code: "ZA-1" }]);

    assert.equal(findUserByCode(users, "").user, undefined);
    assert.equal(findUserByCode(users, undefined).user, undefined);
  });
});

describe("ensureReassignmentsWithinLimit", () => {
  const reassignments = (count: number): UserReassignment[] =>
    Array.from({ length: count }, (_, index) => ({
      orderCode: `ZA-1-${index}`,
      fromUserCode: "ZA-1",
      toUserCode: "ZA-2",
    }));

  test("lets the import through up to the limit", () => {
    assert.doesNotThrow(() => ensureReassignmentsWithinLimit(reassignments(20), 20));
  });

  test("stops the import above the limit", () => {
    assert.throws(
      () => ensureReassignmentsWithinLimit(reassignments(21), 20),
      /у 21 грузов меняется клиент \(порог 20\).*maxUserReassignments=21.*ZA-1-0: ZA-1 → ZA-2.* и др\./,
    );
  });
});

describe("getImportLeaseBusyUntil", () => {
  const now = Date.parse("2026-12-10T09:00:00.000Z");
  const lease = (owner: unknown, expiresAt: unknown) => ({ owner, expiresAt });

  test("blocks while another process holds an unexpired lease", () => {
    assert.equal(getImportLeaseBusyUntil(lease("other", "2026-12-10T09:10:00.000Z"), "me", now), Date.parse("2026-12-10T09:10:00.000Z"));
  });

  test("lets the import run once the lease has expired", () => {
    assert.equal(getImportLeaseBusyUntil(lease("other", "2026-12-10T09:00:00.000Z"), "me", now), undefined);
  });

  test("does not block on a lease of the same process", () => {
    assert.equal(getImportLeaseBusyUntil(lease("me", "2026-12-10T09:10:00.000Z"), "me", now), undefined);
  });

  test("does not block without a lease or with a broken one", () => {
    assert.equal(getImportLeaseBusyUntil(lease(undefined, undefined), "me", now), undefined);
    assert.equal(getImportLeaseBusyUntil(lease("other", "soon"), "me", now), undefined);
    assert.equal(getImportLeaseBusyUntil(lease("other", Date.parse("2026-12-10T09:10:00.000Z")), "me", now), undefined);
  });
});
