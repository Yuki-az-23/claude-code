#!/usr/bin/env bun

declare global {
  var process: {
    env: Record<string, string | undefined>;
    exitCode?: number;
  };
}

interface GitHubIssue {
  number: number;
  title: string;
  state: string;
  state_reason?: string;
  user: { id: number };
  created_at: string;
  closed_at?: string;
  pull_request?: object;
}

interface GitHubComment {
  id: number;
  body: string;
  created_at: string;
  user: { type: string; id: number } | null;
}

const API = "https://api.github.com";

class GitHubError extends Error {
  status: number;
  constructor(response: Response) {
    super(`GitHub API request failed: ${response.status} ${response.statusText}`);
    this.status = response.status;
  }
}

async function githubFetch(endpoint: string, token: string, method: string = 'GET', body?: any): Promise<Response> {
  const response = await fetch(`${API}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "backfill-duplicate-comments-script",
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });

  if (!response.ok) throw new GitHubError(response);
  return response;
}

async function githubRequest<T>(endpoint: string, token: string, method: string = 'GET', body?: any): Promise<T> {
  const response = await githubFetch(endpoint, token, method, body);

  // Starting a workflow answers 204 with no body to parse
  if (response.status === 204) return undefined as T;

  return response.json();
}

// Reads every page of a list endpoint; GitHub returns only 30 items by default.
async function githubList<T>(endpoint: string, token: string): Promise<T[]> {
  const perPage = 100;
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const pageItems: T[] = await githubRequest(
      `${endpoint}?per_page=${perPage}&page=${page}`,
      token
    );
    items.push(...pageItems);
    if (pageItems.length < perPage) return items;
  }
}

// Open issues created from start up to end. Read oldest first, so
// that an old period in a large repository is near the start of the list.
async function openIssuesBetween(owner: string, repo: string, start: Date, end: Date, token: string): Promise<GitHubIssue[]> {
  const issues: GitHubIssue[] = [];
  let endpoint: string | undefined =
    `/repos/${owner}/${repo}/issues?state=open&per_page=100&sort=created&direction=asc`;
  while (endpoint) {
    const response = await githubFetch(endpoint, token);
    const pageIssues: GitHubIssue[] = await response.json();
    for (const issue of pageIssues) {
      const createdAt = new Date(issue.created_at);
      if (createdAt >= end) return issues;
      if (createdAt >= start && !issue.pull_request) issues.push(issue);
    }
    // GitHub refuses page numbers above 99, but its own link to the next page goes on.
    const next: string | undefined = response.headers.get("link")?.match(/<([^>]+)>; rel="next"/)?.[1];
    endpoint = next?.startsWith(`${API}/`) ? next.slice(API.length) : undefined;
  }
  return issues;
}

// Throws on anything but a whole number above 0, so that a typo can't widen the run.
function positiveIntegerSetting(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`${name} must be a whole number above 0, got "${value}"`);
  }
  return Number(value);
}

// Throws on anything but a real date, with or without a UTC time.
function dateSetting(name: string): Date {
  const value = process.env[name] ?? "";
  const date = new Date(value);
  const isDate =
    /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}Z)?$/.test(value) &&
    !isNaN(date.getTime()) &&
    // Some engines read February 31 as March 3.
    date.toISOString().startsWith(value.slice(0, 10));
  if (!isDate) {
    throw new Error(`${name} must be a date like 2025-07-29 or 2025-07-29T18:05:36Z, got "${value}"`);
  }
  return date;
}

async function triggerDedupeWorkflow(
  owner: string,
  repo: string,
  issueNumber: number,
  token: string,
  dryRun: boolean = true
): Promise<void> {
  if (dryRun) {
    console.log(`[DRY RUN] Would trigger dedupe workflow for issue #${issueNumber}`);
    return;
  }

  await githubRequest(
    `/repos/${owner}/${repo}/actions/workflows/claude-dedupe-issues.yml/dispatches`,
    token,
    'POST',
    {
      ref: 'main',
      inputs: {
        issue_number: issueNumber.toString()
      }
    }
  );
}

