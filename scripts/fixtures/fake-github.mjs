// Preloaded by script tests: replaces fetch with an in-memory GitHub API that
// pages like the real one, and prints each write as a "WRITE <json>" line.

const world = JSON.parse(process.env.FAKE_GITHUB ?? "{}");

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

function pageOf(items, params) {
  const size = Math.min(Number(params.get("per_page") ?? 30), 100);
  const page = Number(params.get("page") ?? 1);
  return items.slice((page - 1) * size, page * size);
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

  if (world.failReads) return reply({}, 500);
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
    return reply(pageOf(listed, searchParams));
  }
  // One issue, which may have changed since it was listed.
  const issue = [...(world.changed ?? []), ...world.issues].find((i) => path.endsWith(`/issues/${i.number}`));
  return issue ? reply(issue) : reply({}, 404);
};
