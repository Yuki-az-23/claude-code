#!/usr/bin/env bun

import { fetchWithRetry } from "./github-fetch.ts";

declare global {
  var process: {
    env: Record<string, string | undefined>;
    exitCode?: number;
  };
}

interface GitHubIssue {
  number: number;
  title: string;
  user: { id: number };
  created_at: string;
  pull_request?: object;
  comments?: number;
  state?: string;
  state_reason?: string | null;
}

interface GitHubComment {
  id: number;
  body: string;
  created_at: string;
  user: { type: string; id: number } | null;
}

interface GitHubReaction {
  content: string;
}

const API = "https://api.github.com";

// Each close posts a comment, and GitHub limits how fast those can be posted.
const MAX_CLOSED_PER_RUN = 100;

class GitHubError extends Error {
  status: number;
  constructor(response: Response) {
    super(`GitHub API request failed: ${response.status} ${response.statusText}`);
    this.status = response.status;
  }
}

async function githubFetch(endpoint: string, token: string, method: string = 'GET', body?: any): Promise<Response> {
  const response = await fetchWithRetry(`${API}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "auto-close-duplicates-script",
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });

  if (!response.ok) throw new GitHubError(response);
  return response;
}

async function githubRequest<T>(endpoint: string, token: string, method: string = 'GET', body?: any): Promise<T> {
  return (await githubFetch(endpoint, token, method, body)).json();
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

function extractDuplicateIssueNumber(commentBody: string): number | null {
  // Try to match #123 format first
  let match = commentBody.match(/#(\d+)/);
  if (match) {
    return parseInt(match[1], 10);
  }
  
  // Try to match GitHub issue URL format: https://github.com/owner/repo/issues/123
  match = commentBody.match(/github\.com\/[^\/]+\/[^\/]+\/issues\/(\d+)/);
  if (match) {
    return parseInt(match[1], 10);
  }
  
  return null;
}

// Whether closing the issue as a duplicate of target would leave no open original:
// follows issues that were closed as duplicates themselves, which can lead back here.
async function hasNoOriginal(owner: string, repo: string, issueNumber: number, target: number, token: string): Promise<boolean> {
  const seen = new Set([issueNumber]);
  while (!seen.has(target)) {
    seen.add(target);

    let issue: GitHubIssue;
    try {
      issue = await githubRequest(`/repos/${owner}/${repo}/issues/${target}`, token);
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return true;
      throw error;
    }
    if (issue.state !== "closed" || issue.state_reason !== "duplicate") return false;

    const comments = await githubList<GitHubComment>(`/repos/${owner}/${repo}/issues/${target}/comments`, token);
    const next = comments
      .filter((comment) => comment.user?.type === "Bot")
      .map((comment) => comment.body.match(/closed as a duplicate of #(\d+)/)?.[1])
      .findLast(Boolean);
    // Closed by a person, who may have meant this issue.
    if (!next) return true;
    target = Number(next);
  }
  return true;
}

async function closeIssueAsDuplicate(
  owner: string,
  repo: string,
  issueNumber: number,
  duplicateOfNumber: number,
  token: string
): Promise<void> {
  // Labels sent when closing would replace the issue's other labels.
  await githubRequest(
    `/repos/${owner}/${repo}/issues/${issueNumber}/labels`,
    token,
    'POST',
    { labels: ['duplicate'] }
  );

  await githubRequest(
    `/repos/${owner}/${repo}/issues/${issueNumber}`,
    token,
    'PATCH',
    {
      state: 'closed',
      state_reason: 'duplicate'
    }
  );

  await githubRequest(
    `/repos/${owner}/${repo}/issues/${issueNumber}/comments`,
    token,
    'POST',
    {
      body: `This issue has been automatically closed as a duplicate of #${duplicateOfNumber}.

If this is incorrect, please re-open this issue or create a new one.

🤖 Generated with [Claude Code](https://claude.ai/code)`
    }
  );

}

