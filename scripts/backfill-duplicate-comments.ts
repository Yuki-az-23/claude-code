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

async function githubRequest<T>(endpoint: string, token: string, method: string = 'GET', body?: any): Promise<T> {
  const response = await fetch(`https://api.github.com${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "backfill-duplicate-comments-script",
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });

  if (!response.ok) {
    throw new Error(
      `GitHub API request failed: ${response.status} ${response.statusText}`
    );
  }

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

// Newest first. A generator, so no more pages are read once the caller stops.
async function* openIssuesSince(owner: string, repo: string, cutoff: Date, token: string): AsyncGenerator<GitHubIssue> {
  const perPage = 100;
  // An issue opened during the run moves the rest down a place, which would
  // repeat one on the next page.
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    const pageIssues: GitHubIssue[] = await githubRequest(
      `/repos/${owner}/${repo}/issues?state=open&per_page=${perPage}&page=${page}&sort=created&direction=desc`,
      token
    );
    for (const issue of pageIssues) {
      if (new Date(issue.created_at) < cutoff) return;
      if (issue.pull_request || seen.has(issue.number)) continue;
      seen.add(issue.number);
      yield issue;
    }
    if (pageIssues.length < perPage) return;
  }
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
  DAYS_BACK - Only process issues opened in the last this many days (default: 90)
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
  const cutoff = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

  console.log(`[DEBUG] Repository: ${owner}/${repo}`);
  console.log(`[DEBUG] Dry run mode: ${dryRun}`);
  console.log(`[DEBUG] Looking at open issues from the last ${daysBack} days, at most ${maxIssues} without a duplicate comment`);

  let processedCount = 0;
  let candidateCount = 0;
  let triggeredCount = 0;
  let lastCandidate = 0;

  for await (const issue of openIssuesSince(owner, repo, cutoff, token)) {
    if (issue.number >= beforeIssue) continue;

    // Claude comments only on duplicates, so starting over would pay again for
    // the issues that had none.
    if (candidateCount >= maxIssues) {
      console.log(
        `[INFO] Stopped at the limit of ${maxIssues}. To continue, run again with before_issue set to ${lastCandidate}`
      );
      break;
    }

    processedCount++;
    console.log(`[DEBUG] Processing issue #${issue.number}: ${issue.title}`);

    console.log(`[DEBUG] Fetching comments for issue #${issue.number}...`);
    const comments = await githubList<GitHubComment>(
      `/repos/${owner}/${repo}/issues/${issue.number}/comments`,
      token
    );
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
    lastCandidate = issue.number;
    const issueUrl = `https://github.com/${owner}/${repo}/issues/${issue.number}`;
    
    try {
      console.log(
        `[INFO] ${dryRun ? '[DRY RUN] ' : ''}Triggering dedupe workflow for issue #${issue.number}: ${issueUrl}`
      );
      await triggerDedupeWorkflow(owner, repo, issue.number, token, dryRun);
      
      if (!dryRun) {
        console.log(
          `[SUCCESS] Successfully triggered dedupe workflow for issue #${issue.number}`
        );
      }
      triggeredCount++;
    } catch (error) {
      console.error(
        `[ERROR] Failed to trigger workflow for issue #${issue.number}: ${error}`
      );
      process.exitCode = 1;
    }
  }

  console.log(
    `[DEBUG] Script completed. Processed ${processedCount} issues, found ${candidateCount} candidates without duplicate comments, ${dryRun ? 'would trigger' : 'triggered'} ${triggeredCount} workflows`
  );
}

backfillDuplicateComments().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

// Make it a module
export {};