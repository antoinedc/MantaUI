// modelPass.mjs — the bounded model pass of the sorting plan (consolidated work, spec §7.6 and the stage-2 brief §D). It reads one conversation's
// human messages and the candidate groups the records gave, and answers which messages belong together. Everything it may spend is capped HERE, in
// code (a long title or sentence is cut to its limit rather than refused: a model counts characters badly; the shape and the number of topics are what is validated) (a change to the prompt below is a change to what a plan says: bump PLANNER_VERSION in unitPlan.mjs with it): the caps are exported constants, enforced before a call is made, and a unit that would not fit takes the deterministic result instead.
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
        required: ["title", "messageIds"],
        properties: {
          title: { type: "string", minLength: 1 },
          messageIds: { type: "array", minItems: 1, maxItems: MODEL_CAPS.messagesPerCall, items: { type: "string", maxLength: 12 } },
          whereItStood: { type: "string" },
          conclusionOrNull: { type: ["string", "null"] },
        },
      },
    },
    plainChat: { type: "array", maxItems: MODEL_CAPS.messagesPerCall, items: { type: "string", maxLength: 12 } },
  },
});

/** The text of one call for one window of a conversation. `groups` are the candidate groups that touch the window. */
export function buildPrompt({ title, window, groups, backgroundCount }) {
  const lines = window.map((m, i) => `[m${i + 1}${m.origin ? ` ${m.origin}` : ""}] ${m.text.replace(/\s+/g, " ").trim()}${m.answer ? `\n    answer: ${m.answer.replace(/\s+/g, " ").trim()}` : ""}`);
  const gl = groups.map((g, i) => `G${i + 1}: ${[g.requests?.length ? `requests: ${g.requests.join(" | ")}` : "", g.jobs?.length ? `jobs: ${g.jobs.join(" | ")}` : "", g.branches?.length ? `branches: ${g.branches.join(", ")}` : "", `messages: ${g.messageNumbers.map((n) => `m${n}`).join(",")}`].filter(Boolean).join("; ")}`);
  return [
    "You sort the messages of one conversation into topics. A topic is one whole piece of work or one subject, from the first ask to its end: it usually spans many messages and hours or days. Prefer few, large topics: roughly one per ten messages, never one per step.",
    "Follow-ups, fixes, retries, reviews, status questions and \"keep going\" belong to the work they continue; so do the check-ins of one job and the messages about its results. A message that starts nothing worth tracking (a greeting, a one-off question) goes in plainChat.",
    `Conversation title: ${title || "(none)"}`,
    `Messages typed by a person, oldest first (each cut; the first line of the answer follows it):`,
    ...lines,
    gl.length ? `Groups the records suggest (hints: merge or split them as the messages say):\n${gl.join("\n")}` : "No record groups these messages.",
    backgroundCount ? `${backgroundCount} other message(s) came from schedules or other programs; they are not listed and start no topic.` : "",
    `Answer with JSON only, no other text: {"topics":[{"title":"<=${TITLE_MAX} characters, plain words describing the work","messageIds":["m1","m2"],"whereItStood":"one sentence on where it stood at the last message","conclusionOrNull":"one sentence if it ended, else null"}],"plainChat":["m9"]}`,
    `At most ${MAX_TOPICS_PER_CALL} topics. Use only the ids shown (m1, m2, …). A message goes in one topic or in plainChat, never both. Never use a title like "New session".`,
  ].filter(Boolean).join("\n");
}

/**
 * Parse the writer's reply: JSON, possibly fenced or with a sentence around it. Returns the validated object, or null when it is not one;
 * `why` (an object the caller passes) receives the reason, so a failed unit can say what was wrong with the answer.
 */
export function parseAnswer(raw, why = {}) {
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
  if (validateAnswer(obj)) return obj;
  const err = validateAnswer.errors?.[0];
  why.reason = `${err?.instancePath || "answer"} ${err?.message ?? "invalid"}`.slice(0, 120);
  return null;
}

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
    if (messageIds.length) topics.push({ title: clipTitle(t.title, TITLE_MAX), messageIds, whereItStood: clipTitle(t.whereItStood ?? "", FIELD_MAX), conclusion: t.conclusionOrNull ? clipTitle(t.conclusionOrNull, FIELD_MAX) : null });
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
 *   caps?: typeof MODEL_CAPS, now?: () => number, initial?: { calls: number, inTokens: number, outTokens: number }, log?: (...a: any[]) => void }} deps
 */
