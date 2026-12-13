// modelPass.mjs — the bounded model pass of the sorting plan (consolidated work, spec §7.6 and the stage-2 brief §D). It reads one conversation's
// human messages and the candidate groups the records gave, and answers which messages belong together. Everything it may spend is capped HERE, in
// code (a long title or sentence is cut to its limit rather than refused: a model counts characters badly; the shape and the number of topics are what is validated) (a change to the prompt below, or to how its answer is read, changes what an answer means: bump ANSWER_VERSION in unitPlan.mjs with it): the caps are exported constants, enforced before a call is made, and a unit that would not fit waits (it is never planned from the records alone).
//
// The writer is the Summary model through the hidden-session one-shot (`generateTextStrict`); the box's background-work setting is asked first
// (batch work). The writer has no output-length setting, so the 2,000-token output limit is checked on the answer: a longer one is refused and
// counted as a failed call.
import Ajv from "ajv";
import { clipTitle } from "./titles.mjs";

export const MODEL_CAPS = Object.freeze({
  messagesPerCall: 60,
  windowsPerUnit: 6,
  outputTokensPerCall: 2000,
  callsPerRun: 80,
  inputTokensPerRun: 500_000,
  outputTokensPerRun: 100_000,
  callsPerDay: 100,
  concurrency: 2,
  timeoutMs: 90_000,
  invalidRetries: 1,
});
/** The work type the box's background budget books these calls as (batch work). */
export const TOPIC_WORK_TYPE = "topic-sorting";
export const MAX_TOPICS_PER_CALL = 12;
export const TITLE_MAX = 80;
const FIELD_MAX = 400;
/** The keys an answer entry may carry; any other key inside an entry is dropped before the answer is checked (`readEntries`). */
const ENTRY_KEYS = new Set(["title", "continues", "messageIds", "whereItStood", "conclusionOrNull"]);

/** A token is about four bytes; the same estimate everywhere so the report and the caps agree. */
export const estimateTokens = (text) => Math.ceil(Buffer.byteLength(String(text ?? ""), "utf8") / 4);
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

const ajv = new Ajv({ allErrors: false, strict: true });
const validateAnswer = ajv.compile({
  type: "object",
  additionalProperties: false,
  required: ["topics", "plainChat"],
  properties: {
    topics: {
      type: "array",
      maxItems: MAX_TOPICS_PER_CALL,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["messageIds"],
        // a new topic names itself (`title`); a message of a later window may instead continue one found in an earlier window (`continues`: "T3")
        oneOf: [{ required: ["title"], properties: { title: true } }, { required: ["continues"], properties: { continues: true } }],
        properties: {
          title: { type: "string", minLength: 1 },
          continues: { type: "string", pattern: "^T[0-9]{1,3}$" },
          messageIds: { type: "array", minItems: 1, maxItems: MODEL_CAPS.messagesPerCall, items: { type: "string", maxLength: 12 } },
          whereItStood: { type: "string" },
          conclusionOrNull: { type: ["string", "null"] },
        },
      },
    },
    plainChat: { type: "array", maxItems: MODEL_CAPS.messagesPerCall, items: { type: "string", maxLength: 12 } },
  },
});

/** Only this many of the topics found so far are listed to a later window (the most recently touched; their numbers never change). */
export const TOPICS_SHOWN_MAX = 40;
/** What the list of earlier topics may add to one prompt, in tokens (every line is cut): the unit's cap check keeps room for it. */
export const TOPIC_LIST_TOKENS_MAX = TOPICS_SHOWN_MAX * 56 + 150;
const LINE_TITLE_MAX = 80;
const LINE_STOOD_MAX = 110;

/** The earlier topics as the next window sees them: `T<n>: <title> — <where it stood>`, the most recently touched `TOPICS_SHOWN_MAX`, in number order. */
export function topicListLines(found) {
  const touched = found.map((t, i) => ({ t, n: i + 1 })).sort((a, b) => b.t.touchedAt - a.t.touchedAt || b.n - a.n).slice(0, TOPICS_SHOWN_MAX).sort((a, b) => a.n - b.n);
  return touched.map(({ t, n }) => `T${n}: ${clipTitle(t.title, LINE_TITLE_MAX)}${t.whereItStood ? ` — ${clipTitle(t.whereItStood, LINE_STOOD_MAX)}` : ""}${t.conclusion ? " (had ended)" : ""}`);
}

