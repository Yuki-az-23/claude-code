#!/usr/bin/env bun

import { lifecycle, STALE_EXEMPT_LABELS, STALE_UPVOTE_THRESHOLD } from "./issue-lifecycle.ts";
import { checkFresh, fetchWithRetry, NoLongerDueError, postComment, waitCount } from "./github-fetch.ts";

// --

const NEW_ISSUE = "https://github.com/anthropics/claude-code/issues/new/choose";
const DRY_RUN = process.argv.includes("--dry-run");

// Each issue marked stale gets a comment, and GitHub limits how fast those can be posted.
const MAX_STALE_PER_RUN = 100;

const MAX_CHECKED_PER_LABEL = 1000;

// The API doesn't serve issues on page numbers above this.
const LAST_ISSUE_PAGE = 99;

const CLOSE_MESSAGE = (reason: string) =>
  `Closing for now — ${reason}. Please [open a new issue](${NEW_ISSUE}) if this is still relevant.`;

// --

const API = "https://api.github.com";

function apiHeaders() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN required");
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "sweep",
  };
}

async function githubRequest<T>(
  endpoint: string,
  method = "GET",
  body?: unknown,
  isStillDue?: () => Promise<boolean>
): Promise<T> {
  const response = await fetchWithRetry(`${API}${endpoint}`, {
    method,
    headers: {
      ...apiHeaders(),
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  }, { isStillDue });
  return readAnswer(response);
}

async function readAnswer<T>(response: Response): Promise<T> {
  if (!response.ok) {
    // Not there, or deleted.
    if (response.status === 404 || response.status === 410) return {} as T;
    const text = await response.text();
    throw new Error(`GitHub API ${response.status}: ${text}`);
  }

  return response.json();
}

const comment = async (issuePath: string, body: string, isStillDue?: () => Promise<boolean>) =>
  readAnswer(await postComment(`${API}${issuePath}`, body, apiHeaders(), isStillDue));

// Reads a list to its end, or to lastPage. The lists of a deleted issue read as empty.
async function githubList(endpoint: string, lastPage = Infinity): Promise<any[]> {
  const items: any[] = [];
  for (let page = 1; page <= lastPage; page++) {
    const pageItems = await githubRequest<any>(`${endpoint}per_page=100&page=${page}`);
    if (!Array.isArray(pageItems)) break;
    items.push(...pageItems);
    if (pageItems.length < 100) break;
  }
  return items;
}

// --

const isStaleExempt = (issue: any) =>
  issue.labels?.some((l: any) => STALE_EXEMPT_LABELS.includes(l.name));

async function markStale(owner: string, repo: string) {
  const { days: staleDays, nudge } = lifecycle.find((l) => l.label === "stale")!;
  const warning = `${nudge} This issue will be closed automatically if there's no activity within ${staleDays} days.`;
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - staleDays);

  let labeled = 0;

  console.log(`\n=== marking stale (${staleDays}d inactive) ===`);

  // Pull requests and issues that are never marked gather at the front of this
  // list, by the thousands in a large repository, so it is read to the cutoff.
  for (let page = 1; page <= LAST_ISSUE_PAGE; page++) {
    const waitsBefore = waitCount();
    const issues = await githubRequest<any[]>(
      `/repos/${owner}/${repo}/issues?state=open&sort=updated&direction=asc&per_page=100&page=${page}`
    );
    if (issues.length === 0) break;

    for (const issue of issues) {
      if (issue.pull_request) continue;
      if (issue.locked) continue;
      if (issue.assignees?.length > 0) continue;

      const updatedAt = new Date(issue.updated_at);
      if (updatedAt > cutoff) return labeled;

      const alreadyStale = issue.labels?.some(
        (l: any) => l.name === "stale" || l.name === "autoclose"
      );
      if (alreadyStale) continue;

      const thumbsUp = issue.reactions?.["+1"] ?? 0;
      if (thumbsUp >= STALE_UPVOTE_THRESHOLD) continue;

      if (isStaleExempt(issue)) continue;

      const base = `/repos/${owner}/${repo}/issues/${issue.number}`;
      const isUnchanged = async () => (await githubRequest<any>(base)).updated_at === issue.updated_at;
      if (waitCount() !== waitsBefore && !(await isUnchanged())) continue;

      if (DRY_RUN) {
        const age = Math.floor((Date.now() - updatedAt.getTime()) / 86400000);
        console.log(`#${issue.number}: would label stale (${age}d inactive) — ${issue.title}`);
      } else {
        // Labels added with GITHUB_TOKEN don't trigger issue-lifecycle-comment.yml.
        const since = new Date(Date.now()).toISOString();
        const isUnanswered = async () => {
          const comments = await githubList(`${base}/comments?since=${since}&`);
          return !comments.some((c) => c.user?.type !== "Bot");
        };
        try {
          await comment(base, warning, isUnchanged);
          await githubRequest(`${base}/labels`, "POST", { labels: ["stale"] }, isUnanswered);
        } catch (error) {
          if (error instanceof NoLongerDueError) continue;
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
        console.log(`#${issue.number}: labeled stale — ${issue.title}`);
      }
      if (++labeled >= MAX_STALE_PER_RUN) return labeled;
    }
  }

  return labeled;
}

const isNeverClosed = (issue: any) =>
  issue.pull_request ||
  issue.locked ||
  issue.assignees?.length > 0 ||
  (issue.reactions?.["+1"] ?? 0) >= STALE_UPVOTE_THRESHOLD;

async function closeExpired(owner: string, repo: string) {
  let closed = 0;

  for (const { label, days, reason } of lifecycle) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    console.log(`\n=== ${label} (${days}d timeout) ===`);

    // Listed before any is closed: closing one moves the rest up a place, and
    // the next page would skip as many as were closed.
    const issues = await githubList(
      `/repos/${owner}/${repo}/issues?state=open&labels=${label}&sort=updated&direction=asc&`,
      LAST_ISSUE_PAGE
    );

    // Issues that stay open whatever their age gather at the front of the list,
    // so they don't count: neither these nor those a person commented on.
    let checked = 0;

    for (const issue of issues) {
      if (isNeverClosed(issue)) continue;
      if (checked >= MAX_CHECKED_PER_LABEL) {
        console.log(`Stopped after checking ${checked} issues; the next run goes on`);
        break;
      }
      checked++;

      const base = `/repos/${owner}/${repo}/issues/${issue.number}`;

      if (label === "stale" && isStaleExempt(issue)) {
        if (DRY_RUN) {
          console.log(`#${issue.number}: would remove stale (exempt label) — ${issue.title}`);
        } else {
          await githubRequest(`${base}/labels/stale`, "DELETE");
          console.log(`#${issue.number}: removed stale (exempt label)`);
        }
        continue;
      }

      const check = () => checkFresh(async () => {
        const events = await githubList(`${base}/events?`);

        const labeledAt = events
          .filter((e) => e.event === "labeled" && e.label?.name === label)
          .map((e) => new Date(e.created_at))
          .pop();

        // Reopening the issue starts the time again.
        const reopenedAt = events.filter((e) => e.event === "reopened").map((e) => new Date(e.created_at)).pop();
        if (!labeledAt || labeledAt > cutoff || (reopenedAt && reopenedAt > cutoff)) {
          return { keep: `${label} label or reopening is too recent` };
        }

        // Skip if a non-bot user commented after the label was applied.
        // The triage workflow should remove lifecycle labels on human
        // activity, but check here too as a safety net.
        const comments = await githubList(`${base}/comments?since=${labeledAt.toISOString()}&`);
        if (comments.some((c) => c.user && c.user.type !== "Bot")) {
          return { keep: `human activity after ${label} label`, hasAnswer: true };
        }

        // The list was read before earlier issues were closed, so look again.
        const current = await githubRequest<any>(base);
        const isStillDue =
          current.state === "open" &&
          !isNeverClosed(current) &&
          current.labels?.some((l: any) => l.name === label) &&
          !(label === "stale" && isStaleExempt(current));
        if (!isStillDue) return { keep: "changed since it was listed" };

        // An earlier run may have been stopped between its comment and the closing.
        const isExplained = comments.some(
          (c) => c.body?.trim() === CLOSE_MESSAGE(reason) && !(reopenedAt && reopenedAt > new Date(c.created_at))
        );
        return { labeledAt, isExplained };
      });

      const found = await check();
      if (found.keep) {
        if (found.hasAnswer) checked--;
        console.log(`#${issue.number}: skipping (${found.keep})`);
        continue;
      }

      if (DRY_RUN) {
        const age = Math.floor((Date.now() - found.labeledAt!.getTime()) / 86400000);
        console.log(`#${issue.number}: would close (${label}, ${age}d old) — ${issue.title}`);
      } else {
        // Closed last: if this stops halfway, the issue is still open and the next run goes on.
        const isStillDue = async () => !(await check()).keep;
        try {
          if (!found.isExplained) await comment(base, CLOSE_MESSAGE(reason), isStillDue);
          await githubRequest(base, "PATCH", { state: "closed", state_reason: "not_planned" }, isStillDue);
        } catch (error) {
          if (!(error instanceof NoLongerDueError)) throw error;
          console.log(`#${issue.number}: skipping (changed during a wait)`);
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
        console.log(`#${issue.number}: closed (${label})`);
      }
      closed++;
    }
  }

  return closed;
}

// --

const owner = process.env.GITHUB_REPOSITORY_OWNER;
const repo = process.env.GITHUB_REPOSITORY_NAME;
if (!owner || !repo)
  throw new Error("GITHUB_REPOSITORY_OWNER and GITHUB_REPOSITORY_NAME required");

if (DRY_RUN) console.log("DRY RUN — no changes will be made\n");

const labeled = await markStale(owner, repo);
const closed = await closeExpired(owner, repo);

console.log(`\nDone: ${labeled} ${DRY_RUN ? "would be labeled" : "labeled"} stale, ${closed} ${DRY_RUN ? "would be closed" : "closed"}`);
