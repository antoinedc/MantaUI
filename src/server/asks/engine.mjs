// The rules of the ask record (spec 2026-12-26-asks §2): one record per thing the user asks for. Called by nobody yet; README.md holds the
// contract. No model call, nothing published: it reads the box's own facts and writes its four tables.
import { createHash } from "node:crypto";
import Ajv from "ajv";
import { splitAttachedFiles } from "../../shared/attachedFiles.mjs";
import { replyInputs } from "../chatCommandRules.mjs";
import { canonical, verifyRequestCall } from "../requests/delivery.mjs";
import { refuse, requireObject, requireString } from "../requests/errors.mjs";
import { createAskStore } from "./store.mjs";
import { NOW_MAX, TITLE_MAX, askLine, messageLine, noteText, subLine, textProblem } from "./text.mjs";
import { askOfSession } from "./work.mjs";

const NOTE_ASKS = 20;
const LIST_MAX = 100;
export const ENDED_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;
const TIMELINE_PAGES = 5;
const NEWEST_RECORDS = 20; // enough to see where the last reply is
const ASK_ID = /^ask_[0-9a-f]{12}$/;
const RUN_LIVE = new Set(["queued", "running"]);
const LINK_KINDS = new Set(["run", "item", "card", "delivery"]);

const str = (maxLength) => ({ type: "string", minLength: 1, maxLength });
const messages = { type: "array", minItems: 1, maxItems: 10, items: str(2000) };
const op = (name, properties, required = []) => ({ type: "object", additionalProperties: false, required: ["op", ...required], properties: { op: { const: name }, ...properties } });
const validOps = new Ajv({ allErrors: false }).compile({
  type: "array",
  minItems: 1,
  maxItems: 20,
  items: {
    anyOf: [
      op("open", { title: str(500), project: str(63), now: str(500), messages }, ["title"]),
      op("add", { ask: str(200), now: str(500), title: str(500), messages }, ["ask"]),
      op("now", { ask: str(200), now: str(500) }, ["ask", "now"]),
      op("finish", { ask: str(200), result: str(1000), link: str(500), messages }, ["ask", "result"]),
      op("drop", { ask: str(200), reason: str(500), messages }, ["ask", "reason"]),
      op("none", { messages }),
      op("list", {}),
    ],
  },
});

const SINCE = "ask:since"; // { project: when the box first saw it turned on }
const replyKey = (sessionID, messageID) => `ask:reply:${sessionID}:${messageID}`;
const checked = (value, max, what) => {
  const problem = textProblem(value, max);
  if (problem) refuse("invalid_input", `That ${what} was refused: ${problem}`);
  return value.trim();
};
const isAssistant = (r) => r?.type === "assistant";
const plain = (s) => s.replace(/\s+/g, " ").trim().toLowerCase();
const refuseWhich = (why, list) => refuse("which_message", `${why} Name each message in "messages", by its id or some of its words:\n${list.map(messageLine).join("\n")}`, 409);

/** The user messages an operation is about, among `waiting` (undecided) and `answered` (what this reply answers). */
function messagesOf(o, waiting, answered) {
  const known = [...new Map([...waiting, ...answered].map((m) => [m.id, m])).values()].sort((a, b) => a.at - b.at);
  const listed = waiting.length ? waiting : answered;
  if (o.op === "open" && !known.length) refuse("invalid_input", "An ask opens only for a message the user wrote: this reply answers none and none is waiting");
  if (o.messages) {
    return o.messages.map((name) => {
      const byId = known.find((m) => m.id === name);
      if (byId) return byId;
      const hits = known.filter((m) => m.words.some((w) => w.includes(plain(name))));
      if (hits.length !== 1) refuseWhich(`"${name}" fits ${hits.length ? "several messages" : "no message"}.`, listed);
      return hits[0];
    });
  }
  if (o.op !== "open" && o.op !== "add" && o.op !== "none") return [];
  if (waiting.length > 1) refuseWhich("Several messages are waiting.", waiting);
  if (waiting.length === 1 || o.op !== "open") return waiting;
  if (answered.length > 1) refuseWhich("This reply answers several messages.", answered);
  return answered;
}

