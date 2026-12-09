import assert from "node:assert/strict";
import { test } from "node:test";

import packageJson from "../package.json";

test("start script execs node so a stop signal reaches the shutdown handler", () => {
  assert.match(packageJson.scripts.start, /^exec node /);
});
