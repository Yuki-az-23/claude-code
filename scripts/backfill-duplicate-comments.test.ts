// Runs the real script in a child process against a fake GitHub API.
// Run with: node --test scripts/backfill-duplicate-comments.test.ts (Node 24+)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./backfill-duplicate-comments.ts", import.meta.url));
const FAKE_GITHUB = new URL("./fixtures/fake-github.mjs", import.meta.url).href;

const daysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
const issue = (number: number, days = 1) => ({ number, title: "Crash", state: "open", created_at: daysAgo(days) });

const comment = (body: string, type: string) => ({ body, user: { id: 1, type } });
const NOTICE = comment("Found 1 possible duplicate issue:", "Bot");
const chatter = Array.from({ length: 100 }, () => comment("Same here", "User"));

function run(
  world: { issues?: object[]; comments?: object[]; failWrites?: boolean },
  { token = "fake", ...settings }: Record<string, string> = {}
) {
  const { status, stdout } = spawnSync(process.execPath, ["--import", FAKE_GITHUB, SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_TOKEN: token,
      DRY_RUN: "false",
      ...settings,
      FAKE_GITHUB: JSON.stringify({ issues: [issue(7)], comments: [], ...world }),
    },
  });
  const triggered = [...stdout.matchAll(/"issue_number":"(\d+)"/g)].map((match) => Number(match[1]));
  return { status, triggered, stdout };
}

function assertRun(result: ReturnType<typeof run>, status: number, triggered: number[]) {
  assert.deepEqual({ status: result.status, triggered: result.triggered }, { status, triggered });
}

test("triggers the dedupe workflow and exits zero", () => {
  assertRun(run({}), 0, [7]);
});

test("skips an issue whose notice is past the first page of comments", () => {
  assertRun(run({ comments: [...chatter, NOTICE] }), 0, []);
});

test("exits non-zero when a workflow could not be triggered", () => {
  assert.equal(run({ failWrites: true }).status, 1);
});

test("exits non-zero without a token", () => {
  assert.equal(run({}, { token: "" }).status, 1);
});

test("looks at new issues, whatever their number", () => {
  assertRun(run({ issues: [issue(90000)] }), 0, [90000]);
});

test("skips issues older than DAYS_BACK", () => {
  const issues = [issue(9, 5), issue(8, 20), issue(7, 100)];
  assertRun(run({ issues }, { DAYS_BACK: "10" }), 0, [9]);
});

test("looks 90 days back by default", () => {
  assertRun(run({ issues: [issue(8, 80), issue(7, 100)] }), 0, [8]);
});

test("skips pull requests and closed issues, which would waste a Claude run", () => {
  const issues = [{ ...issue(9), pull_request: {} }, { ...issue(8), state: "closed" }, issue(7)];
  assertRun(run({ issues }), 0, [7]);
});

test("stops at MAX_ISSUES and says where to continue", () => {
  const result = run({ issues: [issue(9), issue(8), issue(7)] }, { MAX_ISSUES: "2" });
  assertRun(result, 0, [9, 8]);
  assert.match(result.stdout, /before_issue set to 8\b/);
});

test("continues below BEFORE_ISSUE", () => {
  assertRun(run({ issues: [issue(9), issue(8), issue(7)] }, { BEFORE_ISSUE: "8" }), 0, [7]);
});

test("failed starts count toward MAX_ISSUES", () => {
  const result = run({ issues: [issue(9), issue(8), issue(7)], failWrites: true }, { MAX_ISSUES: "1" });
  assert.equal(result.stdout.match(/Triggering/g)?.length, 1);
});

test("a dry run starts nothing", () => {
  assertRun(run({}, { DRY_RUN: "true" }), 0, []);
});

for (const settings of [{ DAYS_BACK: "abc" }, { DAYS_BACK: "0" }, { MAX_ISSUES: "5x" }, { MAX_ISSUES: "-1" }, { BEFORE_ISSUE: "#8" }]) {
  test(`rejects ${JSON.stringify(settings)} and starts nothing`, () => {
    assertRun(run({}, settings), 1, []);
  });
}

test("works on the repository it runs in", () => {
  const { stdout } = run({}, { GITHUB_REPOSITORY_OWNER: "o", GITHUB_REPOSITORY_NAME: "r" });
  assert.match(stdout, /"path":"\/repos\/o\/r\/actions\/workflows\//);
});