/** How many topics a window of `n` messages should come to: about one per ten, at most one per six (the prompt says so; an answer is not refused for it). */
export const targetTopics = (n) => {
  const lo = Math.max(1, Math.round(n / 10));
  return [lo, Math.max(lo, Math.ceil(n / 6))];
};

/** The text of one call for one window of a conversation. `groups` are the candidate groups that touch the window; `found` the topics earlier windows made. */
export function buildPrompt({ title, window, groups, backgroundCount, found = [] }) {
  const lines = window.map((m, i) => `[m${i + 1}${m.origin ? ` ${m.origin}` : ""}] ${m.text.replace(/\s+/g, " ").trim()}${m.answer ? `\n    answer: ${m.answer.replace(/\s+/g, " ").trim()}` : ""}`);
  const gl = groups.map((g, i) => `G${i + 1}: ${[g.requests?.length ? `requests: ${g.requests.join(" | ")}` : "", g.jobs?.length ? `jobs: ${g.jobs.join(" | ")}` : "", g.branches?.length ? `branches: ${g.branches.join(", ")}` : "", `messages: ${g.messageNumbers.map((n) => `m${n}`).join(",")}`].filter(Boolean).join("; ")}`);
  return [
    "You sort the messages of one conversation into topics. A topic is one whole piece of work or one subject, from the first ask to its end: it usually spans many messages and hours or days. Prefer few, large topics: roughly one per ten messages, never one per step.",
    `This window has ${window.length} messages: aim for about ${targetTopics(window.length).join("–")} ${found.length ? "new " : ""}topics for it, no more. A subject that comes back later in the window is still the same topic.`,
    "Follow-ups, fixes, retries, checks, status questions and \"keep going\" belong to the work they continue; so do the check-ins of one job and the messages about its results. A message that starts nothing worth tracking (a greeting, a one-off question) goes in plainChat.",
    `Conversation title: ${title || "(none)"}`,
    found.length ? `Topics already found in the earlier messages of this conversation (T1, T2, …). A message that carries on one of them goes in it with "continues"; open a new topic only for work none of them covers:\n${topicListLines(found).join("\n")}` : "",
    `Messages typed by a person, oldest first (each cut; the first line of the answer follows it):`,
    ...lines,
    gl.length ? `Groups the records suggest (hints: merge or split them as the messages say):\n${gl.join("\n")}` : "No record groups these messages.",
    backgroundCount ? `${backgroundCount} other message(s) came from schedules or other programs; they are not listed and start no topic.` : "",
    `Answer with JSON only, no other text: {"topics":[{"title":"<=${TITLE_MAX} characters, plain words describing the work","messageIds":["m1","m2"],"whereItStood":"one sentence on where it stood at the last message","conclusionOrNull":"one sentence if it had ended by the last message shown, else null"}${found.length ? `,{"continues":"T2","messageIds":["m3"],"whereItStood":"…","conclusionOrNull":null}` : ""}],"plainChat":["m9"]}`,
    `At most ${MAX_TOPICS_PER_CALL} entries.${found.length ? ' An entry has either a "title" (a new topic) or "continues" (one of the T numbers above), never both.' : ""} Use only the ids shown (m1, m2, …). A message goes in one entry or in plainChat, never both. Never use a title like "New session".`,
  ].filter(Boolean).join("\n");
}

/**
 * Keep what an answer's entries mean and drop what they don't: a key inside an entry that is not one of `ENTRY_KEYS` is removed (its name goes to
 * `dropped`), and an entry that names both a `title` and `continues` is read as `continues` when that T number is one of the `knownTopics` listed, else as
 * `title`. Everything else is left for the strict check: ids, at least one message, the 12-topic limit, the `continues` range. Returns the answer unchanged
 * when it has no `topics` array of objects (the check then refuses it for what it is).
 */