/** The assistant messages of the reply being made (oldest-first records): back to the last finished reply, as `replyInputs` reads them. */
export function replyMessages(records) {
  const ids = [];
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.type === "idle") break;
    if (!isAssistant(r)) continue;
    if (ids.length && r.finish && r.finish !== "tool-calls") break;
    ids.push(r.id);
  }
  return ids;
}

/**
 * What the engine needs to know about a session, from the box's own classification: is it a chat Manta leads, and which project is it
 * in. `own`: a chat that is no single project's (Manta's own conversation). Throws when it can't be told.
 */
export function createSessionFacts({ classifySession, projectScope }) {
  return async (sessionID) => {
    const [kind, scope] = await Promise.all([classifySession(sessionID), projectScope(sessionID)]);
    if (kind === "unknown" || scope.kind === "unreadable") refuse("unavailable", "Couldn't check which conversation this is. Try again", 503);
    return { led: kind === "led", project: scope.kind === "project" ? scope.project : null, own: scope.kind === "all" };
  };
}

/**
 * @param {object} deps
 * @param {object} deps.handle  the request store's `trackerHandle()`
 * @param {() => Promise<object>} deps.configGet  the box config; `asks.trialProjects` turns this on per project
 * @param {(sessionID: string) => Promise<{led: boolean, project: string|null, own: boolean}>} deps.facts
 * @param {(sessionID: string, opts: object) => Promise<object[]>} deps.listMessages  for the verified-call check
 * @param {(sessionID: string, opts: object) => Promise<object[]>} deps.timeline  the newest raw records, oldest first
 * @param {(messageID: string, sessionID: string) => boolean} deps.userStarted  did the user type this? (createUserStarted)
 * @param {(messageID: string) => {name: string, arguments: string}|null} deps.commandOf  the slash command that made this message
 * @param {(sessionID: string) => {parts: {sessionId: string}[]}} deps.thread  the handoff engine's `thread`
 * @param {() => Promise<object[]>} deps.runs  the run records; throws when they can't be read
 * @param {(id: string) => Promise<object|null>} deps.card  one stored question card
 */
