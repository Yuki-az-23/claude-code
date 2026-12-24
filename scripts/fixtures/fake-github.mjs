// Preloaded by script tests: replaces fetch with an in-memory GitHub API that
// pages like the real one, and prints each write as a "WRITE <json>" line.

const world = JSON.parse(process.env.FAKE_GITHUB ?? "{}");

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

  if (method !== "GET") {
    if (world.failWrites) return reply({}, 500);
    const closing = method === "PATCH" && JSON.parse(body).state === "closed";
    if (closing) world.issues = world.issues.filter((i) => !path.endsWith(`/issues/${i.number}`));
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
  if (path.endsWith("/comments")) return reply(pageOf(world.comments, searchParams));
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
