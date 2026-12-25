const MAX_TRIES = 5;

// GitHub's limits are reset every hour; a longer wait is not a rate limit's.
const MAX_WAIT_SECONDS = 3700;

// How long to wait before trying again, or undefined if that would not help.
async function secondsToWait(response: Response, method: string, attempt: number): Promise<number | undefined> {
  const { status, headers } = response;

  if (status === 429 || status === 403) {
    const retryAfter = headers.get("retry-after");
    if (retryAfter !== null) return Number(retryAfter);
    if (headers.get("x-ratelimit-remaining") === "0") {
      return Math.max(1, Number(headers.get("x-ratelimit-reset")) - Math.floor(Date.now() / 1000) + 1);
    }
    // Any other 403 is a refusal. GitHub asks for a minute when it gives no time.
    const isLimit = status === 429 || /rate limit/i.test(await response.clone().text());
    return isLimit ? 60 : undefined;
  }

  // A POST may have been carried out before the error, and would be done twice.
  if (status >= 500 && method !== "POST") return 2 ** attempt;
}

// fetch, but waits and tries again at a rate limit or a passing server error.
export async function fetchWithRetry(url: string, options: RequestInit = {}): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, options);
    if (response.ok || attempt === MAX_TRIES) return response;

    const seconds = await secondsToWait(response, options.method ?? "GET", attempt);
    if (seconds === undefined || !(seconds <= MAX_WAIT_SECONDS)) return response;

    console.log(`GitHub answered ${response.status}, trying again in ${seconds}s`);
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
}
