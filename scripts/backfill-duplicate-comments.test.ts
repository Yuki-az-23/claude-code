// Runs the real script in a child process against a fake GitHub API.
// Run with: node --test scripts/backfill-duplicate-comments.test.ts (Node 24+)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./backfill-duplicate-comments.ts", import.meta.url));
const FAKE_GITHUB = new URL("./fixtures/fake-github.mjs", import.meta.url).href;

const comment = (body: string, type: string) => ({ body, user: { id: 1, type } });
const NOTICE = comment("Found 1 possible duplicate issue:", "Bot");
const chatter = Array.from({ length: 100 }, () => comment("Same here", "User"));

function run(world: { comments?: object[]; failWrites?: boolean }, token = "fake") {
  const { status, stdout } = spawnSync(process.execPath, ["--import", FAKE_GITHUB, SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_TOKEN: token,
      DRY_RUN: "false",
      FAKE_GITHUB: JSON.stringify({ issues: [{ number: 7, title: "Crash" }], comments: [], ...world }),
    },
  });
  return { status, isTriggered: stdout.includes("/dispatches") };
}

test("triggers the dedupe workflow and exits zero", () => {
  assert.deepEqual(run({}), { status: 0, isTriggered: true });
});

test("skips an issue whose notice is past the first page of comments", () => {
  assert.deepEqual(run({ comments: [...chatter, NOTICE] }), { status: 0, isTriggered: false });
});

test("exits non-zero when a workflow could not be triggered", () => {
  assert.equal(run({ failWrites: true }).status, 1);
});

test("exits non-zero without a token", () => {
  assert.equal(run({}, "").status, 1);
});
