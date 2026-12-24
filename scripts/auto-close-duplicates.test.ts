// Runs the real script in a child process against a fake GitHub API.
// Run with: node --test scripts/auto-close-duplicates.test.ts (Node 24+)

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./auto-close-duplicates.ts", import.meta.url));
const FAKE_GITHUB = new URL("./fixtures/fake-github.mjs", import.meta.url).href;

const daysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString();

const AUTHOR = { id: 1, type: "User" };
const OTHER = { id: 2, type: "User" };
const BOT = { id: 99, type: "Bot" };

const issue = (extra = {}) => ({
  number: 1,
  title: "Crash on start",
  user: AUTHOR,
  created_at: daysAgo(40),
  labels: [{ name: "bug" }, { name: "has repro" }],
  ...extra,
});
const comment = (id: number, body: string, user: object, days: number) => ({
  id,
  body,
  user,
  created_at: daysAgo(days),
});
const NOTICE = comment(
  900,
  "Found 1 possible duplicate issue:\n\n1. https://github.com/o/r/issues/5",
  BOT,
  10
);
const chatter = Array.from({ length: 100 }, (_, i) => comment(i, "Same here", OTHER, 20));
const thumbsUps = Array.from({ length: 100 }, (_, i) => ({ user: { id: 1000 + i }, content: "+1" }));

interface World {
  issues?: object[];
  comments?: object[];
  reactions?: object[];
  reactionsByComment?: Record<number, object[]>;
  commentsByIssue?: Record<number, object[]>;
  copies?: { count: number; issue: object };
  lastPageNumber?: number;
  early?: object[];
  failReads?: boolean;
  failWrites?: boolean;
}

