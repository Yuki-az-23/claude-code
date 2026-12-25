#!/usr/bin/env bun

// Posts a comment when a lifecycle label is applied to an issue,
// giving the author a heads-up and a chance to respond before auto-close.

import { fetchWithRetry, NoLongerDueError, postComment } from "./github-fetch.ts";
import { lifecycle } from "./issue-lifecycle.ts";

const DRY_RUN = process.argv.includes("--dry-run");
const token = process.env.GITHUB_TOKEN;
const repo = process.env.GITHUB_REPOSITORY; // owner/repo
const label = process.env.LABEL;
const issueNumber = process.env.ISSUE_NUMBER;

if (!DRY_RUN && !token) throw new Error("GITHUB_TOKEN required");
if (!repo) throw new Error("GITHUB_REPOSITORY required");
if (!label) throw new Error("LABEL required");
if (!issueNumber) throw new Error("ISSUE_NUMBER required");

const entry = lifecycle.find((l) => l.label === label);
if (!entry) {
  console.log(`No lifecycle entry for label "${label}", skipping`);
  process.exit(0);
}

const body = `${entry.nudge} This issue will be closed automatically if there's no activity within ${entry.days} days.`;

// --

if (DRY_RUN) {
  console.log(`Would comment on #${issueNumber} for label "${label}":\n\n${body}`);
  process.exit(0);
}

const issueUrl = `https://api.github.com/repos/${repo}/issues/${issueNumber}`;
const headers = {
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github.v3+json",
  "User-Agent": "lifecycle-comment",
};

async function isStillLabeled() {
  const response = await fetchWithRetry(issueUrl, { headers });
  if (!response.ok) throw new Error(`GitHub API ${response.status}: ${await response.text()}`);
  const issue = await response.json();
  return issue.state === "open" && issue.labels.some((l: any) => l.name === label);
}

const response = await postComment(issueUrl, body, headers, isStillLabeled).catch((error) => {
  if (!(error instanceof NoLongerDueError)) throw error;
  console.log(`#${issueNumber} was closed or lost the label "${label}" during a wait, skipping`);
  process.exit(0);
});

if (!response.ok) {
  const text = await response.text();
  throw new Error(`GitHub API ${response.status}: ${text}`);
}

console.log(`Commented on #${issueNumber} for label "${label}"`);
