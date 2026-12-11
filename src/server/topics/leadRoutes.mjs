// leadRoutes.mjs — Manta's four topic tools and the per-reply topic line (consolidated work, phase 3c).
//
// Spec docs/specs/consolidated-work/spec.md §4, contract phase-3-4-contract.md §7 (`engine.lead.*`). This module is the thin layer
// between the `manta` plugin's tools and the topics engine (phase 3a): it binds each call to the live running call and to a project
// chat, validates what the model sent, picks the earlier messages of a promotion, and renders the box's turn context as plain words.
// It decides nothing about topics itself: starting, suggesting, closing and renaming are the engine's (`engine.lead.*`).
//
//   topic_start    POST /api/topics/lead/start    {sessionID, messageID, callID, title, earlierMessages?}
//   topic_suggest  POST /api/topics/lead/suggest  {sessionID, messageID, callID, topicId}
//   topic_done     POST /api/topics/lead/done     {sessionID, messageID, callID, topicId, conclusion, kind}
//   topic_title    POST /api/topics/lead/title    {sessionID, messageID, callID, topicId, title}
//   GET /api/topics/lead/turn-context?sessionID=  → {text}
//
// A refusal is a normal answer `{ ok:false, error }` (HTTP 200: the tool relays the sentence); only a bug throws. Nothing a model sends
// names a session or a message: the session is the verified call's own, the message being answered is the user message that call's
// assistant message answers, the reply a suggestion hangs under is that same assistant message, and the earlier messages of a promotion
// are chosen here from the chat itself, by the one founder rule the migration and the live floor share (`originVerdict`, via the background classifier).

import { createBackgroundClassifier, scheduledTexts } from "./background.mjs";

export const TOPICS_ONLY = "Topics exist only in a project's chat with Manta.";
export const TOPICS_UNAVAILABLE = "Topics aren't available on this box yet.";
export const TITLE_MAX = 80;
export const CONCLUSION_MAX = 600;
export const EARLIER_MIN = 1;
export const EARLIER_MAX = 8;
export const TURN_CONTEXT_MAX_BYTES = 2048;
/** How many earlier plain-chat messages the topic line shows (a promotion moves two). */
export const EARLIER_SHOWN = 2;
/** How many of the chat's newest messages are read to find the message being answered and the earlier ones of a promotion. */
const MESSAGES_READ = 200;

