#!/usr/bin/env bun

import { checkFresh, fetchWithRetry, isOutOfTime, NoLongerDueError, OutOfTimeError, postComment } from "./github-fetch.ts";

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
  closed_by?: { type: string; id: number } | null;
}

interface GitHubComment {
  id: number;
  body: string;
  created_at: string;
  user: { type: string; id: number } | null;
  author_association?: string;
}

interface GitHubEvent {
  event: string;
  created_at: string;
}

interface GitHubReaction {
  content: string;
}

const API = "https://api.github.com";

// Each close posts a comment, and GitHub limits how fast those can be posted.
const MAX_CLOSED_PER_RUN = 100;

// GITHUB_TOKEN allows 1,000 requests an hour in most repositories, and each issue takes
// at least one. A run that can't get through all of them starts with others every day.
const ISSUES_PER_GROUP = 1000;

// So many issues failing in a row means that GitHub is not working, not the issues.
const MAX_FAILURES_IN_A_ROW = 5;

class GitHubError extends Error {
  status: number;
  constructor(response: Response) {
    super(`GitHub API request failed: ${response.status} ${response.statusText}`);
    this.status = response.status;
  }
}

function apiHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "auto-close-duplicates-script",
  };
}

async function githubFetch(
  endpoint: string,
  token: string,
  method: string = 'GET',
  body?: any,
  retry?: Parameters<typeof fetchWithRetry>[2]
): Promise<Response> {
  const response = await fetchWithRetry(`${API}${endpoint}`, {
    method,
    headers: {
      ...apiHeaders(token),
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  }, retry);

  if (!response.ok) throw new GitHubError(response);
  return response;
}

async function githubRequest<T>(endpoint: string, token: string): Promise<T> {
  return (await githubFetch(endpoint, token)).json();
}

const isGone = (error: unknown) => error instanceof GitHubError && (error.status === 404 || error.status === 410);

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

const isNotice = (comment: GitHubComment) =>
  comment.body.includes("Found") &&
  comment.body.includes("possible duplicate") &&
  comment.user?.type === "Bot";

const isClosingComment = (comment: GitHubComment) =>
  comment.user?.type === "Bot" && comment.body.startsWith("This issue has been automatically closed as a duplicate of #");

// The issue that a closed duplicate was closed in favour of, if its comments tell.
function findNamedOriginal(owner: string, repo: string, issue: GitHubIssue, comments: GitHubComment[]): number | null {
  const byBot = comments
    .filter((comment) => comment.user?.type === "Bot")
    .map((comment) => comment.body.match(/closed as a duplicate of #(\d+)/)?.[1]);

  // People write it at the start of a line. It counts from whoever closed the issue.
  const isTrusted = (comment: GitHubComment) =>
    (comment.user && comment.user.id === issue.closed_by?.id) ||
    ["OWNER", "MEMBER", "COLLABORATOR"].includes(comment.author_association ?? "");
  const byPerson = comments.filter(isTrusted).map((comment) => {
    const match = comment.body.match(/^duplicate of (?:#|https:\/\/github\.com\/([^\/\s]+\/[^\/\s]+)\/issues\/)(\d+)/im);
    const isHere = !match?.[1] || match[1].toLowerCase() === `${owner}/${repo}`.toLowerCase();
    return isHere ? match?.[2] : undefined;
  });

  const wasClosedByBot = issue.closed_by?.type === "Bot";
  const named = wasClosedByBot ? byBot.findLast(Boolean) : byPerson.findLast(Boolean) ?? byBot.findLast(Boolean);
  if (named) return Number(named);

  // This script closed it, but was stopped before it could say so.
  const notice = comments.findLast(isNotice);
  return wasClosedByBot && notice ? extractDuplicateIssueNumber(notice.body) : null;
}

// Why closing the issue as a duplicate of target would leave no issue to follow, or
// null if there is one. Follows issues that were closed as duplicates themselves,
// which can lead back here.
async function whyNoOriginal(owner: string, repo: string, issueNumber: number, target: number, token: string): Promise<string | null> {
  const seen = new Set([issueNumber]);
  while (!seen.has(target)) {
    seen.add(target);

    let issue: GitHubIssue;
    try {
      issue = await githubRequest(`/repos/${owner}/${repo}/issues/${target}`, token);
    } catch (error) {
      if (isGone(error)) return `#${target} is gone`;
      throw error;
    }
    if (issue.state !== "closed") return null;
    // The sweep closes inactive issues, and asks people to open a new one.
    if (issue.state_reason === "not_planned" && issue.closed_by?.type === "Bot") return `#${target} was closed without an answer`;
    if (issue.state_reason !== "duplicate") return null;

    const comments = await githubList<GitHubComment>(`/repos/${owner}/${repo}/issues/${target}/comments`, token);
    const next = findNamedOriginal(owner, repo, issue, comments);
    // Closed by a person, who may have meant this issue.
    if (!next) return `#${target} was closed as a duplicate of an unknown issue`;
    target = next;
  }
  return `the duplicates lead back to #${target}`;
}

// The issue that this one should be closed as a duplicate of, or null to keep it open.
// It is already explained if an earlier run was stopped between its comment and the closing.
async function findOriginal(owner: string, repo: string, issueNumber: number, threeDaysAgo: Date, token: string): Promise<{ original: number; isExplained: boolean } | null> {
  const keep = (why: string) => {
    console.log(`[DEBUG] Issue #${issueNumber} - ${why}, skipping`);
    return null;
  };

  const path = `/repos/${owner}/${repo}/issues/${issueNumber}`;
  const comments = await githubList<GitHubComment>(`${path}/comments`, token);
  const dupeComments = comments.filter(isNotice);
  if (dupeComments.length === 0) return keep("no duplicate comments found");

  const lastDupeComment = dupeComments[dupeComments.length - 1];
  if (new Date(lastDupeComment.created_at) > threeDaysAgo) return keep("duplicate comment is too recent");

  // An issue can get more than one notice; an objection to any of them counts.
  const firstDupeDate = new Date(dupeComments[0].created_at);
  const isAfterNotice = ({ created_at }: { created_at: string }) => new Date(created_at) > firstDupeDate;
  if (comments.some((comment) => !dupeComments.includes(comment) && !isClosingComment(comment) && isAfterNotice(comment))) {
    return keep("has activity after duplicate comment");
  }

  // The duplicate comment promises that any thumbs-down prevents closing. The comment
  // of an interrupted closing can get one too.
  const closingComments = comments.filter((comment) => isClosingComment(comment) && isAfterNotice(comment));
  for (const dupeComment of [...dupeComments, ...closingComments]) {
    const reactions = await githubList<GitHubReaction>(
      `/repos/${owner}/${repo}/issues/comments/${dupeComment.id}/reactions`,
      token
    );
    if (reactions.some((reaction) => reaction.content === "-1")) return keep("someone disagreed with duplicate detection");
  }

  const duplicateIssueNumber = extractDuplicateIssueNumber(lastDupeComment.body);
  if (!duplicateIssueNumber) return keep("could not extract duplicate issue number from comment");

  // Closing it again would undo what someone decided.
  const events = await githubList<GitHubEvent>(`${path}/events`, token);
  if (events.some((event) => event.event === "reopened" && isAfterNotice(event))) return keep("was reopened after duplicate comment");

  const noOriginal = await whyNoOriginal(owner, repo, issueNumber, duplicateIssueNumber, token);
  if (noOriginal) return keep(noOriginal);

  // The list was read before other issues were handled, so look again.
  const current = await githubRequest<GitHubIssue>(path, token);
  if (current.state !== "open") return keep("was closed since it was listed");

  const isExplained = closingComments.some((comment) => extractDuplicateIssueNumber(comment.body) === duplicateIssueNumber);
  return { original: duplicateIssueNumber, isExplained };
}

async function closeIssueAsDuplicate(
  owner: string,
  repo: string,
  issueNumber: number,
  { original, isExplained }: { original: number; isExplained: boolean },
  token: string,
  isStillDue: () => Promise<boolean>
): Promise<void> {
  const path = `/repos/${owner}/${repo}/issues/${issueNumber}`;

  // Closed last: if this stops halfway, the issue is still open and a later run goes on.
  if (!isExplained) {
    const response = await postComment(
      `${API}${path}`,
      `This issue has been automatically closed as a duplicate of #${original}.

If this is incorrect, please re-open this issue or create a new one.

🤖 Generated with [Claude Code](https://claude.ai/code)`,
      apiHeaders(token),
      isStillDue
    );
    if (!response.ok) throw new GitHubError(response);
  }

  // Labels sent when closing would replace the issue's other labels. Adding one twice does no harm.
  const findAnswer = async () => undefined;
  await githubFetch(`${path}/labels`, token, 'POST', { labels: ['duplicate'] }, { isStillDue, findAnswer });

  await githubFetch(path, token, 'PATCH', { state: 'closed', state_reason: 'duplicate' }, { isStillDue });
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

  const groups = Math.max(1, Math.ceil(issues.length / ISSUES_PER_GROUP));
  const today = Math.floor(Date.now() / (1000 * 60 * 60 * 24));
  const turn = (issue: GitHubIssue) => (((issue.number - today) % groups) + groups) % groups;
  issues.sort((a, b) => turn(a) - turn(b));

  let processedCount = 0;
  let closedCount = 0;
  let failuresInARow = 0;

  for (const issue of issues) {
    if (isOutOfTime()) {
      console.log(`[INFO] Out of time after ${processedCount} of ${issues.length} issues`);
      break;
    }
    if (closedCount >= MAX_CLOSED_PER_RUN) {
      console.log(`[INFO] Stopped at the limit of ${MAX_CLOSED_PER_RUN}; the next run goes on`);
      break;
    }

    console.log(
      `[DEBUG] Processing issue #${issue.number} (${processedCount + 1}/${issues.length}): ${issue.title}`
    );

    try {
      const check = () => checkFresh(() => findOriginal(owner, repo, issue.number, threeDaysAgo, token));
      const found = await check();
      if (found) {
        const { original } = found;
        console.log(
          `[INFO] Auto-closing issue #${issue.number} as duplicate of #${original}: https://github.com/${owner}/${repo}/issues/${issue.number}`
        );
        await closeIssueAsDuplicate(owner, repo, issue.number, found, token, async () => (await check())?.original === original);
        console.log(`[SUCCESS] Successfully closed issue #${issue.number} as duplicate of #${original}`);
        closedCount++;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      failuresInARow = 0;
    } catch (error) {
      if (error instanceof OutOfTimeError) {
        console.log(`[INFO] Out of time after ${processedCount} of ${issues.length} issues: ${error.message}`);
        break;
      }
      if (error instanceof NoLongerDueError || isGone(error)) {
        console.log(`[INFO] Issue #${issue.number} - changed or deleted since it was listed, skipping`);
      } else {
        console.error(`[ERROR] Failed to handle issue #${issue.number}: ${error}`);
        process.exitCode = 1;
        if (++failuresInARow >= MAX_FAILURES_IN_A_ROW) {
          console.error(`[ERROR] Giving up after ${failuresInARow} failures in a row`);
          break;
        }
      }
    }
    processedCount++;
  }

  console.log(`[DEBUG] Script completed. Processed ${processedCount} issues, closed ${closedCount}`);
}

autoCloseDuplicates().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

// Make it a module
export {};