async function backfillDuplicateComments(): Promise<void> {
  console.log("[DEBUG] Starting backfill duplicate comments script");

  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error(`GITHUB_TOKEN environment variable is required

Usage:
  GITHUB_TOKEN=your_token bun run scripts/backfill-duplicate-comments.ts

Environment Variables:
  GITHUB_TOKEN - GitHub personal access token with repo and actions permissions (required)
  DRY_RUN - Set to "false" to actually trigger workflows (default: true for safety)
  OPENED_BEFORE - Only process issues opened before this date, like 2025-07-29 (required). Claude comments only on duplicates, so an issue without a comment may have been checked already: pick the date from which this repository's issues have been checked
  DAYS_BACK - Only process issues opened in this many days before OPENED_BEFORE (default: 90)
  MAX_ISSUES - Trigger at most this many workflows; each one can be a paid Claude run (default: 50)
  BEFORE_ISSUE - Only process issues with numbers less than this value, to continue an earlier run
  GITHUB_REPOSITORY_OWNER, GITHUB_REPOSITORY_NAME - Repository to work on (default: anthropics, claude-code)`);
  }
  console.log("[DEBUG] GitHub token found");

  const owner = process.env.GITHUB_REPOSITORY_OWNER || "anthropics";
  const repo = process.env.GITHUB_REPOSITORY_NAME || "claude-code";
  const dryRun = process.env.DRY_RUN !== "false";
  const daysBack = positiveIntegerSetting("DAYS_BACK", 90);
  const maxIssues = positiveIntegerSetting("MAX_ISSUES", 50);
  const beforeIssue = positiveIntegerSetting("BEFORE_ISSUE", Infinity);
  const end = dateSetting("OPENED_BEFORE");
  const start = new Date(end.getTime() - daysBack * 24 * 60 * 60 * 1000);
  if (isNaN(start.getTime())) throw new Error(`DAYS_BACK is too large: ${daysBack}`);

  console.log(`[DEBUG] Repository: ${owner}/${repo}`);
  console.log(`[DEBUG] Dry run mode: ${dryRun}`);
  console.log(`[DEBUG] Looking at open issues from the ${daysBack} days before ${end.toISOString()}, at most ${maxIssues} without a duplicate comment`);

  let processedCount = 0;
  let candidateCount = 0;
  let triggeredCount = 0;

  // Nothing was started for this issue yet, so continuing has to include it.
  const sayWhereToContinue = (issue: GitHubIssue) => {
    if (!dryRun) console.log(`[INFO] To continue, run again with before_issue set to ${issue.number + 1}`);
  };

  // By number, because before_issue is one: a transferred issue can have a higher
  // number than issues opened after it.
  const issues = await openIssuesBetween(owner, repo, start, end, token);
  issues.sort((a, b) => b.number - a.number);

  for (const issue of issues) {
    if (issue.number >= beforeIssue) continue;

    if (candidateCount >= maxIssues) {
      console.log(`[INFO] Stopped at the limit of ${maxIssues}`);
      if (dryRun) {
        console.log(`[INFO] Nothing was started. To start these, run again with the same settings and dry_run set to false`);
      }
      sayWhereToContinue(issue);
      break;
    }

    processedCount++;
    console.log(`[DEBUG] Processing issue #${issue.number}: ${issue.title}`);

    console.log(`[DEBUG] Fetching comments for issue #${issue.number}...`);
    let comments: GitHubComment[];
    try {
      comments = await githubList<GitHubComment>(
        `/repos/${owner}/${repo}/issues/${issue.number}/comments`,
        token
      );
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) {
        console.log(`[DEBUG] Issue #${issue.number} was deleted, skipping`);
        continue;
      }
      sayWhereToContinue(issue);
      throw error;
    }
    console.log(
      `[DEBUG] Issue #${issue.number} has ${comments.length} comments`
    );

    // Look for existing duplicate detection comments (from the dedupe bot)
    const dupeDetectionComments = comments.filter(
      (comment) =>
        comment.body.includes("Found") &&
        comment.body.includes("possible duplicate") &&
        comment.user?.type === "Bot"
    );

    console.log(
      `[DEBUG] Issue #${issue.number} has ${dupeDetectionComments.length} duplicate detection comments`
    );

    // Skip if there's already a duplicate detection comment
    if (dupeDetectionComments.length > 0) {
      console.log(
        `[DEBUG] Issue #${issue.number} already has duplicate detection comment, skipping`
      );
      continue;
    }

    // Add a delay between workflow triggers to avoid overwhelming the system
    if (candidateCount > 0) await new Promise(resolve => setTimeout(resolve, 1000));

    candidateCount++;
    const issueUrl = `https://github.com/${owner}/${repo}/issues/${issue.number}`;
    
    try {
      console.log(
        `[INFO] ${dryRun ? '[DRY RUN] ' : ''}Triggering dedupe workflow for issue #${issue.number}: ${issueUrl}`
      );
      await triggerDedupeWorkflow(owner, repo, issue.number, token, dryRun);
      
      if (!dryRun) {
        console.log(
          `[SUCCESS] Successfully triggered dedupe workflow for issue #${issue.number}. If this run is cut off here, continue with before_issue ${issue.number}`
        );
      }
      triggeredCount++;
    } catch (error) {
      console.error(
        `[ERROR] Failed to trigger workflow for issue #${issue.number}: ${error}`
      );
      process.exitCode = 1;
      // The next ones would most likely fail for the same reason.
      sayWhereToContinue(issue);
      break;
    }
  }

  console.log(
    `[DEBUG] Script completed. Processed ${processedCount} issues, found ${candidateCount} candidates without duplicate comments, ${dryRun ? 'would trigger' : 'triggered'} ${triggeredCount} workflows`
  );
  if (!dryRun && triggeredCount > 0) {
    console.log(`[INFO] Started is not finished: look at the "Claude Issue Dedupe" runs to see whether they passed`);
  }
}

backfillDuplicateComments().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

// Make it a module
export {};