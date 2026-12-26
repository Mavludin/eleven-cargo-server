import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  ensureReassignmentsWithinLimit,
  findUserByCode,
  getArrivalTime,
  getCalendarDate,
  getImportLeaseBusyUntil,
  hasUnrecognizedDate,
  indexUsersByCode,
  isLaterShipmentWithSameCode,
  parseDate,
  toImportOrderItems,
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

describe("isLaterShipmentWithSameCode", () => {
  const day = (date: string) => `${date}T00:00:00.000Z`;

  test("catches a new shipment in transit that reuses last year's code", () => {
    assert.equal(isLaterShipmentWithSameCode("ZA-6161-1404-1", null, day("2026-05-07"), "2027-04-20"), true);
  });

  test("catches a new shipment that already has its own arrival date", () => {
    assert.equal(isLaterShipmentWithSameCode("ZA-6161-1404-1", day("2027-05-10"), day("2026-05-07"), "2027-05-12"), true);
  });

  test("catches a reused code across the new year", () => {
    assert.equal(isLaterShipmentWithSameCode("ZA-1-2812-1", null, day("2026-01-20"), "2027-01-05"), true);
  });

  test("keeps the same shipment with the arrival date from the sheet", () => {
    assert.equal(isLaterShipmentWithSameCode("ZA-1-1404-1", day("2026-05-07"), day("2026-05-07"), "2026-12-18"), false);
    assert.equal(isLaterShipmentWithSameCode("ZA-1-2812-1", day("2027-01-20"), day("2027-01-20"), "2027-02-01"), false);
  });

  test("keeps the same shipment marked as arrived in the admin panel", () => {
    assert.equal(isLaterShipmentWithSameCode("ZA-1-0112-1", null, day("2026-12-15"), "2026-12-18"), false);
  });

  test("keeps a shipment whose code date is a day after its arrival", () => {
    assert.equal(isLaterShipmentWithSameCode("ZA-1-1904-1", day("2026-04-18"), day("2026-04-18"), "2026-12-18"), false);
  });

  test("cannot tell without an arrival date or a valid code date", () => {
    assert.equal(isLaterShipmentWithSameCode("ZA-1-1404-1", null, null, "2027-04-20"), false);
    assert.equal(isLaterShipmentWithSameCode("ZA-6161-0000-1712-1", null, day("2025-01-10"), "2026-12-18"), false);
    assert.equal(isLaterShipmentWithSameCode("ZA-1-3102-1", null, day("2025-01-10"), "2026-12-18"), false);
    assert.equal(isLaterShipmentWithSameCode("ZA-1-140-1", null, day("2025-01-10"), "2026-12-18"), false);
  });
});

describe("parseDate", () => {
  test("reads a sheet date with any of the used separators", () => {
    for (const value of ["29.05.2026", "29-05-2026", "29/05/2026", "29,05,2026", " 29.5.2026 "]) {
      assert.equal(parseDate(value), "2026-05-29T00:00:00.000Z", value);
    }
  });

  test("rejects a mistyped year instead of storing a date from another century", () => {
    for (const value of ["29.05.0226", "29.05.226", "29.05.26", "29.05.2", "29.05.1926", "29.05.20266", "29.05.0000"]) {
      assert.equal(parseDate(value), null, value);
    }
  });

  test("rejects a day that does not exist, a note and an empty cell", () => {
    for (const value of ["31.02.2026", "29.13.2026", "ПОТЕРЯНО", ""]) {
      assert.equal(parseDate(value), null, value);
    }
  });
});

const row = (paymentDate: string, arrivalDate: string) => {
  const [item] = toImportOrderItems([
    ["Номер накладной", "оплачено дата", "Дата прибытия мск\""],
    ["ZA-1-1404-1", paymentDate, arrivalDate],
  ]);

  return item;
};

describe("hasUnrecognizedDate", () => {
  test("reports a mistyped date in either column", () => {
    assert.equal(hasUnrecognizedDate(row("29.05.0226", "20.05.2026")), true);
    assert.equal(hasUnrecognizedDate(row("", "20.05")), true);
  });

  test("ignores valid dates, empty cells and notes", () => {
    assert.equal(hasUnrecognizedDate(row("29.05.2026", "20.05.2026")), false);
    assert.equal(hasUnrecognizedDate(row("", " ")), false);
    assert.equal(hasUnrecognizedDate(row("забыли на складе", "ПОТЕРЯНО")), false);
  });
});

describe("getArrivalTime", () => {
  const arrived = getArrivalTime(row("", "12.11.2026"));

  test("treats a row without an arrival date as the newest", () => {
    assert.ok(getArrivalTime(row("", "")) > arrived);
    assert.ok(getArrivalTime(row("", "ПОТЕРЯНО")) > arrived);
  });

  test("does not let a mistyped arrival date win over a valid one", () => {
    assert.ok(getArrivalTime(row("", "12.03.0226")) < arrived);
  });
});

describe("getCalendarDate", () => {
  test("takes the date in the given time zone, not in UTC", () => {
    assert.equal(getCalendarDate("Europe/Moscow", new Date("2026-12-17T22:30:00.000Z")), "2026-12-18");
    assert.equal(getCalendarDate("UTC", new Date("2026-12-17T22:30:00.000Z")), "2026-12-17");
  });
});