/** Is this a plain, human title? `null` when it is; else the sentence that refuses it. */
export function titleProblem(title) {
  const t = typeof title === "string" ? title.trim() : "";
  const ask = ` Use a short title in plain words, like "Fix cut-off addresses on quotes".`;
  if (!t) return `The topic needs a title.${ask}`;
  if (t.length > TITLE_MAX) return `That title is ${t.length} characters; the limit is ${TITLE_MAX}.${ask}`;
  if (/[\u0000-\u001f\u007f]/.test(t)) return `A title is one line of plain words.${ask}`;
  if (/["`\u201c\u201d\u2018\u2019]/.test(t) || /(^|[^\p{L}])'|'(?![\p{L}])/u.test(t)) return `A title has no quotation marks.${ask}`;
  if (/\.$/.test(t)) return `A title has no full stop at the end.${ask}`;
  if (!/\s/.test(t) && /[-_/]/.test(t)) return `That title reads like an identifier, not words.${ask}`;
  return null;
}

/** The text of a user message (its non-synthetic text parts), "" when it has none. */
function textOf(message) {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  return parts
    .filter((p) => p?.type === "text" && typeof p.text === "string" && p.synthetic !== true && p.ignored !== true)
    .map((p) => p.text)
    .join("")
    .trim();
}

/**
 * The founder test for a promotion: `(messages: {id, at, text}[]) => Promise<Map<id, string|null>>`, null = a person's message, a string = why it is
 * background. It is `createBackgroundClassifier` (which applies `originVerdict`: a recorded `user` origin or a command the person ran is theirs; after the
 * origin record began, anything else is a program's; before it, the text decides) over the box's own records. Built per call, so the record's start and the
 * scheduled prompts are read fresh; a record that can't be read throws, and the promotion fails loudly instead of guessing.
 *
 * @param {{ originOf: (id: string) => any, commandOf: (id: string) => any, coverageStart: () => number|null, scheduledJobs: () => any[]|Promise<any[]> }} deps
 */
export function createFounderTest({ originOf, commandOf, coverageStart, scheduledJobs }) {
  return async (messages) => {
    const jobs = (await scheduledJobs()) ?? [];
    return createBackgroundClassifier({ originOf, commandOf, coverageStart: coverageStart(), scheduled: scheduledTexts(jobs) })(messages);
  };
}

/**
 * The ids of the `n` most recent EARLIER plain-chat human messages of a chat, oldest first.
 * Earlier = before the message being answered. Plain-chat = in no topic. Human = the founder test (`backgroundWhy`) says a person typed it
 * (a scheduled prompt, a webhook, a plugin or tracker message, a result, or an unrecorded message from after origins began is not).
 *
 * @param {{ messages: any[], turnMessageId: string, n: number, topicOf: (id: string) => any, backgroundWhy: (messages: {id: string, at?: number, text: string}[]) => Map<string, string|null>|Promise<Map<string, string|null>> }} a
 * @returns {Promise<{ ids: string[], texts: string[], found: boolean }>} `texts` = the same messages' text, in the same order; `found`: the message being answered is in the messages read
 */
export async function pickEarlierPlainMessages({ messages, turnMessageId, n, topicOf, backgroundWhy }) {
  const list = Array.isArray(messages) ? messages : [];
  const at = list.findIndex((m) => m?.info?.id === turnMessageId);
  if (at < 0) return { ids: [], texts: [], found: false };
  // every user message with text goes to the founder test at once: its "repeated text" rule looks at the whole chat
  const humans = list
    .filter((m) => m?.info?.role === "user" && typeof m.info.id === "string" && textOf(m))
    .map((m) => ({ id: m.info.id, at: m.info.time?.created, text: textOf(m) }));
  const why = await backgroundWhy(humans);
  const ids = [];
  const texts = [];
  for (let i = at - 1; i >= 0 && ids.length < n; i--) {
    const m = list[i];
    const id = m?.info?.id;
    if (m?.info?.role !== "user" || typeof id !== "string" || !textOf(m)) continue;
    if (why.get(id)) continue;
    if ((await topicOf(id)) != null) continue;
    ids.push(id);
    texts.push(textOf(m));
  }
  return { ids: ids.reverse(), texts: texts.reverse(), found: true };
}

const oneLine = (s, max = 160) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};
const STATUS_WORDS = { waiting: "waiting on the founder", inProgress: "in progress", open: "open", done: "done" };
const statusWord = (s) => STATUS_WORDS[s] ?? String(s ?? "open");
const byteLength = (s) => Buffer.byteLength(s, "utf8");

/** Cut a text to at most `max` bytes without splitting a character; marks the cut. */
function clipBytes(text, max) {
  if (byteLength(text) <= max) return text;
  let out = text;
  while (out.length > 0 && byteLength(`${out}…`) > max) out = out.slice(0, -1);
  return `${out.trimEnd()}…`;
}

/**
 * The topic block Manta reads at the first request of a reply, in plain words, at most `TURN_CONTEXT_MAX_BYTES` bytes. The engine's
 * answer is FACTS only, `{ ok:true, current, active }` (contract §7a: `current.waiting` is one plain line, a string; the engine never returns
 * ready-made text) and this renders them. Pieces are added in order of importance and the rest dropped, never cut mid-sentence except the last
 * kept line. The plugin puts the text into the box note of the message being answered (it frames the note, so this has no closing line).
 */
export function renderTurnContext(answer) {
  return renderBody(answer, TURN_CONTEXT_MAX_BYTES);
}

function renderBody(answer, max) {
  const cur = answer?.current ?? null;
  const lines = [];
  if (!cur) {
    lines.push("This message has no topic yet.");
    // the founder's latest earlier messages that are in no topic: what a promotion (third round on one subject) is judged on
    const earlier = (Array.isArray(answer?.earlier) ? answer.earlier : []).slice(-EARLIER_SHOWN).map((t) => oneLine(t, 140)).filter(Boolean);
    if (earlier.length > 0) lines.push(`The founder's latest earlier messages that are in no topic (oldest first):\n${earlier.map((t) => `- ${t}`).join("\n")}`);
  } else {
    const head = [`This message is in the topic "${oneLine(cur.title, TITLE_MAX)}" (id ${cur.id}): ${statusWord(cur.status)}.`];
    if (Array.isArray(cur.openWork) && cur.openWork.length > 0) head.push(`Open work: ${cur.openWork.slice(0, 5).map((w) => oneLine(w, 100)).join("; ")}.`);
    if (typeof cur.waiting === "string" && cur.waiting.trim()) head.push(`Waiting on the founder: ${oneLine(cur.waiting)}.`);
    lines.push(head.join(" "));
    const r = cur.resume ?? null;
    if (cur.source || r) {
      const where = cur.source?.sessionId
        ? `Its earlier history is in the conversation "${oneLine(cur.source.title, 80)}" (session ${cur.source.sessionId}; read it with box_read when you need more).`
        : "Its earlier history is in an older conversation.";
      lines.push(where);
      if (r?.outcome) lines.push(`Outcome: ${oneLine(r.outcome, 300)}`);
      else if (r?.whereItStood) lines.push(`Where it stood: ${oneLine(r.whereItStood, 300)}`);
      const ex = Array.isArray(r?.exchanges) ? r.exchanges.slice(-3) : [];
      if (ex.length > 0) lines.push(`Last exchanges, first lines:\n${ex.map((e) => `- ${oneLine(e, 140)}`).join("\n")}`);
    }
  }
  const active = (Array.isArray(answer?.active) ? answer.active : []).filter((t) => t && t.id !== cur?.id);
  const tail = active.length > 0 ? ["Other active topics of this project (id · title · status):"] : [];
  const rows = active.map((t) => `- ${t.id} · ${oneLine(t.title, TITLE_MAX)} · ${statusWord(t.status)}`);
  // add whole lines while they fit; a list that doesn't fit entirely ends with how many were left out
  let out = lines.join("\n");
  if (tail.length > 0) {
    let used = out;
    let kept = 0;
    const withHead = `${out}\n${tail[0]}`;
    if (byteLength(withHead) <= max) {
      used = withHead;
      for (const r of rows) {
        const reserve = kept + 1 < rows.length ? byteLength(`\n- … and ${rows.length} more`) : 0;
        if (byteLength(`${used}\n${r}`) + reserve > max) break;
        used = `${used}\n${r}`;
        kept++;
      }
      if (kept < rows.length) used = `${used}\n- … and ${rows.length - kept} more`;
    }
    out = used;
  }
  return clipBytes(out, max);
}

/**
 * @param {object} deps
 * @param {() => any} deps.engine          the topics engine (phase 3a) or null when this box has none: `{ lead, topicOfMessage, projectChatOf }`
 * @param {(body: any, tool: string) => Promise<{ error?: string, sessionId?: string, turnMessageId?: string, assistantMessageId?: string }>} deps.bind
 *        binds a tool call to the live running call and a project chat (agents.mjs `bindTopicCall`)
 * @param {(sessionId: string, opts?: any) => Promise<any[]>} deps.listMessages   opencode's message list, oldest first
 * @param {(messages: {id: string, at?: number, text: string}[]) => Map<string, string|null> | Promise<Map<string, string|null>>} deps.backgroundWhy  the founder test (`createFounderTest`)
 * @param {{ warn?: Function }} [deps.log]
 */
export function createTopicsLeadRoutes({ engine, bind, listMessages, backgroundWhy, log = console }) {
  const asText = (v) => (typeof v === "string" ? v.trim() : "");
  const relay = (r) => (r && typeof r === "object" ? r : { ok: false, error: "The topics engine gave no answer; try again" });

  /** Verify + bind, then run `step` with the bound call. */
  async function bound(op, body, step) {
    const eng = engine();
    if (!eng?.lead) return { ok: false, error: TOPICS_UNAVAILABLE };
    const b = await bind(body ?? {}, `topic_${op}`);
    if (b.error) return { ok: false, error: b.error };
    return step(eng, b);
  }

  async function start(body) {
    const title = asText(body?.title);
    const bad = titleProblem(title);
    if (bad) return { ok: false, error: bad };
    const given = body?.earlierMessages;
    let n = 0;
    if (given !== undefined && given !== null) {
      if (!Number.isInteger(given) || given < EARLIER_MIN || given > EARLIER_MAX) return { ok: false, error: `earlierMessages is a whole number from ${EARLIER_MIN} to ${EARLIER_MAX}; leave it out for no promotion.` };
      n = given;
    }
    return bound("start", body, async (eng, b) => {
      let messageIds = [];
      let found = true;
      if (n > 0) {
        const messages = await listMessages(b.sessionId, { limit: MESSAGES_READ });
        const picked = await pickEarlierPlainMessages({ messages, turnMessageId: b.turnMessageId, n, topicOf: (id) => eng.topicOfMessage(b.sessionId, id), backgroundWhy });
        messageIds = picked.ids;
        found = picked.found;
      }
      const r = relay(await eng.lead.start({ sessionId: b.sessionId, messageId: b.turnMessageId, title, messageIds }));
      if (r.ok === false) return { ok: false, error: r.error };
      const moved = messageIds.length;
      const promotion = n > 0 ? (moved === n ? ` ${moved} earlier message${moved === 1 ? "" : "s"} moved into it.` : ` You asked for ${n} earlier messages; only ${moved} plain-chat message${moved === 1 ? "" : "s"} existed${found ? "" : " in the part of the chat that could be read"}, so ${moved} moved.`) : "";
      return { ...r, ok: true, moved, promotion };
    });
  }

  async function suggest(body) {
    const topicId = asText(body?.topicId);
    if (!topicId) return { ok: false, error: "Say which topic: topicId is required." };
    return bound("suggest", body, async (eng, b) => relay(await eng.lead.suggest({ sessionId: b.sessionId, assistantMessageId: b.assistantMessageId, topicId })));
  }

  async function done(body) {
    const topicId = asText(body?.topicId);
    if (!topicId) return { ok: false, error: "Say which topic: topicId is required." };
    const conclusion = asText(body?.conclusion);
    if (!conclusion) return { ok: false, error: "A topic is closed with a conclusion: what was asked and what came of it, in a few plain sentences." };
    if (conclusion.length > CONCLUSION_MAX) return { ok: false, error: `The conclusion is ${conclusion.length} characters; the limit is ${CONCLUSION_MAX}. Shorten it.` };
    const kind = body?.kind;
    if (kind !== "done" && kind !== "stopped") return { ok: false, error: `kind is "done" (the work is finished) or "stopped" (the founder dropped it).` };
    return bound("done", body, async (eng, b) => relay(await eng.lead.done({ sessionId: b.sessionId, topicId, conclusion, kind })));
  }

  async function title(body) {
    const topicId = asText(body?.topicId);
    if (!topicId) return { ok: false, error: "Say which topic: topicId is required." };
    const t = asText(body?.title);
    const bad = titleProblem(t);
    if (bad) return { ok: false, error: bad };
    return bound("title", body, async (eng, b) => relay(await eng.lead.title({ sessionId: b.sessionId, topicId, title: t })));
  }

  const ops = { start, suggest, done, title };

  /** The newest user-role message of the chat: the message the coming reply answers. */
  async function messageBeingAnswered(sessionId) {
    const messages = await listMessages(sessionId, { limit: 30 });
    for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.info?.role === "user" && typeof m.info.id === "string") return m.info.id;
    }
    return null;
  }

  /**
   * The text for the first request of a reply. `{ status: "ok", text }` ("" outside a project chat, or with nothing to say);
   * `{ status: "unknown" }` when the engine could not answer (the plugin then reuses its last text).
   */
  async function turnContext(sessionId) {
    const eng = engine();
    if (!eng?.lead || typeof sessionId !== "string" || !sessionId) return { status: "ok", text: "" };
    if (!(await eng.projectChatOf(sessionId))) return { status: "ok", text: "" };
    const messageId = await messageBeingAnswered(sessionId);
    if (!messageId) return { status: "ok", text: "" };
    const r = await eng.lead.turnContext({ sessionId, messageId });
    if (r?.ok === false) {
      log.warn?.(`[topics] turn context unavailable: ${r.error}`);
      return { status: "unknown" };
    }
    // a message with no topic: show the founder's latest earlier messages that are in no topic, so a third round on one subject can be told
    let earlier = [];
    if (!r?.current) {
      try {
        const messages = await listMessages(sessionId, { limit: MESSAGES_READ });
        earlier = (await pickEarlierPlainMessages({ messages, turnMessageId: messageId, n: EARLIER_SHOWN, topicOf: (id) => eng.topicOfMessage(sessionId, id), backgroundWhy })).texts;
      } catch (e) {
        log.warn?.(`[topics] couldn't read the earlier messages for the topic line: ${e?.message ?? e}`); // the line is still useful without them
      }
    }
    return { status: "ok", text: renderTurnContext({ ...r, earlier }) };
  }

  return {
    /** `op` is one of start | suggest | done | title; an unknown one is a refusal naming the valid ones. */
    async handle(op, body) {
      const run = Object.hasOwn(ops, op) ? ops[op] : null;
      if (!run) return { ok: false, error: `Unknown topic operation "${op}"; the operations are start, suggest, done and title.` };
      return run(body);
    },
    turnContext,
  };
}