function readEntries(obj, knownTopics, dropped) {
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.topics)) return obj;
  const topics = obj.topics.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const kept = {};
    for (const [k, v] of Object.entries(entry)) {
      if (ENTRY_KEYS.has(k)) kept[k] = v;
      else dropped.push(k);
    }
    if (kept.title !== undefined && kept.continues !== undefined) {
      const n = typeof kept.continues === "string" && /^T[0-9]{1,3}$/.test(kept.continues) ? Number(kept.continues.slice(1)) : 0;
      if (n >= 1 && n <= knownTopics) delete kept.title;
      else delete kept.continues;
    }
    return kept;
  });
  return { ...obj, topics };
}

/**
 * Parse the writer's reply: JSON, possibly fenced or with a sentence around it. Returns the validated object, or null when it is not one;
 * `why` (an object the caller passes) receives the reason, so a failed unit can say what was wrong with the answer, and `dropped` (the names of the keys
 * removed from entries). `knownTopics` is how many topics earlier
 * windows found: a `continues` outside T1..T<knownTopics> is an invalid answer.
 */
export function parseAnswer(raw, why = {}, knownTopics = 0) {
  let t = String(raw ?? "").trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  if (fence) t = fence[1];
  else if (!t.startsWith("{")) {
    const at = t.indexOf("{");
    const end = t.lastIndexOf("}");
    if (at >= 0 && end > at) t = t.slice(at, end + 1);
  }
  let obj;
  try {
    obj = JSON.parse(t);
  } catch (e) {
    why.reason = `not JSON (${String(e?.message ?? e).slice(0, 60)})`;
    return null;
  }
  const dropped = [];
  obj = readEntries(obj, knownTopics, dropped);
  why.dropped = dropped;
  if (validateAnswer(obj)) {
    const bad = obj.topics.find((t) => t.continues !== undefined && !(Number(t.continues.slice(1)) >= 1 && Number(t.continues.slice(1)) <= knownTopics));
    if (!bad) return obj;
    why.reason = `${bad.continues} is not one of the topics listed`;
    return null;
  }
  const err = validateAnswer.errors?.[0];
  // name the exact offending key of a refused extra property: the retry tells the writer which one it was
  const key = err?.keyword === "additionalProperties" && err.params?.additionalProperty !== undefined ? ` (the key "${String(err.params.additionalProperty).slice(0, 40)}")` : "";
  why.reason = `${err?.instancePath || "answer"} ${err?.message ?? "invalid"}${key}`.slice(0, 160);
  return null;
}

/** The call's prompt again, with one line saying why the previous answer was refused (the retry within a call; the first call of a window is unchanged). */
export const retryPrompt = (prompt, reason) => `${prompt}\nYour previous answer was refused: ${reason}. Answer again in exactly the format above, with at most ${MAX_TOPICS_PER_CALL} entries.`;

/** An answer's ids mapped back to real message ids; unknown ids dropped; a message in two topics stays in the first. */
export function resolveAnswer(answer, window) {
  const idOf = new Map(window.map((m, i) => [`m${i + 1}`, m.id]));
  const taken = new Set();
  const topics = [];
  for (const t of answer.topics) {
    const messageIds = [];
    for (const n of t.messageIds) {
      const id = idOf.get(n);
      if (id && !taken.has(id)) {
        taken.add(id);
        messageIds.push(id);
      }
    }
    if (messageIds.length) {
      const body = { messageIds, whereItStood: clipTitle(t.whereItStood ?? "", FIELD_MAX), conclusion: t.conclusionOrNull ? clipTitle(t.conclusionOrNull, FIELD_MAX) : null };
      topics.push(t.continues ? { continues: Number(t.continues.slice(1)) - 1, ...body } : { title: clipTitle(t.title, TITLE_MAX), ...body });
    }
  }
  const plainChat = [];
  for (const n of answer.plainChat) {
    const id = idOf.get(n);
    if (id && !taken.has(id)) {
      taken.add(id);
      plainChat.push(id);
    }
  }
  // a message the answer did not mention is plain chat: nothing is invented for it
  for (const m of window) if (!taken.has(m.id)) plainChat.push(m.id);
  return { topics, plainChat };
}

