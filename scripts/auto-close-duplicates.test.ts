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
  state: "open",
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
  gone?: string[];
  changed?: object[];
  events?: object[];
  afterWait?: object;
  failReads?: boolean;
  failWrites?: boolean;
}

async function run(world: World, token = "fake", env = {}) {
  const child = spawn(process.execPath, ["--import", FAKE_GITHUB, SCRIPT], {
    env: {
      ...process.env,
      GITHUB_TOKEN: token,
      GITHUB_REPOSITORY_OWNER: "o",
      GITHUB_REPOSITORY_NAME: "r",
      ...env,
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
const open = (number: number) => issue({ number, created_at: daysAgo(100 - number) });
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

for (const isDone of [true, false]) {
  for (const status of [502, 0]) {
    test(`posts the comment once when error ${status} ${isDone ? "hides that it was posted" : "stops it"}`, async () => {
      const early = [{ request: "POST /repos/o/r/issues/1/comments", times: 1, status, isDone }];
      const { code, writes } = await run({ early, commentsByIssue: { 1: [NOTICE] } });
      assert.equal(code, 0);
      assert.equal(writes.filter((w) => w.path.endsWith("/comments")).length, 1);
    });
  }
}

test("does not wait when permission is refused", async () => {
  const { code, output } = await run({ early: [{ request: FIRST_LIST, times: 1, status: 403, message: "Resource not accessible" }] });
  assert.equal(code, 1);
  assert.doesNotMatch(output, /WAIT/);
});

test("a notice less than three days old does not close the issue yet", async () => {
  assert.equal((await run({ comments: [{ ...NOTICE, created_at: daysAgo(2) }] })).isClosed, false);
});

const closedBy = (number: number, by: object, state_reason: string) => ({ ...open(number), state: "closed", state_reason, closed_by: by });
const said = (body: string, user: object) => comment(960, body, user, 5);

test("stays open when the original was closed for being inactive", async () => {
  const issues = [open(7), closedBy(5, BOT, "not_planned")];
  assert.deepEqual((await run({ issues, changed: [], commentsByIssue: { 7: [notice(5)] } })).closed, []);
});

for (const reason of ["completed", "not_planned"]) {
  test(`closes a duplicate of an issue that a person closed as ${reason}`, async () => {
    const issues = [open(7), closedBy(5, OTHER, reason)];
    assert.deepEqual((await run({ issues, changed: [], commentsByIssue: { 7: [notice(5)] } })).closed, [7]);
  });
}

const MEMBER = { ...said("", { id: 3, type: "User" }), author_association: "MEMBER" };

for (const [what, comments, expected] of [
  ["the person who closed it named an open original", [said("Duplicate of #5 (window size). Closing.", OTHER)], [7]],
  ["they gave the original's address", [said("Duplicate of https://github.com/o/r/issues/5", OTHER)], [7]],
  ["a member named the original", [{ ...MEMBER, body: "duplicate of #5" }], [7]],
  ["they named this issue", [said("Duplicate of #7", OTHER)], []],
  ["someone else named an issue", [said("Duplicate of #5", AUTHOR)], []],
  ["someone else wrote what the bot writes", [said("closed as a duplicate of #5", AUTHOR)], []],
  ["they said what it is not", [said("Not a duplicate of #5", OTHER)], []],
  ["they named an issue of another repository", [said("Duplicate of https://github.com/x/y/issues/5", OTHER)], []],
  ["they did not say which, though a notice had named one", [notice(5)], []],
] as const) {
  test(`an issue closed as a duplicate by hand, where ${what}`, async () => {
    const issues = [open(5), closedBy(6, OTHER, "duplicate"), open(7)];
    const { closed } = await run({ issues, commentsByIssue: { 5: [], 6: [...comments], 7: [notice(6)] } });
    assert.deepEqual(closed, expected);
  });
}

test("follows the last of two closing comments", async () => {
  const issues = [open(5), closedBy(6, BOT, "duplicate"), open(7)];
  const { closed } = await run({ issues, commentsByIssue: { 5: [], 6: [closedAs(7), closedAs(5)], 7: [notice(6)] } });
  assert.deepEqual(closed, [7]);
});

test("follows the notice of an issue the bot closed without a comment", async () => {
  const issues = [open(5), closedBy(6, BOT, "duplicate"), open(7)];
  const { closed } = await run({ issues, commentsByIssue: { 5: [], 6: [notice(5)], 7: [notice(6)] } });
  assert.deepEqual(closed, [7]);
});

test("an issue closed since it was listed is left as it is", async () => {
  const { code, writes } = await run({ changed: [{ ...issue(), state: "closed", state_reason: "completed" }, { number: 5, state: "open" }] });
  assert.deepEqual({ code, writes }, { code: 0, writes: [] });
});

for (const [when, days, expected] of [["after", 5, false], ["before", 20, true]] as const) {
  test(`an issue reopened ${when} the notice ${expected ? "can be" : "is not"} closed`, async () => {
    const events = [{ event: "reopened", created_at: daysAgo(days) }];
    assert.equal((await run({ events })).isClosed, expected);
  });
}

const limit = (request: string, seconds = 3000) => ({
  request, times: 1, status: 403,
  headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + seconds) },
});

for (const request of ["GET /repos/o/r/issues/5", "GET /repos/o/r/issues/1/events", "POST /repos/o/r/issues/1/comments", "POST /repos/o/r/issues/1/labels", "PATCH /repos/o/r/issues/1"]) {
  for (const [what, afterWait] of Object.entries({
    "an objection": { comments: [NOTICE, comment(901, "Not a duplicate", AUTHOR, 0)] },
    "a thumbs-down": { reactions: [{ user: AUTHOR, content: "-1" }] },
    "the issue being closed": { changed: [{ ...issue(), state: "closed" }, { number: 5, state: "open" }] },
  })) {
    test(`${what} during a wait at ${request} counts`, async () => {
      const { code, closed } = await run({ early: [limit(request)], afterWait });
      assert.deepEqual({ code, closed }, { code: 0, closed: [] });
    });
  }
}

test("closes after a wait when nothing changed", async () => {
  assert.deepEqual((await run({ early: [limit("PATCH /repos/o/r/issues/1")] })).closed, [1]);
});

test("a deleted issue does not stop the run", async () => {
  const { code, closed } = await run({ issues: [open(8), open(7)], gone: ["/8/comments"], commentsByIssue: { 7: [notice(5)] } });
  assert.deepEqual({ code, closed }, { code: 0, closed: [7] });
});

test("a dropped connection is tried again", async () => {
  const early = [{ request: "/issues/1/comments", times: 1, status: 0 }];
  const { code, closed } = await run({ early });
  assert.deepEqual({ code, closed }, { code: 0, closed: [1] });
});

test("an issue that cannot be read does not keep others open, but the run fails", async () => {
  const early = [{ request: "/8/comments", times: 50, status: 500 }];
  const { code, closed } = await run({ issues: [open(8), open(7)], early, commentsByIssue: { 7: [notice(5)] } });
  assert.deepEqual({ code, closed }, { code: 1, closed: [7] });
});

test("gives up when issue after issue fails", async () => {
  const early = [{ request: "/comments", times: 1000, status: 500 }];
  const { code, output } = await run({ copies: { count: 50, issue: open(1) }, early });
  assert.equal(code, 1);
  assert.equal(output.match(/Processing issue/g)?.length, 5);
});

test("stops before the job is cancelled when the next reset is too late", async () => {
  const early = [limit("/8/comments", 3000), limit("/7/comments", 6500)];
  const { code, closed, output } = await run({ issues: [open(8), open(7)], early, commentsByIssue: { 8: [notice(5)], 7: [notice(5)] } }, "fake", { MAX_MINUTES: "80" });
  assert.deepEqual({ code, closed }, { code: 0, closed: [8] });
  assert.match(output, /Out of time after 1 of 2 issues/);
});

test("in a large repository each day starts with other issues", async () => {
  const day = () => Math.floor(Date.now() / 86400000) % 3;
  const before = day();
  const { output } = await run({ copies: { count: 2500, issue: open(1) }, issues: [], comments: [] });
  const order = [...output.matchAll(/Processing issue #(\d+)/g)].map((m) => Number(m[1]));
  assert.equal(order.length, 2500);
  const today = order[0] % 3;
  assert.ok([before, day()].includes(today));
  assert.ok(order.slice(0, 833).every((n) => n % 3 === today), "today's third comes first");
  assert.ok(order.slice(840, 1660).every((n) => n % 3 === (today + 1) % 3), "then tomorrow's");
});

test("failures that are not in a row don't stop the run", async () => {
  const issues = Array.from({ length: 14 }, (_, i) => open(50 - i));
  const early = issues.filter((_, i) => i % 2).map(({ number }) => ({ request: `/${number}/comments`, times: 50, status: 500 }));
  const { code, output } = await run({ issues, comments: [], early });
  assert.equal(code, 1);
  assert.equal(output.match(/Processing issue/g)?.length, 14);
});

test("stops when its time is up, also without a rate limit", async () => {
  // The pause of a second after each closing uses up the minute.
  const { code, closed, output } = await run({ copies: { count: 90, issue: open(1) }, issues: [] }, "fake", { MAX_MINUTES: "1" });
  assert.equal(code, 0);
  assert.ok(closed.length > 50 && closed.length <= 60, `closed ${closed.length}`);
  assert.match(output, /Out of time after/);
});

test("does not wait for longer than a rate limit can take", async () => {
  const { code, output } = await run({ early: [{ request: FIRST_LIST, times: 1, status: 403, headers: { "retry-after": "100000" } }] });
  assert.equal(code, 1);
  assert.doesNotMatch(output, /WAIT/);
});

test("notices a reopening past the first page of events", async () => {
  const mentions = Array.from({ length: 100 }, () => ({ event: "mentioned", created_at: daysAgo(6) }));
  assert.equal((await run({ events: [...mentions, { event: "reopened", created_at: daysAgo(5) }] })).isClosed, false);
});

for (const step of ["POST /repos/o/r/issues/1/comments", "POST /repos/o/r/issues/1/labels", "PATCH /repos/o/r/issues/1"]) {
  test(`an issue is not closed without an explanation when ${step} keeps failing`, async () => {
    for (const status of [500, 403]) {
      const { code, closed } = await run({ early: [{ request: step, times: 50, status }], commentsByIssue: { 1: [NOTICE] } });
      assert.deepEqual({ code, closed }, { code: 1, closed: [] });
    }
  });
}

test("finishes a closing that was interrupted after its comment, without a second comment", async () => {
  const { writes, closed } = await run({ comments: [NOTICE, closedAs(5)] });
  assert.deepEqual(closed, [1]);
  assert.equal(writes.filter((w) => w.path.endsWith("/comments")).length, 0);
});

test("does not close again an issue that was closed with a comment and reopened", async () => {
  const events = [{ event: "closed", created_at: daysAgo(5) }, { event: "reopened", created_at: daysAgo(4) }];
  assert.deepEqual((await run({ comments: [NOTICE, closedAs(5)], events })).writes, []);
});

test("a closing whose answer is lost is still explained and labelled", async () => {
  const early = [{ request: "PATCH /repos/o/r/issues/1", times: 1, status: 502, isDone: true }, limit("PATCH /repos/o/r/issues/1", 600)];
  const { code, writes } = await run({ early, changed: [{ number: 5, state: "open" }] });
  assert.equal(code, 0);
  assert.deepEqual(writes.map((w) => w.path.split("/").at(-1)), ["comments", "labels", "1"]);
});

test("a passing error while labelling does not stop the closing", async () => {
  const { code, closed } = await run({ early: [{ request: "POST /repos/o/r/issues/1/labels", times: 1, status: 502 }] });
  assert.deepEqual({ code, closed }, { code: 0, closed: [1] });
});

test("a thumbs-down on the comment of an interrupted closing keeps the issue open", async () => {
  const world = { comments: [NOTICE, closedAs(5)], reactionsByComment: { 950: [{ user: AUTHOR, content: "-1" }] } };
  assert.deepEqual((await run(world)).writes, []);
});

test("an interrupted closing that named another original is explained again", async () => {
  const comments = [{ ...notice(6), created_at: daysAgo(20) }, { ...closedAs(6), created_at: daysAgo(15) }, notice(5)];
  const { writes, closed } = await run({ comments });
  assert.deepEqual(closed, [1]);
  assert.match(writes[0].body.body, /duplicate of #5\./);
});