export function createModelPass({ resolveWriter, generate, budget = null, ledger, caps = MODEL_CAPS, now = Date.now, initial, log = () => {} }) {
  const run = { calls: initial?.calls ?? 0, inTokens: initial?.inTokens ?? 0, outTokens: initial?.outTokens ?? 0 };
  let active = 0;
  const waiting = [];
  const acquire = () => (active < caps.concurrency ? (active++, Promise.resolve()) : new Promise((res) => waiting.push(res)));
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  /** One call (and its one retry on an invalid answer). Throws nothing; `{ok:false, reason}` instead. */
  async function callWindow(prompt, window, model, signal) {
    let reason = "model failed";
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
      await budget?.record?.({ workType: TOPIC_WORK_TYPE, model, usage: { input: inTokens, output: outTokens }, inLedger: false });
      if (signal?.aborted) return { ok: false, reason: "stopped" };
      if (!text) continue;
      if (outTokens > caps.outputTokensPerCall) {
        reason = "model failed: answer over the output limit";
        continue;
      }
      const why = {};
      const answer = parseAnswer(text, why);
      if (answer) return { ok: true, ...resolveAnswer(answer, window) };
      reason = `model failed: invalid answer (${why.reason})`;
    }
    return { ok: false, reason };
  }

  return {
    usage: () => ({ ...run }),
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
      const gate = budget ? await budget.check({ workType: TOPIC_WORK_TYPE, model }) : { ok: true };
      if (!gate?.ok) return fail("background budget");
      const { windows, earlier } = splitWindows(messages, caps);
      const prompts = windows.map((w) => {
        const ids = new Set(w.map((m) => m.id));
        const nums = new Map(w.map((m, i) => [m.id, i + 1]));
        const touching = groups
          .map((g) => ({ ...g, messageNumbers: g.messageIds.filter((id) => ids.has(id)).map((id) => nums.get(id)).sort((a, b) => a - b) }))
          .filter((g) => g.messageNumbers.length);
        return buildPrompt({ title, window: w, groups: touching, backgroundCount });
      });
      // the whole unit must fit: nothing is called for a unit that would be cut off half way by a cap
      const needIn = prompts.reduce((n, p) => n + estimateTokens(p), 0);
      const day = ledger.usage(dayOf(now())).calls;
      if (run.calls + prompts.length > caps.callsPerRun) return fail("cost cap: calls per run");
      if (day + prompts.length > caps.callsPerDay) return fail("cost cap: calls per day");
      if (run.inTokens + needIn > caps.inputTokensPerRun) return fail("cost cap: input tokens per run");
      if (run.outTokens >= caps.outputTokensPerRun) return fail("cost cap: output tokens per run");
      const results = new Array(prompts.length);
      let failed = null;
      await Promise.all(
        prompts.map(async (p, i) => {
          await acquire();
          try {
            if (failed || signal?.aborted) return;
            results[i] = await callWindow(p, windows[i], model, signal);
            if (!results[i].ok) failed = results[i].reason;
          } finally {
            release();
          }
        }),
      );
      if (failed || signal?.aborted) return fail(failed ?? "stopped");
      // the same title in two windows is one topic
      const byTitle = new Map();
      const plainChat = [];
      for (const r of results) {
        plainChat.push(...r.plainChat);
        for (const t of r.topics) {
          const key = t.title.toLowerCase();
          const have = byTitle.get(key);
          if (have) {
            have.messageIds.push(...t.messageIds);
            have.whereItStood = t.whereItStood || have.whereItStood;
            have.conclusion = t.conclusion ?? have.conclusion;
          } else byTitle.set(key, { ...t, messageIds: [...t.messageIds] });
        }
      }
      return { ok: true, topics: [...byTitle.values()], plainChat, earlier: earlier.map((m) => m.id), windows: windows.length, usage: spent() };
    },
  };
}
