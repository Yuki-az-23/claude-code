// Run with: node --test scripts/backfill-duplicate-comments.test.ts (Node 24+)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./backfill-duplicate-comments.ts", import.meta.url));

test("exits non-zero without a token", () => {
  const { status } = spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, GITHUB_TOKEN: "" },
  });
  assert.equal(status, 1);
});
