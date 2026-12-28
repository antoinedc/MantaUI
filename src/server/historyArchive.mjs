// historyArchive.mjs — the ONE request seam of the conversation archive (#93), and the event filter. Given to opencode.mjs with
// `setHistoryArchive`: every request to OpenCode passes `request`, next to the remote-machine check.
//
// A conversation ONLY the archive holds: the reads listed in `answer` come from the archive, in OpenCode's shape; a DELETE removes the
// archived copy, and everything that would bring the conversation back waits until it has finished; anything else brings its whole tree
// (and handoff chain) back through OpenCode's import, then is forwarded. A conversation in both files is the live one. Which ids the
// archive holds is kept in memory: a request for a live conversation costs no disk read.

import { resolveDbPath } from "./opencodeDb.mjs";
import { runDbTask } from "./dbOffload.mjs";
import { archiveStamp } from "./historyArchiveFile.mjs";
import { runArchiveWrite } from "./historyArchiveWorker.mjs";

export const RETURN_FAILED_MESSAGE = "This conversation is in the archive and couldn't be brought back. Nothing was changed or sent. Try again.";
export const UNREADABLE_MESSAGE = "The archive of older conversations can't be read right now. Try again.";
export const DELETE_FAILED_MESSAGE = "This conversation couldn't be deleted. Try again.";

/** An error an rpc answers as `503 {error: message}` (class 1: a fixed sentence; the cause goes to the log only). */
export class HistoryArchiveError extends Error {
  constructor(message) {
    super(message);
    this.name = "HistoryArchiveError";
    this.rpcStatus = 503;
    this.code = "history_archive";
  }
}

const MESSAGE_TYPES = new Set(["agent-switched", "model-switched", "location-switched", "user", "synthetic", "system", "skill", "shell", "assistant", "compaction", "idle"]);
const MESSAGE_PAGE = 50; // OpenCode's default and largest page
const MESSAGE_PAGE_MAX = 200;
const SESSION_PAGE = 50;
const RETURNING_TTL_MS = 60_000; // a `session.created` of an import arrives within this

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const encode = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function decode(cursor) {
  try {
    const o = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return o && typeof o === "object" ? o : null;
  } catch {
    return null;
  }
}

const isDelete = (t) => t.method === "DELETE" && t.rest === "" && !t.experimental;

/** What a request is about, or null when it is none of the archive's business. */
function parse(url, init) {
  const { pathname, searchParams } = new URL(url);
  const method = (init?.method ?? "GET").toUpperCase();
  if (pathname === "/api/session") {
    if (method === "GET") return { kind: "list", searchParams };
    // a new child of an archived conversation changes its tree
    let parent = null;
    try {
      parent = JSON.parse(init?.body ?? "{}").parentID ?? null;
    } catch {
      /* not JSON: OpenCode refuses it */
    }
    return parent ? { kind: "session", method, sid: parent, rest: "/children", searchParams } : null;
  }
  const m = /^\/api\/(experimental\/)?session\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m || !m[2].startsWith("ses")) return null;
  return { kind: "session", method, sid: m[2], rest: m[3] ?? "", experimental: Boolean(m[1]), searchParams };
}

/**
 * @param {object} [deps]
 * @param {(id: string) => string[]} [deps.chainOf]   the handoff chain of a conversation (handoff/engine.mjs)
 * @param {(id: string) => void} [deps.onDeleted]     run the "a conversation was deleted" reactions for one only the archive held
 */
