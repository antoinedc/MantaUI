// The engine's (OpenCode 2.6.7) answer shapes, built from what the coordinator stores. Pure; `recording.json` is where they come from.

/** "provider/model#variant", or the engine's own object, as the engine writes it. */
export function modelOf(model) {
  if (typeof model !== "string") return model;
  const [ref, variant = "default"] = model.split("#");
  const slash = ref.indexOf("/");
  return slash > 0 ? { id: ref.slice(slash + 1), providerID: ref.slice(0, slash), variant } : undefined;
}

/** The session object; cost, tokens, outcome and times come from its records. */
export function sessionShape({ id, parentID, open, title, records, busy }) {
  const answers = records.filter((r) => r.type === "assistant");
  const sum = (pick) => answers.reduce((n, r) => n + (pick(r) ?? 0), 0);
  const idle = records.filter((r) => r.type === "idle").at(-1);
  const times = records.flatMap((r) => [r.time?.created, r.time?.completed]).filter(Number.isFinite);
  // the running turn's (or the last one's) first record
  const turnStart = records[records.findLastIndex((r, i) => r.type === "idle" && (busy || i < records.length - 1)) + 1]?.time?.created;
  const model = answers.at(-1)?.model ?? modelOf(open.model);
  return {
    id,
    ...(parentID ? { parentID } : {}),
    projectID: open.projectId,
    agent: open.agent,
    ...(model ? { model } : {}),
    cost: sum((r) => r.cost),
    tokens: {
      input: sum((r) => r.tokens?.input),
      output: sum((r) => r.tokens?.output),
      reasoning: sum((r) => r.tokens?.reasoning),
      cache: { read: sum((r) => r.tokens?.cache?.read), write: sum((r) => r.tokens?.cache?.write) },
    },
    ...(idle ? { outcome: idle.outcome } : {}),
    time: {
      created: times[0] ?? 0,
      updated: times.length ? Math.max(...times) : 0,
      ...(turnStart ? { busy: turnStart } : {}),
      ...(idle ? { idle: idle.time.created } : {}),
    },
    title,
    permissions: open.ruleset,
    location: { directory: open.workdir?.localPath ?? "" },
  };
}

const encode = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
/** A list's cursor as the engine gives it: both ways whenever there is data, null both when there is none. */
export const cursors = (data, extra) =>
  data.length
    ? { previous: encode({ id: data[0].id, ...extra, direction: "previous" }), next: encode({ id: data.at(-1).id, ...extra, direction: "next" }) }
    : { previous: null, next: null };

/** A page of records (oldest first in `records`), as `GET …/message` answers. The cursor carries the order; the type is asked each time. */
export function messagePage(records, query) {
  const from = query.get("cursor") ? JSON.parse(Buffer.from(query.get("cursor"), "base64url").toString()) : null;
  const order = from?.order ?? query.get("order") ?? "desc";
  const type = query.get("type");
  const limit = Number(query.get("limit")) || 50;
  const list = records.filter((r) => !type || r.type === type);
  if (order === "desc") list.reverse();
  let data = list.slice(0, limit);
  if (from) {
    const at = list.findIndex((r) => r.id === from.id);
    data = from.direction === "previous" ? list.slice(Math.max(0, at - limit), Math.max(0, at)) : list.slice(at + 1, at + 1 + limit);
  }
  return { data, cursor: cursors(data, { order }) };
}

/** A message that waits for the running turn, as `GET …/inbox` and the prompt's own answer give it. */
export function inboxItem({ sessionID, id, at, type = "user", text, files, description, metadata, delivery = "steer" }) {
  const payload = { text, ...(files?.length ? { files } : {}), ...(description !== undefined ? { description } : {}), ...(metadata ? { metadata } : {}) };
  return { id, sessionID, time: { created: at }, type, payload, delivery };
}

/** A running command, as `GET /api/shell` lists it. */
export const shellShape = (c, sessionID, directory) => ({ id: c.id, status: "running", command: c.command, cwd: directory, metadata: { sessionID }, time: { started: c.startedAt } });
