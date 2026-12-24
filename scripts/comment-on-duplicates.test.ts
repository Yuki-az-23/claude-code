// Runs the real script with a stand-in gh that records its arguments.
// Run with: node --test scripts/comment-on-duplicates.test.ts (Node 24+, needs jq)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./comment-on-duplicates.sh", import.meta.url));

function run(repository: string) {
  const dir = mkdtempSync(join(tmpdir(), "comment-on-duplicates-"));
  try {
    writeFileSync(join(dir, "gh"), '#!/bin/sh\nprintf "%s " "$@" >> "$GH_LOG"\n', { mode: 0o755 });
    writeFileSync(join(dir, "event.json"), JSON.stringify({ inputs: { issue_number: "7" } }));
    const { status } = spawnSync("bash", [SCRIPT, "--potential-duplicates", "5"], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GH_LOG: join(dir, "log"),
        GITHUB_EVENT_PATH: join(dir, "event.json"),
        GITHUB_REPOSITORY: repository,
      },
    });
    return { status, calls: readFileSync(join(dir, "log"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test("reads and comments only in the repository it runs in", () => {
  const { status, calls } = run("o/r");
  assert.equal(status, 0);
  assert.match(calls, /issue comment 7 --repo o\/r /);
  assert.match(calls, /https:\/\/github\.com\/o\/r\/issues\/5/);
  assert.doesNotMatch(calls, /anthropics/);
});

test("uses Anthropic's repository when none is set", () => {
  assert.match(run("").calls, /issue comment 7 --repo anthropics\/claude-code /);
});