export function createHistoryArchive({ dbPath = resolveDbPath, run = runDbTask, write = runArchiveWrite, chainOf = (id) => [id], onDeleted = () => {}, now = Date.now, log = console } = {}) {
  const ids = new Set();
  let parents = new Set(); // parents of archived conversations
  let parentOf = new Map(); // archived id → its parent
  const userDeletes = new Map(); // id → deletes of it, sent to OpenCode, that have not failed
  let loading = null;
  let loaded = false;
  const returning = new Map(); // id → until when its import's `session.created` is swallowed
  const inflight = new Map(); // id → what holds it: the return bringing it back, the delete removing it, or the mover taking it out
  const notReturns = new WeakSet(); // which of those are deletes and moves: they bring nothing back, and never reject
  let released = 0; // returns, deletes and moves finished so far: a tree read across one of them is out of date
  const moving = new Map(); // id → the mover's hold on it (told when a request waits for it)
  const writing = new Map(); // id → changing requests on their way to OpenCode

  const read = (task, args) => run(task, args, { lane: "user" });

  let asked = 0; // only the newest read's answer is kept: an older one finishing last must not undo it
  function load() {
    loading ??= (async () => {
      const mine = ++asked;
      const path = dbPath();
      const rows = path && archiveStamp(path) !== null ? await read("archiveIndex", {}) : [];
      if (mine !== asked) return loading;
      ids.clear();
      for (const r of rows) ids.add(r.id);
      parentOf = new Map(rows.map((r) => [r.id, r.parentID]));
      parents = new Set(rows.map((r) => r.parentID).filter(Boolean));
      loaded = true;
    })().catch((e) => {
      loading = null; // tried again with the next request
      log.warn(`[history-archive] the archive can't be read: ${e?.message ?? e}`);
      throw e;
    });
    return loading;
  }

  /** The archive changed under us (the mover, a test): read the ids again. */
  function refresh() {
    loading = null;
    loaded = false;
    return load();
  }

  async function remove(list) {
    await write("remove", { livePath: dbPath(), ids: list });
    await refresh();
  }

  // ---- reads ----

  async function messages(t) {
    const q = t.searchParams;
    const cursor = q.get("cursor");
    let { anchor, direction, order } = {};
    if (cursor !== null) {
      if (q.get("order") !== null) return json({ _tag: "InvalidCursorError", message: "Cursor cannot be combined with order" }, 400);
      const c = decode(cursor);
      if (typeof c?.id !== "string" || !["asc", "desc"].includes(c.order) || !["next", "previous"].includes(c.direction)) return json({ _tag: "InvalidCursorError", message: "Invalid cursor" }, 400);
      ({ id: anchor, direction, order } = c);
    } else order = q.get("order") === "asc" ? "asc" : "desc";
    const limit = q.get("limit") === null ? MESSAGE_PAGE : Number(q.get("limit"));
    const type = q.get("type");
    const bad = !Number.isInteger(limit) || limit < 1 || limit > MESSAGE_PAGE_MAX || (type !== null && !MESSAGE_TYPES.has(type)) || !["asc", "desc", null].includes(q.get("order"));
    if (bad) return json({ _tag: "InvalidRequestError", message: "Invalid request", kind: "Query" }, 400);
    const data = await read("archiveMessages", { id: t.sid, limit, order, type, anchor, direction });
    const at = (row, dir) => (row ? encode({ id: row.id, order, direction: dir }) : null);
    return json({ data, cursor: { previous: at(data[0], "previous"), next: at(data.at(-1), "next") } });
  }

  /** The answer for a read of an archived conversation, or null when the request counts as a change. */
  async function answer(t) {
    if (t.method !== "GET" || t.experimental) return null;
    if (t.rest === "") return json({ data: await read("archiveSession", { id: t.sid }) });
    if (t.rest === "/message") return messages(t);
    const one = /^\/message\/([^/]+)$/.exec(t.rest);
    if (one) {
      const messageID = decodeURIComponent(one[1]);
      const data = await read("archiveMessage", { id: t.sid, messageId: messageID });
      return data ? json({ data }) : json({ _tag: "MessageNotFoundError", sessionID: t.sid, messageID, message: `Message not found: ${messageID}` }, 404);
    }
    if (t.rest === "/inbox" || t.rest === "/form" || t.rest === "/permission") return json({ data: [] });
    return null;
  }

  // ---- lists: the live ones, then the archived ones ----

  /** The part of the archived list after (or, going "previous", before) a cursor's anchor. */
  function page(records, { anchor, direction, limit }) {
    if (!anchor) return records.slice(0, limit);
    const i = records.findIndex((r) => r.id === anchor.id);
    if (direction === "previous") return i < 0 ? [] : records.slice(Math.max(0, i - limit), i);
    return i < 0 ? [] : records.slice(i + 1, i + 1 + limit);
  }

  async function list(t, url, init, forward) {
    const q = t.searchParams;
    const cursor = q.get("cursor");
    const from = cursor === null ? null : decode(cursor);
    const scope = (name) => q.get(name) ?? from?.[name] ?? undefined;
    const directory = scope("directory");
    const parentID = scope("parentID");
    // only lists by folder or by parent carry archived conversations; a filter we don't apply is left to OpenCode alone
    if ((directory === undefined && parentID === undefined) || q.get("project") !== null || q.get("subpath") !== null || q.get("archived") !== null) return forward(url, init);
    const search = scope("search");
    const order = q.get("order") ?? from?.order ?? "desc";
    const limit = q.get("limit") === null ? SESSION_PAGE : Number(q.get("limit"));
    const archived = () => read("archiveList", { directory, parentID: parentID === "null" ? undefined : parentID, rootsOnly: parentID === "null", search, order });
    const cursorFor = (record, direction) => encode({ archive: true, directory, parentID, search, order, anchor: { id: record.id, time: record.time?.updated, direction } });
    const respond = (records) =>
      json({ data: records, cursor: records.length ? { previous: cursorFor(records[0], "previous"), next: cursorFor(records.at(-1), "next") } : { previous: null, next: null } });

    // a page further into the archived part
    if (from?.archive) return respond(page(await archived(), { anchor: from.anchor, direction: from.anchor?.direction, limit }));
    // the children of a conversation only the archive holds: all from the archive
    if (parentID !== undefined && ids.has(parentID) && !(await read("archiveState", { id: parentID })).live) return respond(page(await archived(), { limit }));

    const res = await forward(url, init);
    if (!res.ok || from?.anchor?.direction === "previous" || !Number.isInteger(limit) || limit < 1) return res;
    const body = await res.json();
    const data = Array.isArray(body?.data) ? body.data : [];
    const rest = data.length < limit ? await archived() : [];
    if (rest.length === 0) return json(body, res.status);
    const added = rest.slice(0, limit - data.length);
    return json({
      ...body,
      data: [...data, ...added],
      cursor: { previous: body.cursor?.previous ?? null, next: added.length < rest.length ? cursorFor(added.at(-1), "next") : null },
    });
  }

  // ---- the return ----

  /** The conversations to bring back with `sid`: its whole tree and those of its handoff chain, parents first. */
  async function returnSet(sid) {
    const wanted = new Set([sid]);
    for (;;) {
      const tree = await read("archiveTree", { ids: [...wanted] });
      const more = [...new Set(tree.flatMap((m) => chainOf(m.id)))].filter((id) => ids.has(id) && !tree.some((m) => m.id === id) && !wanted.has(id));
      if (more.length === 0) return parentsFirst(tree);
      for (const id of more) wanted.add(id);
    }
  }

  async function bringBack(members, url, forward) {
    const startedAt = now();
    const made = [];
    for (const m of members.filter((x) => !x.live)) {
      returning.set(m.id, now() + RETURNING_TTL_MS);
      const body = await read("archiveImportBody", { id: m.id });
      // no signal: a caller that gives up must not abort an import
      const res = await forward(new URL("/api/experimental/session/import", url).href, { method: "POST", headers: { "content-type": "application/json" }, body });
      const text = await res.text();
      if (res.status === 409) returning.delete(m.id); // already there: the comparison below decides
      else if (!res.ok) {
        returning.delete(m.id);
        throw new Error(`import of ${m.id} answered ${res.status}: ${text.slice(0, 300)}`);
      }
      made.push(m.id);
    }
    const equal = new Set(await read("archiveCompare", { ids: members.map((m) => m.id) }));
    const wrong = made.filter((id) => !equal.has(id));
    if (wrong.length) throw new Error(`what came back differs from the archived copy: ${wrong.join(", ")}`);
    // one that was already live and has moved on since keeps its copy: the live one is read, the mover settles it
    if (equal.size) await remove([...equal]);
    if (made.length) log.log?.(`[history-archive] returned ${made.join(", ")}: ${made.length} conversation(s), ${now() - startedAt} ms`);
  }

  /** One return per tree at a time: a second request for the same tree waits for the first. */
  async function bringTreeBack(sid, url, forward) {
    for (;;) {
      const running = inflight.get(sid);
      if (running && !notReturns.has(running)) return running;
      if (running) {
        await running;
        if (!ids.has(sid)) return;
        continue;
      }
      const seen = released;
      const members = await returnSet(sid);
      // another return may have started AND finished during that read, leaving nothing in `inflight`: `members` is then out of date
      if (!ids.has(sid)) return;
      // checked and claimed with no await between: two requests can't both start. A parent that is live is not a member, but its
      // delete takes the children with it
      const other = members.flatMap((m) => [m.id, m.parentID]).map((id) => inflight.get(id)).find(Boolean) ?? inflight.get(sid);
      if (other) {
        await other;
        if (!ids.has(sid)) return;
        continue;
      }
      if (released !== seen) continue;
      const work = bringBack(members, url, forward).finally(() => {
        for (const m of members) inflight.delete(m.id);
        inflight.delete(sid);
        released++;
      });
      for (const m of members) inflight.set(m.id, work);
      inflight.set(sid, work);
      return work;
    }
  }

  // ---- delete ----

  /**
   * A delete is under way from here, before its first read, until it has finished or failed. The caller has seen nothing under way
   * for `t.sid`, with no await since.
   */
  async function erase(t, url, init, forward) {
    let finish;
    const work = new Promise((resolve) => (finish = resolve));
    notReturns.add(work);
    inflight.set(t.sid, work);
    try {
      return await eraseClaimed(t, url, init, forward, work);
    } finally {
      for (const [id, holder] of inflight) if (holder === work) inflight.delete(id);
      released++;
      finish();
    }
  }

  /** Everything below `sid`, claimed for `work` once nothing else holds any of it. */
  async function claimBelow(sid, work) {
    for (;;) {
      const seen = released;
      const tree = await read("archiveTree", { ids: [sid], down: true });
      const other = tree.map((m) => inflight.get(m.id)).find((holder) => holder && holder !== work);
      if (other) await other.catch(() => {}); // a return that failed changed nothing
      else if (released === seen) {
        for (const m of tree) inflight.set(m.id, work);
        return tree;
      }
    }
  }

  async function eraseClaimed(t, url, init, forward, work) {
    let gone, live;
    try {
      const tree = await claimBelow(t.sid, work);
      gone = tree.filter((m) => m.archived);
      live = tree.some((m) => m.id === t.sid && m.live) || (!ids.has(t.sid) && !tree.some((m) => m.id === t.sid && m.archived));
      // the copy goes first: what OpenCode then announces as deleted is no longer the archive's
      if (gone.length) await remove(gone.map((m) => m.id));
    } catch (e) {
      log.warn(`[history-archive] couldn't delete ${t.sid}: ${e?.message ?? e}`);
      throw new HistoryArchiveError(DELETE_FAILED_MESSAGE);
    }
    if (gone.length === 0) return forward(url, init);
    // OpenCode announces what it deletes itself; the rest is announced here, once
    for (const m of gone.filter((x) => !x.live)) onDeleted(m.id);
    return live ? forward(url, init) : new Response(null, { status: 204 });
  }

  // ---- a user's delete under way ----

  /** Is the user deleting this conversation, or one above it (OpenCode deletes and announces the subagents too)? */
  function userDeleting(id) {
    const seen = new Set();
    for (let at = id; at && !seen.has(at); at = parentOf.get(at)) {
      if (userDeletes.has(at)) return true;
      seen.add(at);
    }
    return false;
  }

  /** Counts `send`, a delete of `sid`, from the start; one that failed announces nothing and stops counting. */
  async function countDelete(sid, send) {
    userDeletes.set(sid, (userDeletes.get(sid) ?? 0) + 1);
    let ok = false;
    try {
      const res = await send();
      ok = res.ok;
      return res;
    } finally {
      if (!ok) {
        const left = userDeletes.get(sid) - 1;
        if (left) userDeletes.set(sid, left);
        else userDeletes.delete(sid);
      }
    }
  }

  // ---- the seam ----

  async function handle(t, url, init, forward) {
    try {
      await load();
    } catch {
      // which conversations it holds is unknown, so "not found" can't be believed, nor a folder list
      if (t.kind === "list") throw new HistoryArchiveError(UNREADABLE_MESSAGE);
      const res = await forward(url, init);
      if (res.status !== 404) return res;
      await res.body?.cancel();
      throw new HistoryArchiveError(UNREADABLE_MESSAGE);
    }
    if (ids.size === 0 && !inflight.has(t.sid)) return forward(url, init);
    if (t.kind === "list") return list(t, url, init, forward);
    const change = t.method !== "GET";
    // a change waits for what holds the conversation; during a move a read waits too, or OpenCode could answer "no such conversation".
    // Checked again after each wait: what waited first may have started something else
    while ((change || moving.has(t.sid)) && inflight.has(t.sid)) {
      moving.get(t.sid)?.waited();
      await inflight.get(t.sid).catch(() => {});
    }
    const deleting = isDelete(t);
    if (!ids.has(t.sid) && !(deleting && parents.has(t.sid))) return forward(url, init);
    if (deleting) return erase(t, url, init, forward);
    const state = await read("archiveState", { id: t.sid });
    // "live" can mean another change's import is not yet compared: a message sent now would make that comparison fail
    if (change && inflight.has(t.sid)) await inflight.get(t.sid).catch(() => {});
    if (state.live || !state.archived) return forward(url, init);
    const served = await answer(t);
    if (served) return served;
    try {
      await bringTreeBack(t.sid, url, forward);
    } catch (e) {
      log.warn(`[history-archive] couldn't bring ${t.sid} back: ${e?.message ?? e}`);
      throw new HistoryArchiveError(RETURN_FAILED_MESSAGE);
    }
    return forward(url, init);
  }

  return {
    load,
    refresh,

    /** A return or a move of this conversation is in progress. */
    busy: (id) => inflight.has(id),

    /**
     * The mover's claim on these conversations: until `release`, every request about one of them waits. Null when one of them is being
     * returned or a changing request for it is on its way. `waited()`: something is waiting.
     */
    hold(list) {
      if (list.some((id) => inflight.has(id) || writing.has(id))) return null;
      let finish;
      const work = new Promise((resolve) => (finish = resolve));
      notReturns.add(work);
      let waiting = false;
      const claim = { waited: () => (waiting = true) };
      for (const id of list) {
        inflight.set(id, work);
        moving.set(id, claim);
      }
      return {
        waited: () => waiting,
        release() {
          for (const id of list) {
            inflight.delete(id);
            moving.delete(id);
          }
          released++;
          finish();
        },
      };
    },

    /** The request `url` + `init` on its way to OpenCode; `forward` sends it there. */
    request(url, init, forward) {
      const t = parse(url, init);
      // nothing of the archive's: no await, no read
      const none = () => !t || (loaded && (t.kind === "list" ? ids.size === 0 : !ids.has(t.sid) && !parents.has(t.sid) && !inflight.has(t.sid)));
      const send = (to) => (none() ? to(url, init) : handle(t, url, init, to));
      if (!t || t.kind !== "session" || t.method === "GET") return send(forward);
      // counted from the start, so the mover can't claim the conversation under a change on its way
      writing.set(t.sid, (writing.get(t.sid) ?? 0) + 1);
      // a user's delete counts from when it is SENT: while it waits for the mover, an announced "deleted" is the mover's own
      const to = isDelete(t) ? (u, i) => countDelete(t.sid, () => forward(u, i)) : forward;
      return Promise.resolve(send(to)).finally(() => {
        const left = writing.get(t.sid) - 1;
        if (left) writing.set(t.sid, left);
        else writing.delete(t.sid);
      });
    },

    /**
     * Where OpenCode's events enter: true for one no observer and no client may see — a "deleted" for a conversation the archive
     * holds (the mover's delete; not one the user is deleting), and the "created" of one being brought back.
     */
    swallows(event) {
      const sid = event?.data?.sessionID;
      if (typeof sid !== "string") return false;
      if (event.type === "session.deleted") return ids.has(sid) && !userDeleting(sid);
      if (event.type !== "session.created") return false;
      const until = returning.get(sid);
      returning.delete(sid);
      return until !== undefined && now() <= until;
    },
  };
}

function parentsFirst(tree) {
  const byId = new Map(tree.map((m) => [m.id, m]));
  const depth = (m, seen = new Set()) => (byId.has(m.parentID) && !seen.has(m.id) ? 1 + depth(byId.get(m.parentID), seen.add(m.id)) : 0);
  return [...tree].sort((a, b) => depth(a) - depth(b));
}