async function autoCloseDuplicates(): Promise<void> {
  console.log("[DEBUG] Starting auto-close duplicates script");

  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error("GITHUB_TOKEN environment variable is required");
  }
  console.log("[DEBUG] GitHub token found");

  const owner = process.env.GITHUB_REPOSITORY_OWNER || "anthropics";
  const repo = process.env.GITHUB_REPOSITORY_NAME || "claude-code";
  console.log(`[DEBUG] Repository: ${owner}/${repo}`);

  const threeDaysAgo = new Date();
  threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);
  console.log(
    `[DEBUG] Checking for duplicate comments older than: ${threeDaysAgo.toISOString()}`
  );

  console.log("[DEBUG] Fetching open issues created more than 3 days ago...");
  const issues: GitHubIssue[] = [];
  let endpoint: string | undefined = `/repos/${owner}/${repo}/issues?state=open&per_page=100`;
  while (endpoint) {
    const response = await githubFetch(endpoint, token);
    const pageIssues: GitHubIssue[] = await response.json();
    // The endpoint also lists pull requests. An issue without comments has no notice.
    issues.push(
      ...pageIssues.filter(
        (issue) => !issue.pull_request && issue.comments !== 0 && new Date(issue.created_at) <= threeDaysAgo
      )
    );
    // GitHub refuses page numbers above 99, but its own link to the next page goes on.
    const next: string | undefined = response.headers.get("link")?.match(/<([^>]+)>; rel="next"/)?.[1];
    endpoint = next?.startsWith(`${API}/`) ? next.slice(API.length) : undefined;
  }

  console.log(`[DEBUG] Found ${issues.length} open issues with comments`);

  let processedCount = 0;
  let candidateCount = 0;

  for (const issue of issues) {
    processedCount++;
    console.log(
      `[DEBUG] Processing issue #${issue.number} (${processedCount}/${issues.length}): ${issue.title}`
    );

    console.log(`[DEBUG] Fetching comments for issue #${issue.number}...`);
    const comments = await githubList<GitHubComment>(
      `/repos/${owner}/${repo}/issues/${issue.number}/comments`,
      token
    );
    console.log(
      `[DEBUG] Issue #${issue.number} has ${comments.length} comments`
    );

    const dupeComments = comments.filter(
      (comment) =>
        comment.body.includes("Found") &&
        comment.body.includes("possible duplicate") &&
        comment.user?.type === "Bot"
    );
    console.log(
      `[DEBUG] Issue #${issue.number} has ${dupeComments.length} duplicate detection comments`
    );

    if (dupeComments.length === 0) {
      console.log(
        `[DEBUG] Issue #${issue.number} - no duplicate comments found, skipping`
      );
      continue;
    }

    const lastDupeComment = dupeComments[dupeComments.length - 1];
    const dupeCommentDate = new Date(lastDupeComment.created_at);
    console.log(
      `[DEBUG] Issue #${
        issue.number
      } - most recent duplicate comment from: ${dupeCommentDate.toISOString()}`
    );

    if (dupeCommentDate > threeDaysAgo) {
      console.log(
        `[DEBUG] Issue #${issue.number} - duplicate comment is too recent, skipping`
      );
      continue;
    }
    console.log(
      `[DEBUG] Issue #${
        issue.number
      } - duplicate comment is old enough (${Math.floor(
        (Date.now() - dupeCommentDate.getTime()) / (1000 * 60 * 60 * 24)
      )} days)`
    );

    // An issue can get more than one notice; an objection to any of them counts.
    const firstDupeDate = new Date(dupeComments[0].created_at);
    const commentsAfterDupe = comments.filter(
      (comment) =>
        !dupeComments.includes(comment) &&
        new Date(comment.created_at) > firstDupeDate
    );
    console.log(
      `[DEBUG] Issue #${issue.number} - ${commentsAfterDupe.length} comments after duplicate detection`
    );

    if (commentsAfterDupe.length > 0) {
      console.log(
        `[DEBUG] Issue #${issue.number} - has activity after duplicate comment, skipping`
      );
      continue;
    }

    console.log(
      `[DEBUG] Issue #${issue.number} - checking reactions on duplicate comments...`
    );
    const reactions: GitHubReaction[] = [];
    for (const dupeComment of dupeComments) {
      reactions.push(
        ...(await githubList<GitHubReaction>(
          `/repos/${owner}/${repo}/issues/comments/${dupeComment.id}/reactions`,
          token
        ))
      );
    }
    console.log(
      `[DEBUG] Issue #${issue.number} - duplicate comments have ${reactions.length} reactions`
    );

    // The duplicate comment promises that any thumbs-down prevents closing.
    const hasThumbsDown = reactions.some(
      (reaction) => reaction.content === "-1"
    );
    console.log(
      `[DEBUG] Issue #${issue.number} - thumbs down reaction: ${hasThumbsDown}`
    );

    if (hasThumbsDown) {
      console.log(
        `[DEBUG] Issue #${issue.number} - someone disagreed with duplicate detection, skipping`
      );
      continue;
    }

    const duplicateIssueNumber = extractDuplicateIssueNumber(lastDupeComment.body);
    if (!duplicateIssueNumber) {
      console.log(
        `[DEBUG] Issue #${issue.number} - could not extract duplicate issue number from comment, skipping`
      );
      continue;
    }

    if (await hasNoOriginal(owner, repo, issue.number, duplicateIssueNumber, token)) {
      console.log(
        `[INFO] Issue #${issue.number} - #${duplicateIssueNumber} is gone or was closed as a duplicate itself, with no other original, skipping`
      );
      continue;
    }

    if (candidateCount >= MAX_CLOSED_PER_RUN) {
      console.log(`[INFO] Stopped at the limit of ${MAX_CLOSED_PER_RUN}; the next run goes on`);
      break;
    }

    candidateCount++;
    const issueUrl = `https://github.com/${owner}/${repo}/issues/${issue.number}`;
    
    try {
      console.log(
        `[INFO] Auto-closing issue #${issue.number} as duplicate of #${duplicateIssueNumber}: ${issueUrl}`
      );
      await closeIssueAsDuplicate(owner, repo, issue.number, duplicateIssueNumber, token);
      console.log(
        `[SUCCESS] Successfully closed issue #${issue.number} as duplicate of #${duplicateIssueNumber}`
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } catch (error) {
      console.error(
        `[ERROR] Failed to close issue #${issue.number} as duplicate: ${error}`
      );
      process.exitCode = 1;
    }
  }

  console.log(
    `[DEBUG] Script completed. Processed ${processedCount} issues, found ${candidateCount} candidates for auto-close`
  );
}

autoCloseDuplicates().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

// Make it a module
export {};
