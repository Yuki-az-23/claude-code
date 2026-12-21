// Runs the real script in a child process against a fake GitHub API.
// Run with: node --test scripts/sweep.test.ts (Node 24+)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./sweep.ts", import.meta.url));
const FAKE_GITHUB = new URL("./fixtures/fake-github.mjs", import.meta.url).href;

const daysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString();

// Updated yesterday, so the stale pass leaves it alone.
const issue = (number: number) => ({
  number,
  title: "Crash on start",
  updated_at: daysAgo(1),
  labels: [{ name: "needs-info" }],
});
const LABELED = { event: "labeled", label: { name: "needs-info" }, created_at: daysAgo(20) };
const mentions = Array.from({ length: 100 }, () => ({ event: "mentioned", created_at: daysAgo(30) }));

function run(world: { issues?: object[]; events?: object[]; comments?: object[]; deleted?: number[] }) {
  const { status, stdout } = spawnSync(process.execPath, ["--import", FAKE_GITHUB, SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_TOKEN: "fake",
      GITHUB_REPOSITORY_OWNER: "o",
      GITHUB_REPOSITORY_NAME: "r",
      FAKE_GITHUB: JSON.stringify({ issues: [issue(1)], events: [LABELED], comments: [], ...world }),
    },
  });
  const closed = [...stdout.matchAll(/^#(\d+): closed/gm)].map((match) => Number(match[1]));
  return { status, closed };
}

test("closes an issue whose label has expired", () => {
  assert.deepEqual(run({}), { status: 0, closed: [1] });
});

test("keeps an issue a person commented on", () => {
  const comments = [{ user: { type: "User" }, created_at: daysAgo(5) }];
  assert.deepEqual(run({ comments }), { status: 0, closed: [] });
});

test("a deleted issue does not stop the sweep", () => {
  assert.deepEqual(run({ issues: [issue(1), issue(2)], deleted: [1] }), { status: 0, closed: [2] });
});

test("finds the label past the first page of events", () => {
  assert.deepEqual(run({ events: [...mentions, LABELED] }).closed, [1]);
});

test("closing issues does not make the sweep skip others", () => {
  const issues = Array.from({ length: 150 }, (_, i) => issue(i + 1));
  assert.equal(run({ issues }).closed.length, 150);
});
