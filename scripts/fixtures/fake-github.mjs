// Preloaded by script tests: replaces fetch with an in-memory GitHub API that
// pages like the real one, and prints each write as a "WRITE <json>" line.

const world = JSON.parse(process.env.FAKE_GITHUB ?? "{}");

// Linux refuses to start a program with a longer variable, macOS does not.
if ((process.env.FAKE_GITHUB ?? "").length > 120_000) throw new Error("FAKE_GITHUB is too long, use copies");

// Copies of one issue, numbered from 1001, listed before the others. The whole
// world is one environment variable, which can't hold a long list.
if (world.copies) {
  const { count, issue } = world.copies;
  world.issues = [...Array.from({ length: count }, (_, i) => ({ ...issue, number: 1001 + i })), ...world.issues];
}

// Waits end at once, and are printed. The clock moves on by as much, and what
// is in "afterWait" happens during the first wait of a minute or more.
const { setTimeout: realSetTimeout } = globalThis;
const realNow = Date.now;
let waited = 0;
Date.now = () => realNow() + waited;
globalThis.setTimeout = (callback, ms) => {
  console.log(`WAIT ${ms}`);
  waited += ms;
  if (ms >= 60_000) {
    Object.assign(world, world.afterWait);
    delete world.afterWait;
  }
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

function write(method, path, body) {
  const sent = body ? JSON.parse(body) : undefined;
  if (method === "PATCH" && sent.state === "closed") {
    const closed = world.issues.find((i) => path.endsWith(`/issues/${i.number}`));
    if (closed) Object.assign(closed, sent, { closed_by: { id: 99, type: "Bot" } });
  }
  const commentedOn = method === "POST" && path.match(/\/issues\/(\d+)\/comments$/)?.[1];
  if (commentedOn && world.commentsByIssue) {
    (world.commentsByIssue[commentedOn] ??= []).push({ ...sent, user: { type: "Bot" }, created_at: new Date(Date.now()).toISOString() });
  }
  console.log(`WRITE ${JSON.stringify({ method, path, body: sent })}`);
}

globalThis.fetch = async (url, { method = "GET", body } = {}) => {
  const { pathname: path, searchParams } = new URL(url);

  // Answers to give first, to requests whose method and path end like this.
  // Status 0 drops the connection. With "isDone" a write is carried out all the same.
  const early = world.early?.find((e) => e.times > 0 && `${method} ${path}`.endsWith(e.request));
  if (early) {
    early.times--;
    if (early.isDone) write(method, path, body);
    if (early.status === 0) throw new TypeError("fetch failed");
    return reply({ message: early.message ?? "" }, early.status, early.headers);
  }

  if (method !== "GET") {
    if (world.failWrites) return reply({}, 500);
    write(method, path, body);
    // Starting a workflow answers with no body, unlike the other writes.
    if (path.endsWith("/dispatches")) return new Response(null, { status: 204 });
    return reply({});
  }

  // true fails every read, a string only the paths that end with it.
  if (world.failReads === true || (world.failReads && path.endsWith(world.failReads))) return reply({}, 500);
  // What a deleted issue answers, by the end of its path.
  if (world.gone?.some((end) => path.endsWith(end))) return reply({}, 410);
  if (path.endsWith("/events")) {
    const events = world.eventsByIssue?.[path.split("/").at(-2)] ?? world.events ?? [];
    return reply(pageOf(events, searchParams));
  }
  if (path.endsWith("/reactions")) {
    const commentId = path.split("/").at(-2);
    const reactions = world.reactionsByComment?.[commentId] ?? world.reactions;
    return reply(pageOf(reactions, searchParams));
  }
  if (path.endsWith("/comments")) {
    const comments = world.commentsByIssue?.[path.split("/").at(-2)] ?? world.comments;
    const since = Date.parse(searchParams.get("since") ?? 0);
    return reply(pageOf(comments.filter((c) => !(Date.parse(c.updated_at ?? c.created_at) < since)), searchParams));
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