/** Windows of a unit's messages for the model: the newest `windowsPerUnit × messagesPerCall`, oldest first in windows of `messagesPerCall`; the rest is "earlier". */
export function splitWindows(messages, caps = MODEL_CAPS) {
  const max = caps.windowsPerUnit * caps.messagesPerCall;
  const earlier = messages.length > max ? messages.slice(0, messages.length - max) : [];
  const rest = messages.slice(earlier.length);
  const windows = [];
  for (let i = 0; i < rest.length; i += caps.messagesPerCall) windows.push(rest.slice(i, i + caps.messagesPerCall));
  return { windows, earlier };
}

/**
 * One pass per run. `resolveWriter()` → `{providerID, modelID}` or null; `generate({instruction, model, signal})` → text (throws on a refusal);
 * `budget` is the box's background budget (`check`, `record`); `ledger` keeps the per-day count across runs.
 *
 * @param {{ resolveWriter: () => Promise<{providerID: string, modelID: string}|null>, generate: Function,
 *   budget?: { check: Function, record: Function }|null, ledger: { usage: (day: string) => {calls: number}, add: (day: string, u: object) => void },
 *   caps?: typeof MODEL_CAPS, now?: () => number, initial?: { calls: number, inTokens: number, outTokens: number }, log?: (...a: any[]) => void,
 *   resort?: boolean }} deps  `resort`: this pass belongs to a re-sort run; the budget is told so (wiring.mjs `createTopicBudgetGate` decides what that changes)
 */
