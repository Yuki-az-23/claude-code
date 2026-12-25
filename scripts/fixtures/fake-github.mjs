// Preloaded by script tests: replaces fetch with an in-memory GitHub API that
// pages like the real one, and prints each write as a "WRITE <json>" line.

const world = JSON.parse(process.env.FAKE_GITHUB ?? "{}");

// Copies of one issue, numbered from 1001, listed before the others. The whole
// world is one environment variable, which can't hold a long list.
if (world.copies) {
  const { count, issue } = world.copies;
  world.issues = [...Array.from({ length: count }, (_, i) => ({ ...issue, number: 1001 + i })), ...world.issues];
}

// Waits end at once, and are printed.
const { setTimeout: realSetTimeout } = globalThis;
globalThis.setTimeout = (callback, ms) => {
  console.log(`WAIT ${ms}`);
  return realSetTimeout(callback, 0);
};

const reply = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

function pageOf(items, params) {
  const size = Math.min(Number(params.get("per_page") ?? 30), 100);
  const page = Number(params.get("page") ?? 1);
  return items.slice((page - 1) * size, page * size);
}

// Issues come newest first unless asked otherwise. Page numbers above 99 are
// refused, but the cursor in the "next" link goes on to the end.
function issuesPage(items, url) {
  const params = url.searchParams;
  const field = `${params.get("sort") ?? "created"}_at`;
  const sign = params.get("direction") === "asc" ? 1 : -1;
  const sorted = items.toSorted((a, b) => sign * (Date.parse(a[field] ?? 0) - Date.parse(b[field] ?? 0)));

  const page = Number(params.get("page") ?? 1);
  if (!params.has("after") && page > (world.lastPageNumber ?? 99)) return reply({}, 422);

  const isLast = page * Math.min(Number(params.get("per_page") ?? 30), 100) >= sorted.length;
  const next = new URL(url);
  next.searchParams.set("after", "cursor");
  next.searchParams.set("page", page + 1);
  return reply(pageOf(sorted, params), 200, isLast ? {} : { Link: `<${next}>; rel="next"` });
}

globalThis.fetch = async (url, { method = "GET", body } = {}) => {
  const { pathname: path, searchParams } = new URL(url);

  // Answers to give first, to requests whose method and path end like this.
  const early = world.early?.find((e) => e.times > 0 && `${method} ${path}`.endsWith(e.request));
  if (early) {
    early.times--;
    return reply({ message: early.message ?? "" }, early.status, early.headers);
  }

  if (method !== "GET") {
    if (world.failWrites) return reply({}, 500);
    const closing = method === "PATCH" && JSON.parse(body).state === "closed";
    if (closing) {
      const closed = world.issues.find((i) => path.endsWith(`/issues/${i.number}`));
      if (closed) Object.assign(closed, JSON.parse(body));
    }
    const commentedOn = method === "POST" && path.match(/\/issues\/(\d+)\/comments$/)?.[1];
    if (commentedOn && world.commentsByIssue) {
      (world.commentsByIssue[commentedOn] ??= []).push({ ...JSON.parse(body), user: { type: "Bot" }, created_at: new Date() });
    }
    console.log(`WRITE ${JSON.stringify({ method, path, body: JSON.parse(body) })}`);
    // Starting a workflow answers with no body, unlike the other writes.
    if (path.endsWith("/dispatches")) return new Response(null, { status: 204 });
    return reply({});
  }

  // true fails every read, a string only the paths that end with it.
  if (world.failReads === true || (world.failReads && path.endsWith(world.failReads))) return reply({}, 500);
  // What a deleted issue answers, by the end of its path.
  if (world.gone?.some((end) => path.endsWith(end))) return reply({}, 410);
  if (path.endsWith("/events")) return reply(pageOf(world.events, searchParams));
  if (path.endsWith("/reactions")) {
    const commentId = path.split("/").at(-2);
    const reactions = world.reactionsByComment?.[commentId] ?? world.reactions;
    return reply(pageOf(reactions, searchParams));
  }
  if (path.endsWith("/comments")) {
    const comments = world.commentsByIssue?.[path.split("/").at(-2)] ?? world.comments;
    return reply(pageOf(comments, searchParams));
  }
  if (path.endsWith("/issues")) {
    const label = searchParams.get("labels");
    const isAnyState = searchParams.get("state") === "all";
    const listed = world.issues.filter(
      (i) => (isAnyState || i.state !== "closed") && (!label || i.labels.some((l) => l.name === label))
    );
    return issuesPage(listed, new URL(url));
  }
  // One issue, which may have changed since it was listed.
  const issue = [...(world.changed ?? []), ...world.issues].find((i) => path.endsWith(`/issues/${i.number}`));
  return issue ? reply(issue) : reply({}, 404);
};
