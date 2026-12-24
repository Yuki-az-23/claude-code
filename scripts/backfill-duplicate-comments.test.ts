// Runs the real script in a child process against a fake GitHub API.
// Run with: node --test scripts/backfill-duplicate-comments.test.ts (Node 24+)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./backfill-duplicate-comments.ts", import.meta.url));
const FAKE_GITHUB = new URL("./fixtures/fake-github.mjs", import.meta.url).href;

const OPENED_BEFORE = "2025-07-29T18:05:36Z";
const daysBefore = (days: number) => new Date(Date.parse(OPENED_BEFORE) - days * 86400000).toISOString();
// Higher numbers are newer, as on GitHub.
const issue = (number: number, days = 10 - number / 100) => ({ number, title: "Crash", state: "open", created_at: daysBefore(days) });

const comment = (body: string, type: string) => ({ body, user: { id: 1, type } });
const NOTICE = comment("Found 1 possible duplicate issue:", "Bot");
const chatter = Array.from({ length: 100 }, () => comment("Same here", "User"));

function run(
  world: { issues?: object[]; comments?: object[]; failWrites?: boolean; gone?: string[]; failReads?: string; lastPageNumber?: number },
  { token = "fake", ...settings }: Record<string, string> = {}
) {
  const { status, stdout } = spawnSync(process.execPath, ["--import", FAKE_GITHUB, SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_TOKEN: token,
      DRY_RUN: "false",
      OPENED_BEFORE,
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
  assertRun(run({ issues: [issue(90000, 1)] }), 0, [90000]);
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

test("stops at a failed start and says how to continue with that issue", () => {
  const result = run({ issues: [issue(9), issue(8), issue(7)], failWrites: true });
  assertRun(result, 1, []);
  assert.equal(result.stdout.match(/Triggering/g)?.length, 1);
  assert.match(result.stdout, /before_issue set to 10\b/);
});

test("says where to continue when the comments can't be read", () => {
  const result = run({ issues: [issue(9)], failReads: "/9/comments" });
  assertRun(result, 1, []);
  assert.match(result.stdout, /before_issue set to 10\b/);
});

test("a deleted issue does not stop the others", () => {
  assertRun(run({ issues: [issue(9), issue(8), issue(7)], gone: ["/8/comments"] }), 0, [9, 7]);
});

test("skips issues opened after OPENED_BEFORE", () => {
  assertRun(run({ issues: [issue(9, -1), issue(8, 1)] }), 0, [8]);
});

test("OPENED_BEFORE moves the end of the period, and DAYS_BACK counts from it", () => {
  const issues = [issue(9, 10), issue(8, 25), issue(7, 60)];
  assertRun(run({ issues }, { OPENED_BEFORE: "2025-07-10", DAYS_BACK: "30" }), 0, [8]);
});

test("reaches issues past the last page number GitHub accepts", () => {
  const issues = Array.from({ length: 250 }, (_, i) => issue(i + 1));
  assertRun(run({ issues, lastPageNumber: 1 }, { MAX_ISSUES: "2" }), 0, [250, 249]);
  assertRun(run({ issues, lastPageNumber: 1 }, { BEFORE_ISSUE: "3" }), 0, [2, 1]);
});

test("a dry run starts nothing", () => {
  assertRun(run({}, { DRY_RUN: "true" }), 0, []);
});

test("a dry run doesn't say to continue past issues it only listed", () => {
  const result = run({ issues: [issue(9), issue(8), issue(7)] }, { DRY_RUN: "true", MAX_ISSUES: "2" });
  assertRun(result, 0, []);
  assert.doesNotMatch(result.stdout, /before_issue set to/);
  assert.match(result.stdout, /same settings and dry_run set to false/);
});

for (const settings of [{ DAYS_BACK: "abc" }, { DAYS_BACK: "0" }, { MAX_ISSUES: "5x" }, { MAX_ISSUES: "-1" }, { BEFORE_ISSUE: "#8" }, { OPENED_BEFORE: "" }, { DAYS_BACK: "1000000000" }, { OPENED_BEFORE: "last week" }, { OPENED_BEFORE: "2025-02-31" }]) {
  test(`rejects ${JSON.stringify(settings)} and starts nothing`, () => {
    assertRun(run({}, settings), 1, []);
  });
}

test("works on the repository it runs in", () => {
  const { stdout } = run({}, { GITHUB_REPOSITORY_OWNER: "o", GITHUB_REPOSITORY_NAME: "r" });
  assert.match(stdout, /"path":"\/repos\/o\/r\/actions\/workflows\//);
});

test("goes by issue number, so that before_issue never repeats or skips one", () => {
  // Number 9000 was opened between 8 and 9.
  const issues = [issue(9), issue(9000, 9.915), issue(8), issue(7)];
  const first = run({ issues }, { MAX_ISSUES: "1" });
  assertRun(first, 0, [9000]);
  assert.match(first.stdout, /before_issue set to 10\b/);
  assertRun(run({ issues }, { MAX_ISSUES: "1", BEFORE_ISSUE: "10" }), 0, [9]);
});

test("each start says where to continue if the run is cut off", () => {
  assert.match(run({}).stdout, /cut off here, continue with before_issue 7$/m);
});

test("a dry run that can't read comments doesn't say to start for real", () => {
  const result = run({ failReads: "/7/comments" }, { DRY_RUN: "true" });
  assertRun(result, 1, []);
  assert.doesNotMatch(result.stdout, /dry_run set to false/);
});

test("starts the workflow on main", () => {
  assert.match(run({}).stdout, /"ref":"main"/);
});

// The action refuses runs started by a bot unless it is listed, and this script's
// token makes GitHub's own bot the one that starts them.
test("the workflow it starts accepts GitHub's bot, and no other", () => {
  const workflow = readFileSync(new URL("../.github/workflows/claude-dedupe-issues.yml", import.meta.url), "utf8");
  assert.deepEqual(workflow.match(/^ +allowed_bots:.*$/gm)?.map((line) => line.trim()), ['allowed_bots: "github-actions"']);
});