async function run(world: World, token = "fake") {
  const child = spawn(process.execPath, ["--import", FAKE_GITHUB, SCRIPT], {
    env: {
      ...process.env,
      GITHUB_TOKEN: token,
      GITHUB_REPOSITORY_OWNER: "o",
      GITHUB_REPOSITORY_NAME: "r",
      FAKE_GITHUB: JSON.stringify({ issues: [issue()], comments: [NOTICE], reactions: [], changed: [{ number: 5, state: "open" }], ...world }),
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  const writes = output
    .split("\n")
    .filter((line) => line.startsWith("WRITE "))
    .map((line) => JSON.parse(line.slice("WRITE ".length)));
  const isClosed = writes.some((w) => w.method === "PATCH" && w.body.state === "closed");
  const closed = writes.filter((w) => w.method === "PATCH").map((w) => Number(w.path.split("/").at(-1)));
  return { code, writes, isClosed, closed, output };
}

test("closes an undisputed duplicate and points at the original", async () => {
  const { code, writes, isClosed } = await run({});
  assert.equal(code, 0);
  assert.ok(isClosed);
  assert.ok(writes.some((w) => w.path.endsWith("/comments") && w.body.body.includes("duplicate of #5")));
});

test("adds the duplicate label without replacing the others", async () => {
  const { writes } = await run({});
  const patch = writes.find((w) => w.method === "PATCH");
  assert.equal("labels" in patch.body, false, "PATCH labels replaces every label");
  const added = writes.find((w) => w.method === "POST" && w.path === "/repos/o/r/issues/1/labels");
  assert.deepEqual(added?.body, { labels: ["duplicate"] });
});

// The notice is the last comment on its page, so only the next page shows the
// objection: 30 is GitHub's default page size and 100 is its largest.
for (const pageSize of [30, 100]) {
  test(`an objection right after comment ${pageSize} keeps the issue open`, async () => {
    const objection = comment(901, "Not a duplicate", AUTHOR, 5);
    const { isClosed } = await run({
      comments: [...chatter.slice(0, pageSize - 1), NOTICE, objection],
    });
    assert.equal(isClosed, false);
  });
}

test("a thumbs-down past the first page of reactions keeps the issue open", async () => {
  const { isClosed } = await run({ reactions: [...thumbsUps, { user: AUTHOR, content: "-1" }] });
  assert.equal(isClosed, false);
});

test("a thumbs-down from someone other than the author keeps the issue open", async () => {
  const { isClosed } = await run({ reactions: [{ user: OTHER, content: "-1" }] });
  assert.equal(isClosed, false);
});

const EARLIER_NOTICE = { ...NOTICE, id: 800, created_at: daysAgo(20) };

test("an objection to an earlier notice keeps the issue open", async () => {
  const objection = comment(801, "Not a duplicate", AUTHOR, 15);
  const { isClosed } = await run({ comments: [EARLIER_NOTICE, objection, NOTICE] });
  assert.equal(isClosed, false);
});

test("a thumbs-down on an earlier notice keeps the issue open", async () => {
  const { isClosed } = await run({
    comments: [EARLIER_NOTICE, NOTICE],
    reactionsByComment: { 800: [{ user: AUTHOR, content: "-1" }] },
  });
  assert.equal(isClosed, false);
});

test("two undisputed notices still close the issue", async () => {
  const { isClosed } = await run({ comments: [EARLIER_NOTICE, NOTICE] });
  assert.ok(isClosed);
});

test("a notice quoted by a deleted account does not stop the run", async () => {
  const quoted = { ...NOTICE, id: 700, user: null, created_at: daysAgo(30) };
  const { code, isClosed } = await run({ comments: [quoted, NOTICE] });
  assert.equal(code, 0);
  assert.ok(isClosed);
});

test("other reactions do not keep the issue open", async () => {
  const { isClosed } = await run({ reactions: thumbsUps });
  assert.ok(isClosed);
});

test("pull requests are left alone", async () => {
  const { isClosed } = await run({ issues: [issue({ pull_request: {} })] });
  assert.equal(isClosed, false);
});

test("exits non-zero when GitHub cannot be read", async () => {
  assert.equal((await run({ failReads: true })).code, 1);
});

test("exits non-zero when an issue could not be closed", async () => {
  assert.equal((await run({ failWrites: true })).code, 1);
});

test("exits non-zero without a token", async () => {
  assert.equal((await run({}, "")).code, 1);
});

const notice = (target: number) => comment(900, `Found 1 possible duplicate issue:\n\n1. https://github.com/o/r/issues/${target}`, BOT, 10);
const closedAs = (target: number) => comment(950, `This issue has been automatically closed as a duplicate of #${target}.`, BOT, 5);
const open = (number: number) => issue({ number, state: "open", created_at: daysAgo(100 - number) });
const closedDuplicate = (number: number) => ({ ...open(number), state: "closed", state_reason: "duplicate" });

test("of two issues that name each other, one stays open", async () => {
  const { code, closed } = await run({ issues: [open(7), open(8)], commentsByIssue: { 7: [notice(8)], 8: [notice(7)] } });
  assert.deepEqual({ code, closed }, { code: 0, closed: [8] });
});

test("of three issues that name each other in a circle, one stays open", async () => {
  const commentsByIssue = { 7: [notice(8)], 8: [notice(9)], 9: [notice(7)] };
  const { closed } = await run({ issues: [open(7), open(8), open(9)], commentsByIssue });
  assert.deepEqual(closed, [9, 8]);
});

test("closes a duplicate of a duplicate when the original is another issue", async () => {
  const issues = [open(5), closedDuplicate(6), open(7)];
  const { closed } = await run({ issues, commentsByIssue: { 5: [], 6: [closedAs(5)], 7: [notice(6)] } });
  assert.deepEqual(closed, [7]);
});

for (const [why, issues] of Object.entries({
  "was closed as a duplicate by hand": [open(7), closedDuplicate(6)],
  "is gone": [open(7)],
})) {
  test(`stays open when the issue it names ${why}`, async () => {
    const { code, closed } = await run({ issues, commentsByIssue: { 6: [], 7: [notice(6)] } });
    assert.deepEqual({ code, closed }, { code: 0, closed: [] });
  });
}

test("stays open when the notice names the issue itself", async () => {
  assert.deepEqual((await run({ issues: [open(7)], comments: [notice(7)] })).closed, []);
});

test("reaches old issues behind thousands of newer ones", async () => {
  const copies = { count: 2100, issue: { ...open(1), created_at: daysAgo(4), comments: 0 } };
  assert.deepEqual((await run({ copies, lastPageNumber: 5 })).closed, [1]);
});

test("closes at most 100 issues in one run", async () => {
  const { closed } = await run({ copies: { count: 105, issue: open(1) }, issues: [] });
  assert.equal(closed.length, 100);
});

const FIRST_LIST = "GET /repos/o/r/issues";

test("waits as long as GitHub asks and tries again", async () => {
  const early = [{ request: FIRST_LIST, times: 1, status: 403, headers: { "retry-after": "30" } }];
  const { code, closed, output } = await run({ early });
  assert.deepEqual({ code, closed }, { code: 0, closed: [1] });
  assert.match(output, /WAIT 30000$/m);
});

test("waits until the hourly limit is reset", async () => {
  const reset = String(Math.floor(Date.now() / 1000) + 600);
  const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset };
  const { closed, output } = await run({ early: [{ request: FIRST_LIST, times: 1, status: 403, headers }] });
  assert.deepEqual(closed, [1]);
  const waited = Number(output.match(/WAIT (\d+)/)?.[1]);
  assert.ok(waited > 550_000 && waited < 610_000, `waited ${waited}`);
});

test("waits a minute when a limit gives no time", async () => {
  const early = [{ request: FIRST_LIST, times: 1, status: 403, message: "You have exceeded a secondary rate limit" }];
  assert.match((await run({ early })).output, /WAIT 60000$/m);
});

test("tries a read again after a server error, but gives up in the end", async () => {
  assert.deepEqual((await run({ early: [{ request: FIRST_LIST, times: 2, status: 503 }] })).closed, [1]);
  assert.equal((await run({ early: [{ request: FIRST_LIST, times: 50, status: 503 }] })).code, 1);
});

test("does not post a comment again after a server error, which may have posted it", async () => {
  const early = [{ request: "POST /repos/o/r/issues/1/comments", times: 1, status: 502 }];
  const { code, writes } = await run({ early });
  assert.equal(code, 1);
  assert.equal(writes.filter((w) => w.path.endsWith("/comments")).length, 0);
});

test("does not wait when permission is refused", async () => {
  const { code, output } = await run({ early: [{ request: FIRST_LIST, times: 1, status: 403, message: "Resource not accessible" }] });
  assert.equal(code, 1);
  assert.doesNotMatch(output, /WAIT/);
});
