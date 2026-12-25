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
  state: "open",
  updated_at: daysAgo(1),
  labels: [{ name: "needs-info" }],
});
const LABELED = { event: "labeled", label: { name: "needs-info" }, created_at: daysAgo(20) };
const mentions = Array.from({ length: 100 }, () => ({ event: "mentioned", created_at: daysAgo(30) }));

function run(world: { issues?: object[]; events?: object[]; comments?: object[]; gone?: string[]; changed?: object[]; copies?: object; commentsByIssue?: object; early?: object[]; afterWait?: object; eventsByIssue?: object }) {
  const { status, stdout } = spawnSync(process.execPath, ["--import", FAKE_GITHUB, SCRIPT], {
    encoding: "utf8",
    maxBuffer: 1e8,
    env: {
      ...process.env,
      GITHUB_TOKEN: "fake",
      GITHUB_REPOSITORY_OWNER: "o",
      GITHUB_REPOSITORY_NAME: "r",
      FAKE_GITHUB: JSON.stringify({ issues: [issue(1)], events: [LABELED], comments: [], ...world }),
    },
  });
  const numbers = (pattern: RegExp) => [...stdout.matchAll(pattern)].map((match) => Number(match[1]));
  runs.push({ writes: stdout.split("\n").filter((l) => l.startsWith("WRITE ")).map((l) => JSON.parse(l.slice(6))), stale: numbers(/^#(\d+): labeled stale/gm) });
  return { status, closed: numbers(/^#(\d+): closed/gm) };
}

// What each run wrote and marked stale.
const runs: { writes: any[]; stale: number[] }[] = [];
const last = () => runs.at(-1)!;

test("closes an issue whose label has expired", () => {
  assert.deepEqual(run({}), { status: 0, closed: [1] });
});

test("keeps an issue a person commented on", () => {
  const comments = [{ user: { type: "User" }, created_at: daysAgo(5) }];
  assert.deepEqual(run({ comments }), { status: 0, closed: [] });
});

test("keeps an issue that is assigned to someone", () => {
  const assigned = { ...issue(1), assignees: [{ login: "someone" }] };
  assert.deepEqual(run({ issues: [assigned, issue(2)] }), { status: 0, closed: [2] });
});

for (const gone of [["/1/events", "/1/comments", "/issues/1"], ["/1/comments", "/issues/1"], ["/issues/1"]]) {
  test(`an issue deleted before ${gone[0]} is read does not stop the sweep`, () => {
    assert.deepEqual(run({ issues: [issue(1), issue(2)], gone }), { status: 0, closed: [2] });
  });
}

for (const [change, fields] of Object.entries({
  "lost its label": { labels: [] },
  "was closed": { state: "closed" },
  "was locked": { locked: true },
  "was assigned": { assignees: [{ login: "someone" }] },
  "gained upvotes": { reactions: { "+1": 1000 } },
})) {
  test(`keeps an issue that ${change} after it was listed`, () => {
    assert.deepEqual(run({ changed: [{ ...issue(1), ...fields }] }), { status: 0, closed: [] });
  });
}

test("finds a person's comment past the first page of comments", () => {
  const bots = Array.from({ length: 100 }, () => ({ user: { type: "Bot" }, created_at: daysAgo(6) }));
  const comments = [...bots, { user: { type: "User" }, created_at: daysAgo(5) }];
  assert.deepEqual(run({ comments }).closed, []);
});

test("finds the label past the first page of events", () => {
  assert.deepEqual(run({ events: [...mentions, LABELED] }).closed, [1]);
});

test("closing issues does not make the sweep skip others", () => {
  const issues = Array.from({ length: 150 }, (_, i) => issue(i + 1));
  assert.equal(run({ issues }).closed.length, 150);
});

const COMMENTED = [{ user: { type: "User" }, created_at: daysAgo(5) }];

test("assigned issues don't use up the limit on how many are looked at", () => {
  const copies = { count: 1000, issue: { ...issue(0), assignees: [{}] } };
  assert.deepEqual(run({ copies }), { status: 0, closed: [1] });
});

test("issues a person commented on don't use up the limit either", () => {
  const world = { copies: { count: 1000, issue: issue(0) }, comments: COMMENTED, commentsByIssue: { 1: [] } };
  assert.deepEqual(run(world), { status: 0, closed: [1] });
});

test("looks at no more than 1,000 other issues with a label", () => {
  assert.equal(run({ copies: { count: 1005, issue: issue(0) } }).closed.length, 1000);
});

test("stops at the last page GitHub serves instead of failing", () => {
  const copies = { count: 9950, issue: { ...issue(0), assignees: [{}] } };
  assert.deepEqual(run({ copies }), { status: 0, closed: [] });
});

test("a server error or a rate limit does not stop the sweep", () => {
  const early = [
    { request: "GET /repos/o/r/issues/1/events", times: 1, status: 503 },
    { request: "POST /repos/o/r/issues/1/comments", times: 1, status: 429, headers: { "retry-after": "5" } },
  ];
  assert.deepEqual(run({ early }), { status: 0, closed: [1] });
});

test("keeps an issue whose label is too new", () => {
  assert.deepEqual(run({ events: [{ ...LABELED, created_at: daysAgo(5) }] }).closed, []);
});

test("a person's comment from before the label does not keep the issue open", () => {
  assert.deepEqual(run({ comments: [{ user: { type: "User" }, created_at: daysAgo(25) }] }).closed, [1]);
});

test("a labelled pull request is not closed", () => {
  assert.deepEqual(run({ issues: [{ ...issue(1), pull_request: {} }] }).closed, []);
});

test("an expired stale issue with an exempt label loses the stale label instead", () => {
  const exempt = { ...issue(1), labels: [{ name: "stale" }, { name: "data-loss" }] };
  const events = [{ ...LABELED, label: { name: "stale" } }];
  assert.deepEqual(run({ issues: [exempt], events }).closed, []);
  assert.deepEqual(last().writes.map((w) => `${w.method} ${w.path}`), ["DELETE /repos/o/r/issues/1/labels/stale"]);
});

const RESET = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3000) };
const limit = (request: string) => ({ request, times: 1, status: 403, headers: RESET });

for (const request of ["GET /repos/o/r/issues/1", "GET /repos/o/r/issues/1/comments", "PATCH /repos/o/r/issues/1"]) {
  for (const [what, afterWait] of Object.entries({
    "a person's answer": { comments: [{ user: { type: "User" }, created_at: daysAgo(0) }] },
    "losing the label": { changed: [{ ...issue(1), labels: [] }] },
  })) {
    test(`${what} during a wait at ${request} keeps the issue open`, () => {
      assert.deepEqual(run({ early: [limit(request)], afterWait }), { status: 0, closed: [] });
      assert.deepEqual(last().writes, []);
    });
  }
}

test("closes after a wait when nothing changed", () => {
  assert.deepEqual(run({ early: [limit("PATCH /repos/o/r/issues/1")] }), { status: 0, closed: [1] });
});

test("explains a closing once, also when the comment's answer is lost", () => {
  for (const isDone of [true, false]) {
    const early = [{ request: "POST /repos/o/r/issues/1/comments", times: 1, status: 502, isDone }];
    assert.deepEqual(run({ early, commentsByIssue: { 1: [] } }), { status: 0, closed: [1] });
    assert.equal(last().writes.filter((w) => w.path.endsWith("/comments")).length, 1);
  }
});

const inactive = (number: number, extra = {}) => ({ ...issue(number), labels: [], updated_at: daysAgo(20), ...extra });

test("marks an inactive issue as stale, with a comment", () => {
  run({ issues: [inactive(1), inactive(2, { updated_at: daysAgo(10) })] });
  assert.deepEqual(last().writes.map((w) => `${w.method} ${w.path}`), ["POST /repos/o/r/issues/1/comments", "POST /repos/o/r/issues/1/labels"]);
  assert.deepEqual(last().writes[1].body, { labels: ["stale"] });
});

const NEVER_STALE = {
  "pull requests": { pull_request: {} },
  "locked issues": { locked: true },
  "assigned issues": { assignees: [{}] },
  "stale issues": { labels: [{ name: "stale" }] },
  "upvoted issues": { reactions: { "+1": 10 } },
  "exempt issues": { labels: [{ name: "has repro" }] },
};
for (const [what, extra] of Object.entries(NEVER_STALE)) {
  test(`${what} are not marked stale, and thousands of them don't hide others`, () => {
    const copies = { count: 2500, issue: { ...inactive(0, extra), updated_at: daysAgo(60) } };
    assert.equal(run({ copies, issues: [inactive(1)], events: [] }).status, 0);
    assert.deepEqual(last().stale, [1]);
  });
}

test("marks at most 100 issues as stale in one run", () => {
  run({ copies: { count: 130, issue: inactive(0) }, issues: [] });
  assert.equal(last().stale.length, 100);
});

test("marking stale stops at the last page GitHub serves", () => {
  const copies = { count: 9950, issue: { ...inactive(0), pull_request: {} } };
  assert.equal(run({ copies, issues: [] }).status, 0);
});

test("an issue that became active during a wait is not marked stale", () => {
  const issues = [inactive(1), inactive(2, { updated_at: daysAgo(19) }), inactive(3, { updated_at: daysAgo(18) })];
  const afterWait = { changed: [1, 2].map((n) => inactive(n, { updated_at: daysAgo(0) })) };
  assert.equal(run({ issues, early: [limit("POST /repos/o/r/issues/1/comments")], afterWait }).status, 0);
  assert.deepEqual(last().stale, [3]);
});

test("a stale issue that got an exempt label after it was listed stays open", () => {
  const stale = { ...issue(1), labels: [{ name: "stale" }] };
  const changed = [{ ...stale, labels: [{ name: "stale" }, { name: "data-loss" }] }];
  assert.deepEqual(run({ issues: [stale], changed, events: [{ ...LABELED, label: { name: "stale" } }] }).closed, []);
});
