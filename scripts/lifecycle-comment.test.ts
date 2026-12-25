// Runs the real script in a child process against a fake GitHub API.
// Run with: node --test scripts/lifecycle-comment.test.ts (Node 24+)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./lifecycle-comment.ts", import.meta.url));
const FAKE_GITHUB = new URL("./fixtures/fake-github.mjs", import.meta.url).href;

const labelled = { number: 1, state: "open", labels: [{ name: "needs-info" }] };

function run(early: object[], comments: object[] = [], issue: object = labelled) {
  const { status, stdout } = spawnSync(process.execPath, ["--import", FAKE_GITHUB, SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_TOKEN: "fake",
      GITHUB_REPOSITORY: "o/r",
      LABEL: "needs-info",
      ISSUE_NUMBER: "1",
      FAKE_GITHUB: JSON.stringify({ issues: [issue], commentsByIssue: { 1: comments }, early }),
    },
  });
  const posted = stdout.split("\n").filter((line) => line.startsWith("WRITE ")).map((line) => JSON.parse(line.slice(6)));
  return { status, comments: posted };
}

const REQUEST = "POST /repos/o/r/issues/1/comments";

test("warns the author", () => {
  const { status, comments } = run([]);
  assert.equal(status, 0);
  assert.match(comments[0].body.body, /We need more information.*within 7 days/s);
});

for (const [what, answer] of Object.entries({
  "a rate limit": { status: 429, headers: { "retry-after": "60" } },
  "a server error": { status: 502 },
  "a server error after posting": { status: 502, isDone: true },
  "a dropped connection": { status: 0 },
})) {
  test(`still warns exactly once after ${what}`, () => {
    const { status, comments } = run([{ request: REQUEST, times: 1, ...answer }]);
    assert.deepEqual([status, comments.length], [0, 1]);
  });
}

test("fails when GitHub refuses", () => {
  assert.equal(run([{ request: REQUEST, times: 1, status: 403 }]).status, 1);
});

test("the same warning from last month does not count as posted", () => {
  const { body } = run([]).comments[0].body;
  const old = { body, created_at: new Date(Date.now() - 30 * 86400000).toISOString() };
  assert.equal(run([{ request: REQUEST, times: 1, status: 502 }], [old]).comments.length, 1);
});

test("fails rather than warn twice when it can't tell whether the warning was posted", () => {
  const early = [{ request: REQUEST, times: 1, status: 502, isDone: true }, { request: REQUEST.replace("POST", "GET"), times: 5, status: 500 }];
  const { status, comments } = run(early);
  assert.deepEqual([status, comments.length], [1, 1]);
});

for (const change of [{ state: "closed" }, { labels: [] }]) {
  test(`does not warn after a wait during which the issue became ${JSON.stringify(change)}`, () => {
    const { status, comments } = run([{ request: REQUEST, times: 1, status: 429 }], [], { ...labelled, ...change });
    assert.deepEqual([status, comments.length], [0, 0]);
  });
}
