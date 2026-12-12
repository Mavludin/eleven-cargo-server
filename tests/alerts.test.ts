import assert from "node:assert/strict";
import { test } from "node:test";

import { isTelegramSuccess } from "../src/utils";

test("a sent message is recognized by the ok field", () => {
  assert.equal(isTelegramSuccess('{"ok":true,"result":{"message_id":1}}'), true);
});

test("a refusal is recognized even when the relay responds with 200", () => {
  assert.equal(isTelegramSuccess('{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}'), false);
  assert.equal(isTelegramSuccess("Not found"), false);
  assert.equal(isTelegramSuccess("<!doctype html><html></html>"), false);
  assert.equal(isTelegramSuccess(""), false);
});