export function createModelPass({ resolveWriter, generate, budget = null, ledger, caps = MODEL_CAPS, now = Date.now, initial, log = () => {}, resort = false }) {
  const run = { calls: initial?.calls ?? 0, inTokens: initial?.inTokens ?? 0, outTokens: initial?.outTokens ?? 0 };
  let active = 0;
  const waiting = [];
  const acquire = () => (active < caps.concurrency ? (active++, Promise.resolve()) : new Promise((res) => waiting.push(res)));
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  const dropped = new Map();
  /** The keys removed from answer entries, counted by name; each name is logged the first time this pass sees it. */
  const noteDropped = (names = []) => {
    for (const k of names) {
      if (!dropped.has(k)) log(`[topics] an answer entry carried a key outside the format and it was dropped: "${k}"`);
      dropped.set(k, (dropped.get(k) ?? 0) + 1);
    }
  };

  /** One call (and its one retry on an invalid answer). Throws nothing; `{ok:false, reason}` instead. */
  async function callWindow(basePrompt, window, model, signal, knownTopics, over = null) {
    let reason = "model failed";
    let prompt = basePrompt;
    for (let attempt = 0; attempt <= caps.invalidRetries; attempt++) {
      if (signal?.aborted) return { ok: false, reason: "stopped" };
      const inTokens = estimateTokens(prompt);
      if (run.calls >= caps.callsPerRun || run.inTokens + inTokens > caps.inputTokensPerRun || run.outTokens >= caps.outputTokensPerRun) return { ok: false, reason: "cost cap" };
      run.calls++;
      run.inTokens += inTokens;
      let text = "";
      let outTokens = 0;
      try {
        text = await generate({ instruction: prompt, model: { providerID: model.providerID, modelID: model.modelID }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(caps.timeoutMs)]) : AbortSignal.timeout(caps.timeoutMs) });
        outTokens = estimateTokens(text);
      } catch (e) {
        reason = `model failed: ${String(e?.message ?? e).slice(0, 120)}`;
      }
      run.outTokens += outTokens;
      ledger.add(dayOf(now()), { calls: 1, inTokens, outTokens });
      await budget?.record?.({ workType: TOPIC_WORK_TYPE, model, usage: { input: inTokens, output: outTokens }, inLedger: false, ...(over ? { over } : {}) });
      if (signal?.aborted) return { ok: false, reason: "stopped" };
      if (!text) continue;
      if (outTokens > caps.outputTokensPerCall) {
        reason = "model failed: answer over the output limit";
        prompt = retryPrompt(basePrompt, `it was longer than the output limit of ${caps.outputTokensPerCall} tokens`);
        continue;
      }
      const why = {};
      const answer = parseAnswer(text, why, knownTopics);
      noteDropped(why.dropped);
      if (answer) return { ok: true, ...resolveAnswer(answer, window) };
      reason = `model failed: invalid answer (${why.reason})`;
      prompt = retryPrompt(basePrompt, why.reason);
    }
    return { ok: false, reason };
  }

  return {
    usage: () => ({ ...run }),
    /** `{ <key name>: count }` of the keys dropped from answer entries so far. */
    droppedKeys: () => Object.fromEntries(dropped),
    /**
     * @param {{ title: string, messages: { id: string, text: string, answer?: string, origin?: string }[],
     *   groups: { requests?: string[], jobs?: string[], branches?: string[], messageIds: string[] }[], backgroundCount?: number, signal?: AbortSignal }} unit
     * @returns {Promise<{ ok: true, topics: object[], plainChat: string[], earlier: string[], windows: number, usage: object } | { ok: false, reason: string, usage: object }>}
     */
    async runUnit({ title, messages, groups, backgroundCount = 0, signal }) {
      const before = { ...run };
      const spent = () => ({ calls: run.calls - before.calls, inTokens: run.inTokens - before.inTokens, outTokens: run.outTokens - before.outTokens });
      const fail = (reason) => ({ ok: false, reason, usage: spent() });
      let model;
      try {
        model = await resolveWriter();
      } catch (e) {
        log("[topics] the writer couldn't be resolved:", e?.message ?? e);
        model = null;
      }
      if (!model) return fail("no writer");
      const gate = budget ? await budget.check({ workType: TOPIC_WORK_TYPE, model, resort }) : { ok: true };
      if (!gate?.ok) return fail(`background budget${gate?.reason ? `: ${gate.reason}` : ""}`);
      const { windows, earlier } = splitWindows(messages, caps);
      const promptOf = (i, found) => {
        const w = windows[i];
        const ids = new Set(w.map((m) => m.id));
        const nums = new Map(w.map((m, k) => [m.id, k + 1]));
        const touching = groups
          .map((g) => ({ ...g, messageNumbers: g.messageIds.filter((id) => ids.has(id)).map((id) => nums.get(id)).sort((a, b) => a - b) }))
          .filter((g) => g.messageNumbers.length);
        return buildPrompt({ title, window: w, groups: touching, backgroundCount, found });
      };
      // the whole unit must fit: nothing is called for a unit that would be cut off half way by a cap. A later window also carries the list of the topics
      // found so far, which is not known yet: its largest size is reserved.
      const needIn = windows.reduce((n, _w, i) => n + estimateTokens(promptOf(i, [])) + (i > 0 ? TOPIC_LIST_TOKENS_MAX : 0), 0);
      const day = ledger.usage(dayOf(now())).calls;
      if (run.calls + windows.length > caps.callsPerRun) return fail("cost cap: calls per run");
      if (day + windows.length > caps.callsPerDay) return fail("cost cap: calls per day");
      if (run.inTokens + needIn > caps.inputTokensPerRun) return fail("cost cap: input tokens per run");
      if (run.outTokens >= caps.outputTokensPerRun) return fail("cost cap: output tokens per run");
      // The windows are read in order, oldest first: each one is shown the topics the earlier ones found and may carry them on (a piece of work that
      // crosses a window boundary stays one topic). Numbers are positions in `found`, so they never change.
      const found = [];
      const plainChat = [];
      let seq = 0; // recency of a topic's last touch, for the list a later window is shown
      for (let i = 0; i < windows.length; i++) {
        await acquire();
        let r;
        try {
          if (signal?.aborted) return fail("stopped");
          r = await callWindow(promptOf(i, found), windows[i], model, signal, found.length, gate.overridden ?? null);
        } finally {
          release();
        }
        if (!r.ok) return fail(r.reason);
        plainChat.push(...r.plainChat);
        for (const t of r.topics) {
          if (t.continues !== undefined) {
            const have = found[t.continues];
            have.messageIds.push(...t.messageIds);
            have.whereItStood = t.whereItStood || have.whereItStood;
            have.conclusion = t.conclusion; // the latest window's word on whether it had ended
            have.touchedAt = ++seq;
          } else found.push({ title: t.title, messageIds: [...t.messageIds], whereItStood: t.whereItStood, conclusion: t.conclusion, touchedAt: ++seq });
        }
      }
      if (signal?.aborted) return fail("stopped");
      return { ok: true, topics: found.map(({ touchedAt, ...t }) => t), plainChat, earlier: earlier.map((m) => m.id), windows: windows.length, usage: spent() };
    },
  };
}