export function createAsksEngine({ handle, configGet, facts, listMessages, timeline, userStarted, commandOf, thread, runs, card, publish, now = Date.now, warn = console.warn }) {
  const store = createAskStore({ handle, now });

  async function trialProjects() {
    const list = (await configGet())?.asks?.trialProjects;
    return Array.isArray(list) ? list.filter((p) => typeof p === "string" && p) : [];
  }
  // Nothing typed before the project was turned on is ever asked about (no back-filling).
  function since(project) {
    const known = store.saved(SINCE)?.value ?? {};
    if (known[project]) return known[project];
    const at = now();
    store.save(SINCE, "", { ...known, [project]: at });
    return at;
  }
  const inBoth = new Set(); // projects already reported, so the log says it once
  /** Side chats (2026-12-27-asks-part-2-build §6): on for the projects in `asks.lineProjects`. A project in the trial too stays in the trial. */
  async function lineEnabled(project) {
    const list = (await configGet())?.asks?.lineProjects;
    if (!Array.isArray(list) || !list.includes(project)) return false;
    if (!(await trialProjects()).includes(project)) return true;
    if (!inBoth.has(project)) warn(`[asks] ${project} is in asks.lineProjects and asks.trialProjects: the trial wins, side chats stay off there`);
    inBoth.add(project);
    return false;
  }
  /** The projects with side chats on. */
  async function lineProjects() {
    const list = (await configGet())?.asks?.lineProjects;
    if (!Array.isArray(list)) return [];
    const on = [];
    for (const p of list) if (typeof p === "string" && p && (await lineEnabled(p))) on.push(p);
    return on;
  }
  async function enabledFor(project) {
    if (!(await trialProjects()).includes(project)) return false;
    since(project);
    return true;
  }
  /** The projects a chat records asks for: its own, or every trial project from Manta's own chat. Empty: the chat takes no part. */
  async function scopeOf(sessionID) {
    const trial = await trialProjects();
    if (!trial.length) return { trial, projects: [], own: false };
    const f = await facts(sessionID);
    const projects = !f.led ? [] : f.own ? trial : trial.filter((p) => p === f.project);
    return { trial, projects, own: f.led && f.own };
  }

  /** The user's own messages among `records`: typed, sent as a card answer or run as a slash command (the box's own rule). */
  function typed(records, sessionID) {
    return records.filter((r) => r?.type === "user" && userStarted(r.id, sessionID)).map((r) => {
      const command = commandOf(r.id);
      const raw = splitAttachedFiles(String(r.text ?? "")).text;
      const text = command ? `/${command.name} ${command.arguments}`.trim() : raw;
      return { id: r.id, session: sessionID, at: r.time?.created ?? 0, text, words: [plain(text), plain(raw)] };
    });
  }
  /** The newest page of the user's messages here, and in the conversation a handoff replaced with this one. */
  async function userMessages(sessionID) {
    const parts = thread(sessionID).parts.map((p) => p.sessionId);
    const before = parts[parts.indexOf(sessionID) - 1];
    const pages = [before, sessionID].filter(Boolean).map(async (sid) => typed(await timeline(sid, { type: "user", maxPages: 1 }), sid));
    return (await Promise.all(pages)).flat();
  }
  const undecided = (list, from) => list.filter((m) => m.at >= from && !store.decisions(m.id).length);

  async function runsById() {
    return new Map(((await runs()) ?? []).map((j) => [j.id, j]));
  }
  async function waitingCards(asks) {
    const waiting = new Set();
    for (const a of asks) {
      for (const l of store.linksOfAsk(a.id)) {
        if (l.kind === "card" && (await card(l.ref))?.state === "open") waiting.add(a.id);
      }
    }
    return waiting;
  }
  const view = (a, byId, waiting) => {
    const mine = store.linksOfAsk(a.id).filter((l) => l.kind === "run").map((l) => byId.get(l.ref)).filter(Boolean);
    const since = Math.max(a.updated_at, ...mine.map((j) => j.finishedAt ?? 0));
    return {
      id: a.id, project: a.project_slug, title: a.title, state: a.state,
      ...(a.state === "open" ? { line: subLine({ now: a.now_text, runs: mine.map((j) => j.status).filter((s) => RUN_LIVE.has(s)), question: waiting.has(a.id), since }) } : {}),
      ...(a.result ? { result: a.result } : {}), ...(a.link ? { link: a.link } : {}), ...(a.reason ? { reason: a.reason } : {}),
    };
  };
  const listed = (projects) => projects.flatMap((p) => [...store.openAsks(p, LIST_MAX), ...store.endedAsks(p, now() - ENDED_SHOWN_MS)]);

  /** The asks the `ask` calls of these assistant messages named. */
  const namedBy = (sessionID, replyIds) => [...new Set(replyIds.flatMap((id) => store.saved(replyKey(sessionID, id))?.value ?? []))];

  /** New work never goes to an ask this reply ended; a card or a delivery may. */
  const takesReplyAsk = (kind, askId) => kind === "card" || kind === "delivery" || store.ask(askId).state === "open";

  /**
   * Fill what was recorded before its ask: runs and items that named it by its title, and, when the reply names exactly one ask, what
   * was made since the reply started and named none. `saved`: the ids of the asks of this call.
   */
  function fill(sessionID, saved, replyAsks, replyStart) {
    const rows = store.unfilled(sessionID);
    const unnamed = replyAsks.length === 1 ? rows.filter((l) => l.how === "none" && l.at >= replyStart && takesReplyAsk(l.kind, replyAsks[0])) : [];
    for (const l of unnamed) store.fill(l.kind, l.ref, replyAsks[0], "reply");
    for (const id of saved) {
      const a = store.ask(id);
      const named = rows.filter((l) => l.how === "waiting" && plain(l.wanted) === plain(a.title));
      for (const l of named) store.fill(l.kind, l.ref, id, "named");
      const mine = [...named, ...(id === replyAsks[0] ? unnamed : [])].sort((x, y) => x.at - y.at);
      const started = mine.filter((l) => l.kind === "run");
      const said = started.filter((l) => l.now_text).at(-1);
      // A sub-line written in this reply is as new as the run, so it stays.
      if (said) store.update(id, { now_text: said.now_text }, said.ref);
      else if (started.length && !(a.now_at >= replyStart)) store.update(id, { now_text: null }, started.at(-1).ref);
    }
  }

  async function apply(input) {
    requireObject(input, ["sessionID", "messageID", "callID", "directory", "ops"], ["sessionID", "messageID", "callID", "ops"]);
    const { sessionID, messageID, callID, ops } = input;
    for (const v of [sessionID, messageID, callID]) requireString(v, 200);
    if (!validOps(ops)) refuse("invalid_input", "Those ask operations aren't valid: open needs a title; add, now, finish and drop need an ask; now needs a sub-line; finish needs a result; drop needs a reason; messages is a list");
    const key = `ask:call:${sessionID}:${messageID}:${callID}`;
    const hash = createHash("sha256").update(canonical(ops)).digest("hex");
    const replayOf = (prior) => {
      if (prior.hash !== hash) refuse("idempotency_conflict", "This call's operations changed", 409);
      return prior.value;
    };
    const prior = store.saved(key);
    await verifyRequestCall(listMessages, "ask", input, { replay: !!prior });
    if (prior) return replayOf(prior);

    const scope = await scopeOf(sessionID);
    if (!scope.projects.length) refuse("not_enrolled", "Asks aren't recorded in this conversation", 403);
    const from = Math.min(...scope.projects.map(since));

    const [records, users] = await Promise.all([timeline(sessionID, { maxPages: TIMELINE_PAGES }), userMessages(sessionID)]);
    const at = records.findIndex((r) => r.id === messageID);
    if (at < 0) refuse("unavailable", "Couldn't read this reply's messages. Try again", 503);
    const upToCall = records.slice(0, at + 1);
    const inputs = typed(replyInputs(upToCall), sessionID);
    const sentBy = records[at].time?.created ?? now();
    const replyIds = replyMessages(upToCall);
    const replyStart = Math.min(sentBy, ...upToCall.filter((r) => replyIds.includes(r.id)).map((r) => r.time?.created ?? sentBy));
    const names = (name) => ops.some((o) => o.op === name);
    const byId = names("finish") || names("list") ? await runsById().catch((e) => {
      warn("[asks] couldn't read the runs:", e?.message ?? e);
      refuse("unavailable", "Couldn't check what is still running, so nothing was recorded. Try again", 503);
    }) : new Map();
    const waitingOn = names("list") ? await waitingCards(listed(scope.projects)) : new Set();

    return store.tx(() => {
      const again = store.saved(key); // a second copy of this call may have run while this one was reading
      if (again) return replayOf(again);
      const isCard = (m) => store.decisions(m.id).includes("card");
      const answered = inputs.filter((m) => !isCard(m));
      const waiting = undecided(users.filter((m) => m.session !== sessionID || m.at <= sentBy), from);
      const cardOnly = !answered.length && !waiting.length && inputs.some(isCard);
      const ties = []; // [message, ask id, how]
      const nones = [];
      const saved = new Set(); // ask ids
      const askOf = (id) => {
        const a = store.ask(id);
        if (!a || !scope.projects.includes(a.project_slug)) refuse("not_found", `There is no ask ${id} here`, 404);
        return a;
      };
      const stillOpen = (a) => {
        if (a.state !== "open") refuse("invalid_input", `${a.id} is already ${a.state}`, 409);
      };
      const results = ops.map((o) => {
        if (o.op === "list") return { op: o.op, asks: listed(scope.projects).map((a) => view(a, byId, waitingOn)) };
        const about = o.op === "now" ? [] : messagesOf(o, waiting, answered);
        if (o.op === "none") {
          nones.push(...about);
          return { op: o.op };
        }
        const nowText = o.now === undefined ? undefined : checked(o.now, NOW_MAX, "sub-line");
        let a;
        let how = "added";
        if (o.op === "open") {
          if (scope.own && !o.project) refuse("invalid_input", "Name the project this ask is for");
          const project = o.project ?? scope.projects[0];
          if (!scope.projects.includes(project)) refuse("invalid_input", `Asks aren't recorded for ${project} from here`);
          a = store.create({ project, title: checked(o.title, TITLE_MAX, "title"), nowText, session: sessionID });
          how = "opened";
        } else if (o.op === "add") {
          a = askOf(o.ask);
          if (o.title !== undefined && cardOnly) refuse("invalid_input", "The answer to a question card never changes a title");
          a = store.update(a.id, {
            ...(o.title === undefined ? {} : { title: checked(o.title, TITLE_MAX, "title") }),
            ...(nowText === undefined ? {} : { now_text: nowText }),
            ...(a.state === "open" ? {} : { state: "open", result: null, link: null, reason: null, ended_at: null }),
          });
        } else if (o.op === "now") {
          a = askOf(o.ask);
          stillOpen(a);
          a = store.update(a.id, { now_text: nowText });
        } else if (o.op === "finish") {
          a = askOf(o.ask);
          stillOpen(a);
          const running = store.linksOfAsk(a.id).map((l) => (l.kind === "run" ? byId.get(l.ref) : null)).find((j) => j && RUN_LIVE.has(j.status) && !j.tracker);
          if (running) refuse("invalid_input", `${a.id} isn't finished: "${running.name ?? running.id}" (${running.id}) is still ${running.status}`, 409);
          a = store.update(a.id, { state: "done", result: o.result, link: o.link ?? null, ended_at: now() });
        } else {
          a = askOf(o.ask);
          stillOpen(a);
          a = store.update(a.id, { state: "dropped", reason: o.reason, ended_at: now() });
        }
        for (const m of about) ties.push([m, a.id, how]);
        saved.add(a.id);
        return { op: o.op, ask: a.id, project: a.project_slug, title: a.title, state: a.state };
      });

      for (const [m, askId, how] of ties) store.decide(m.id, askId, m.session, how);
      // "not an ask" never overrides a tie
      for (const m of nones) if (!store.decisions(m.id).length) store.decide(m.id, "", m.session, "none");
      if (saved.size) {
        const earlier = store.saved(replyKey(sessionID, messageID))?.value ?? [];
        store.save(replyKey(sessionID, messageID), "", [...new Set([...earlier, ...saved])]);
        fill(sessionID, saved, namedBy(sessionID, replyIds), replyStart);
      }
      const value = { v: 1, ok: true, results };
      store.save(key, hash, value);
      return value;
    });
  }

  /** Does this conversation get the `ask` tool? Throws when it can't be told. */
  async function offeredTo(sessionID) {
    return (await scopeOf(sessionID)).projects.length > 0;
  }

  async function noteFor(sessionID) {
    const scope = await scopeOf(sessionID);
    if (!scope.projects.length) return "";
    const from = Math.min(...scope.projects.map(since));
    const [newest, users] = await Promise.all([timeline(sessionID, { maxPages: 1, limit: NEWEST_RECORDS }), userMessages(sessionID)]);
    // "Earlier": what arrived after the last reply started is the message being answered now.
    const lastReply = newest.findLast(isAssistant)?.time?.created ?? -Infinity;
    const asks = scope.projects.flatMap((p) => store.openAsks(p, NOTE_ASKS)).sort((a, b) => b.updated_at - a.updated_at).slice(0, NOTE_ASKS);
    const waiting = undecided(users.filter((m) => m.session !== sessionID || m.at < lastReply), from);
    return noteText({ asks, undecided: waiting, withProject: scope.own });
  }

  /** The ask that stands for `id` now (a merged ask is read through the one it went into), or null. */
  const current = (id) => (id ? (store.survivor(id)?.id ?? null) : null);

  async function resolveLink({ kind, ref, fromSession, named, continues, item, at }, where, lines) {
    const linked = (k, r) => (r ? current(store.link(k, r)?.ask_id) : null);
    // What a working conversation makes belongs to its ask, whatever it names.
    const working = async () => {
      if (!fromSession || !lines.length) return null;
      const a = askOfSession(store, thread, fromSession);
      return a && lines.includes(a.project_slug) ? { askId: a.id, how: "work" } : null;
    };
    const found = (askId, how) => (askId ? { askId, how } : null);
    const known = current;
    const launcher = async () => {
      if (!fromSession) return null;
      const job = ((await runs()) ?? []).findLast((j) => j.childSessionID === fromSession);
      return linked("run", job?.id);
    };
    // A launch can name the ask by its title, before the ask is saved: then the row waits for it.
    const byName = async () => {
      const name = named?.trim();
      if (!name) return null;
      if (ASK_ID.test(name)) return found(known(name), "named");
      const from = await where();
      const projects = from.own ? from.on : [from.project];
      const match = () => projects.flatMap((p) => store.openAsks(p, -1)).find((a) => plain(a.title) === plain(name))?.id;
      return found(match(), "named") ?? { askId: "", how: "waiting", wanted: name, late: () => found(match(), "named") };
    };
    // What a lead's reply makes without naming an ask takes the one ask the reply names; that may come after it is made.
    const byReply = async () => {
      const from = fromSession ? await where() : null;
      // With side chats on, a run of the main conversation is never given the ask its reply named.
      if (!from?.led || (kind === "run" && lines.includes(from.project))) return null;
      const records = await timeline(fromSession, { maxPages: TIMELINE_PAGES });
      const replyIds = replyMessages(records);
      if (at < Math.min(...records.filter((r) => replyIds.includes(r.id)).map((r) => r.time?.created ?? Infinity))) return null; // made before this reply
      const one = () => {
        const asks = namedBy(fromSession, replyIds);
        return asks.length === 1 && takesReplyAsk(kind, asks[0]) ? found(asks[0], "reply") : null;
      };
      return one() ?? { askId: "", how: "none", late: one };
    };
    // A launch is recorded even when the conversation can't be read.
    const byReplyIfRead = () => byReply().catch((e) => {
      warn(`[asks] couldn't read the reply that made ${kind} ${ref}:`, e?.message ?? e);
      return null;
    });
    const rules = {
      // A continued run keeps its ask unless it names another one (its own ask's title, open or not, is not another).
      run: [working, async () => {
        const old = linked("run", continues);
        const hit = await byName();
        return hit && !(hit.how === "waiting" && old && plain(store.ask(old).title) === plain(named)) ? hit : found(old, "continues");
      }, async () => found(await launcher(), "launcher"), async () => found(linked("item", item), "item"), byReplyIfRead],
      item: [working, byName, async () => found(await launcher(), "filer"), async () => found(linked("item", item), "parent"), byReplyIfRead],
      card: [working, async () => found(await launcher(), "asker"), byReply],
      delivery: [working, async () => found(await launcher(), "asker"), byReply],
    };
    for (const rule of rules[kind]) {
      const hit = await rule();
      if (hit) return hit;
    }
    return { askId: "", how: "none" };
  }

  /** When the current reply of a conversation started. Infinity when there is none or it can't be read: nothing then counts as new. */
  async function replyStarted(sessionID) {
    if (!sessionID) return Infinity;
    try {
      const records = await timeline(sessionID, { maxPages: TIMELINE_PAGES });
      const ids = replyMessages(records);
      return Math.min(...records.filter((r) => ids.includes(r.id)).map((r) => r.time?.created ?? Infinity));
    } catch (e) {
      warn(`[asks] couldn't tell when the reply of ${sessionID} started:`, e?.message ?? e);
      return Infinity;
    }
  }

  /**
   * What a run, item, card or delivery inherits (§2.4), written once its record is saved. `item`: a run's item, or an item's parent.
   * `named`: an ask's id or title. `now`: the launch's sub-line. `at`: when the record was made, if not just now (a restart links the live
   * runs again): only the reply that made it can tie it. Never throws: a failure is answered as `{ ask: null, error }` and
   * logged, so it never blocks a launch.
   */
  async function link(input) {
    try {
      const { kind, ref, fromSession = "" } = input ?? {};
      if (!LINK_KINDS.has(kind) || typeof ref !== "string" || !ref) throw new Error(`not a linkable record: ${kind} ${ref}`);
      const trial = await trialProjects();
      const lines = await lineProjects();
      const on = [...trial, ...lines];
      if (!on.length) return { ask: null, how: null };
      const existing = store.link(kind, ref);
      const at = input.at ?? existing?.at ?? now();
      // Asked only when a rule needs it: a record that already has its ask never waits on it.
      let asked;
      const where = () => (asked ??= (async () => ({ on, ...(fromSession ? await facts(fromSession) : { led: false, project: null, own: false }) }))());
      let hit = existing?.ask_id
        ? { askId: current(existing.ask_id), how: existing.how }
        : await resolveLink({ ...input, fromSession, named: input.named ?? existing?.wanted, at }, where, lines);
      const project = hit.askId ? store.ask(hit.askId)?.project_slug : (await where()).project;
      // Manta's own chat has no project: what waits there for its ask is kept.
      if (!on.includes(project) && !(!hit.askId && (await where()).own)) return { ask: null, how: null };
      if (trial.includes(project)) since(project);
      const nowText = kind === "run" ? (input.now ?? existing?.now_text ?? undefined) : undefined;
      const problem = nowText === undefined ? null : textProblem(nowText, NOW_MAX);
      const said = nowText === undefined || problem ? null : nowText.trim();
      const newRun = kind === "run" && !existing?.ask_id;
      const replyStart = newRun && said === null ? await replyStarted(fromSession) : Infinity;
      store.tx(() => {
        hit = hit.late?.() ?? hit; // the ask may have been saved while this was reading
        store.putLink({ kind, ref, askId: hit.askId, fromSession, how: hit.how, wanted: hit.askId ? null : (hit.wanted ?? null), nowText: said, at });
        if (newRun && hit.askId) store.resetPicks(hit.askId);
        // A new run's sub-line replaces the last one. Without one, only a sub-line written in this reply describes it: older text goes.
        if (newRun && hit.askId && !(said === null && store.ask(hit.askId).now_at >= replyStart)) store.update(hit.askId, { now_text: said }, ref);
        // Work that starts in a finished line's own conversation reopens it.
        if (newRun && hit.how === "work" && store.ask(hit.askId).state !== "open") {
          store.update(hit.askId, { state: "open", result: null, link: null, reason: null, ended_at: null });
        }
      });
      if (lines.includes(project)) publish?.({ kind: "asks.changed", payload: { project } });
      return { ask: hit.askId || null, how: hit.how, ...(problem ? { nowRefused: problem } : {}) };
    } catch (e) {
      warn(`[asks] couldn't tie ${input?.kind} ${input?.ref} to an ask:`, e?.message ?? e);
      return { ask: null, how: null, error: "Couldn't record which ask this belongs to" };
    }
  }

  /** The open asks of a project as lines, for a handoff's facts. */
  async function openLines(project, max) {
    if (!(await enabledFor(project))) return [];
    return store.openAsks(project, max).map(askLine);
  }

  /**
   * A press on a question card arrives as a message of the user's: it takes the card's ask by itself and is never a new one. `fact` is the
   * send the box is about to make (opencode's send hook).
   */
  async function cardAnswer({ sessionId, messageId, cardAnswer: isCard } = {}) {
    if (!isCard) return;
    const on = [...(await trialProjects()), ...(await lineProjects())];
    if (!on.length) return;
    const f = await facts(sessionId);
    if (!f.led || !(f.own || on.includes(f.project))) return;
    let askId = "";
    for (const c of store.recentCards()) {
      if ((await card(c.ref))?.delivering?.messageID === messageId) {
        askId = c.ask_id;
        break;
      }
    }
    store.tx(() => store.decide(messageId, askId, sessionId, "card"));
  }

  /** At boot: stamp when each trial project was turned on, and forget the stamp of one that was turned off. */
  async function start() {
    const trial = await trialProjects();
    const known = store.saved(SINCE)?.value ?? {};
    const kept = Object.fromEntries(Object.entries(known).filter(([p]) => trial.includes(p)));
    if (Object.keys(kept).length !== Object.keys(known).length) store.save(SINCE, "", kept);
    trial.forEach(since);
  }

  return { enabledFor, trialProjects, lineEnabled, lineProjects, offeredTo, apply, noteFor, link, openLines, cardAnswer, start };
}
