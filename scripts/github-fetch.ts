const MAX_TRIES = 5;

// GitHub's limits are reset every hour; a longer wait is not a rate limit's.
const MAX_WAIT_SECONDS = 3700;

// A workflow whose job has a time limit sets MAX_MINUTES a little below it, so that
// the script stops by itself and not halfway through an issue.
const deadline = Date.now() + Number(process.env.MAX_MINUTES || Infinity) * 60_000;

export const isOutOfTime = () => Date.now() >= deadline;

export class OutOfTimeError extends Error {}

// Thrown when isStillDue says no.
export class NoLongerDueError extends Error {}

interface RetryOptions {
  // Asked after waiting for a rate limit, as what led to the request may have changed.
  isStillDue?: () => Promise<boolean>;
  // Asked after an error that may hide a success: the answer to use instead of sending
  // the request again. Without it, a POST that failed that way is not sent again,
  // since it could be carried out twice.
  findAnswer?: () => Promise<Response | undefined>;
}

let waits = 0;

// Counts the waits for a rate limit so far: what was read before one may be out of date.
export const waitCount = () => waits;

// How long GitHub's rate limit asks to wait, or undefined if that is not what this is.
async function rateLimitSeconds(response: Response): Promise<number | undefined> {
  const { status, headers } = response;
  if (status !== 429 && status !== 403) return undefined;

  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) return Number(retryAfter);
  if (headers.get("x-ratelimit-remaining") === "0") {
    return Math.max(1, Number(headers.get("x-ratelimit-reset")) - Math.floor(Date.now() / 1000) + 1);
  }
  // Any other 403 is a refusal. GitHub asks for a minute when it gives no time.
  const isLimit = status === 429 || /rate limit/i.test(await response.clone().text());
  return isLimit ? 60 : undefined;
}

async function wait(seconds: number, why: string) {
  if (Date.now() + seconds * 1000 >= deadline) throw new OutOfTimeError(`${why}, and there is no time to wait ${seconds}s`);
  console.log(`${why}, trying again in ${seconds}s`);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

// fetch, but waits and tries again at a rate limit, a passing server error or a
// dropped connection.
export async function fetchWithRetry(url: string, options: RequestInit = {}, { isStillDue, findAnswer }: RetryOptions = {}): Promise<Response> {
  const canRepeat = options.method !== "POST" || findAnswer !== undefined;
  const checkStillDue = async () => {
    if (isStillDue && !(await isStillDue())) throw new NoLongerDueError(`Changed while waiting: ${url}`);
  };

  for (let attempt = 1; ; attempt++) {
    let response: Response | undefined;
    let failure: unknown;
    try {
      response = await fetch(url, options);
    } catch (error) {
      failure = error;
    }

    if (response) {
      if (response.ok || attempt === MAX_TRIES) return response;

      const seconds = await rateLimitSeconds(response);
      if (seconds !== undefined) {
        if (!(seconds <= MAX_WAIT_SECONDS)) return response;
        await wait(seconds, `GitHub answered ${response.status}`);
        waits++;
        await checkStillDue();
        continue;
      }
      if (response.status < 500 || !canRepeat) return response;
    } else if (attempt === MAX_TRIES || !canRepeat) {
      throw failure;
    }

    await wait(2 ** attempt, response ? `GitHub answered ${response.status}` : `No answer (${failure})`);
    const waitsBefore = waits;
    const answer = await findAnswer?.();
    if (answer) return answer;
    if (waits !== waitsBefore) await checkStillDue();
  }
}

// Posts a comment on an issue, once, also if GitHub's answer gets lost.
export async function postComment(
  issueUrl: string,
  body: string,
  headers: Record<string, string>,
  isStillDue?: () => Promise<boolean>
): Promise<Response> {
  // Some minutes earlier, in case this computer's clock is ahead of GitHub's.
  const since = new Date(Date.now() - 5 * 60_000).toISOString();

  const findAnswer = async () => {
    const response = await fetchWithRetry(`${issueUrl}/comments?per_page=100&since=${since}`, { headers });
    // The issue is gone, or there is no telling whether the comment was posted.
    if (!response.ok) return response;
    const comments: { body: string }[] = await response.json();
    const posted = comments.find((comment) => comment.body.trim() === body.trim());
    return posted && new Response(JSON.stringify(posted));
  };

  return fetchWithRetry(
    `${issueUrl}/comments`,
    { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ body }) },
    { isStillDue, findAnswer }
  );
}

// Runs a check again if GitHub made it wait: what it read first may be out of date.
export async function checkFresh<T>(check: () => Promise<T>): Promise<T> {
  for (;;) {
    const before = waits;
    const result = await check();
    if (waits === before) return result;
  }
}
