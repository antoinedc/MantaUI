// Which KIND of work does the user keep handing to Dev? (docs/superpowers/specs/2026-11-28-research-layer.md US4, §6.5.)
//
//   counting    every accepted new task for Dev is labelled with its kind of work by ONE small model call that runs in the background after
//               the handoff has started (briefLabel.mjs); handoffs with the same label are one cluster. A failed call just means that handoff
//               isn't counted.
//   facts       `facts()` is what the weekly team check-up's fact sheet carries about those clusters: label, how many in the last 7 and 30
//               days, which agent handled them, a few short excerpts of the briefs (each one redacted by the secret scanner BEFORE it is clipped,
//               then checked by the outside-query check with the chat the task came from; an excerpt that can't be verified is left out, the counts
//               stay). Facts only: the Architect decides what, if anything, to
//               change (often nothing: Dev already owns the work). Nothing is ever offered to the user from here.
//   forgetting  a kind the user once dismissed ("Don't ask again", from the removed in-chat offer) stays in a separate set that the history
//               caps never touch: it is neither counted nor shown to the Architect.
//
// Everything outside (the store files, the model, the clock) is injected; the tests use fakes.

import { readFile } from "node:fs/promises";
import { createMutex, writeJsonAtomic } from "./jsonStore.mjs";
import { buildLabelPrompt, parseLabel, labelKey, validateLabel, EXISTING_LABELS_MAX } from "./briefLabel.mjs";

const DAY = 86_400_000;
export const ITEMS_MAX = 500;
export const CLUSTER_MAX_AGE_MS = 90 * DAY;
export const FACTS_MIN_COUNT = 2; // a kind seen at least this often in the last 30 days is "repeated" work
export const FACTS_CLUSTERS_MAX = 8;
export const FACTS_BRIEFS = 3;
export const EXCERPT_CHARS = 200;
const LABELS_FROM_CLUSTERS = 40;
const LABELS_FROM_SUPPRESSED = EXISTING_LABELS_MAX - LABELS_FROM_CLUSTERS;
const iso = (ms) => new Date(ms).toISOString();
const ms = (s) => (typeof s === "string" ? Date.parse(s) || 0 : 0);
const isStr = (v) => typeof v === "string" && v !== "";

/**
 * A JSON document on disk, written atomically. A file that was never written is `null` (a first use); one that exists but can't be read or
 * parsed THROWS — it must not read as empty, which would forget every dismissed kind. The engine then does nothing (see `loadBoth`).
 */
export function createClusterStore({ path }) {
  return {
    load: async () => {
      let text;
      try {
        text = await readFile(path, "utf-8");
      } catch (e) {
        if (e?.code === "ENOENT") return null;
        throw e;
      }
      return JSON.parse(text);
    },
    save: (doc) => writeJsonAtomic(path, `${JSON.stringify(doc)}\n`),
  };
}

// `offers` of the removed in-chat suggestion are not read: the next write drops them.
const normDoc = (d) => ({
  version: 1,
  items: Array.isArray(d?.items) ? d.items : [],
  clusters: d?.clusters && typeof d.clusters === "object" && !Array.isArray(d.clusters) ? d.clusters : {},
});
const normSupp = (d) => ({ version: 1, entries: Array.isArray(d?.entries) ? d.entries : [] });
const UNREADABLE = "STORE_UNREADABLE";

/**
 * @param {object} deps
 * @param {{load:()=>Promise<object|null>, save:(doc:object)=>Promise<void>}} deps.store            ~/.manta/agents/.suggestions.json (the file keeps its old name: the counts already in it stay)
 * @param {{load:()=>Promise<object|null>, save:(doc:object)=>Promise<void>}} deps.suppressStore    ~/.manta/agents/.suggestion-suppressions.json (never pruned; only read here)
 * @param {(a:{instruction:string, sessionId?:string})=>Promise<string>} deps.generate  one cheap one-shot call; "" on any failure
 * @param {(text:string, sessionId?:string)=>Promise<boolean>} [deps.screen]  the outside-query check on a label and on an excerpt (secrets, paths, e-mails, hosts): false or a throw rejects it
 * @param {(text:string, sessionId?:string)=>Promise<string|null>} [deps.redact]  the secret scanner's redaction of a brief; null or a throw = it couldn't run. Without it no excerpt is ever shown
 * @param {(ids:string[])=>Promise<Record<string,{title?:string,prompt?:string}>>} deps.readJobs  the job records (their raw brief leads the prompt)
 */
export function createHandoffClusters(deps) {
  const { store, suppressStore, generate, readJobs } = deps;
  const screen = deps.screen ?? (async () => true);
  const redact = deps.redact ?? (async () => null);
  /** The outside check on a piece of model-written text; unavailable = rejected (fail closed). */
  const screened = async (text, sessionId) => {
    try {
      return (await screen(text, sessionId)) === true;
    } catch {
      return false;
    }
  };
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console;
  const lock = createMutex(); // every read-modify-write of the store
  const queue = createMutex(); // counting is one handoff at a time: the labels offered to the model are then always current

  const loadDoc = async () => normDoc(await store.load());
  const loadSupp = async () => normSupp(await suppressStore.load());
  const isUnreadable = (e) => e?.code === UNREADABLE;
  let loggedUnreadable = false;
  /**
   * THE gate, the one rule: clusters work only while BOTH saved files can be read and parsed. If either can't, the feature does nothing (no
   * labelling, no facts) and logs one line. Every entry point reads through here, so a new path can't skip a store. (A dismissed kind is
   * remembered only in the dismissals file: reading a bad one as empty would count and show it again.)
   * @returns {Promise<{ doc: object, supp: object }>}
   */
  async function loadBoth() {
    try {
      const [doc, supp] = await Promise.all([loadDoc(), loadSupp()]);
      loggedUnreadable = false;
      return { doc, supp };
    } catch {
      if (!loggedUnreadable) {
        loggedUnreadable = true;
        log.warn?.("[handoff-clusters] a saved clusters file can't be read or parsed; clusters do nothing until it can");
      }
      throw Object.assign(new Error("the cluster files can't be read"), { code: UNREADABLE });
    }
  }

  // ---- counting ----

  /** The labels this box already uses, offered to the model so it reuses one when it fits: live clusters (most used first), then dismissed kinds. */
  function existingLabels(doc, supp) {
    const live = Object.values(doc.clusters)
      .sort((a, b) => b.count - a.count || ms(b.lastAt) - ms(a.lastAt))
      .slice(0, LABELS_FROM_CLUSTERS)
      .map((c) => c.label);
    const seen = new Set(live.map(labelKey));
    const suppressed = [...supp.entries]
      .reverse()
      .filter((e) => !seen.has(e.key))
      .slice(0, LABELS_FROM_SUPPRESSED)
      .map((e) => e.label);
    return [...live, ...suppressed];
  }

  function prune(doc, at) {
    if (doc.items.length > ITEMS_MAX) doc.items = doc.items.slice(doc.items.length - ITEMS_MAX);
    for (const [key, c] of Object.entries(doc.clusters)) {
      const live = doc.items.some((i) => i.key === key);
      if (!live && at - ms(c.lastAt) > CLUSTER_MAX_AGE_MS) delete doc.clusters[key];
    }
  }

  /**
   * An accepted new task for Dev. Returns at once with `{ pending }`, the promise of the background work (label → count); it never throws,
   * so a handoff is never delayed or failed by it.
   * @param {{ jobId:string, title:string, brief:string, project?:string, chat:string, agent?:string }} input
   */
  function noteHandoff(input) {
    const pending = queue.runExclusive(() => processHandoff(input)).catch((e) => {
      if (!isUnreadable(e)) log.warn?.(`[handoff-clusters] counting a handoff failed: ${e?.message ?? e}`); // an unreadable file was logged by the gate
    });
    return { pending };
  }

  async function processHandoff(input) {
    if (!isStr(input?.jobId) || !isStr(input?.title) || !isStr(input?.brief) || !isStr(input?.chat)) return;
    const { doc: doc0, supp: supp0 } = await loadBoth();
    const text = await generate({ instruction: buildLabelPrompt({ title: input.title, brief: input.brief, existing: existingLabels(doc0, supp0) }), sessionId: input.chat });
    const parsed = parseLabel(text);
    // A label is stored, so it may carry only generic words (never a name or a detail of the brief): validated here, then screened by
    // the outside-query check. A rejected label means this handoff isn't counted.
    const valid = parsed ? validateLabel(parsed, { texts: [input.title, input.brief] }) : { ok: false, reason: "unparseable" };
    if (valid.ok && !(await screened(valid.label, input.chat))) valid.ok = false;
    const label = valid.ok ? valid.label : null;
    const key = label ? labelKey(label) : "";
    if (!label || !key) {
      log.warn?.(`[handoff-clusters] a handoff's label was ${valid.ok ? "empty" : `rejected (${valid.reason ?? "screened"})`}; it isn't counted`);
      return;
    }
    const at = now();
    await lock.runExclusive(async () => {
      const { doc, supp } = await loadBoth();
      if (supp.entries.some((e) => e.key === key)) return; // dismissed: recorded nowhere
      if (doc.items.some((i) => i.jobId === input.jobId)) return; // a replayed note
      doc.items.push({ jobId: input.jobId, at: iso(at), project: String(input.project ?? ""), chat: input.chat, agent: isStr(input.agent) ? input.agent : "dev", key, label });
      const c = (doc.clusters[key] ??= { label, count: 0, firstAt: iso(at), lastAt: iso(at) });
      c.count += 1;
      c.lastAt = iso(at);
      prune(doc, at);
      await store.save(doc);
    });
  }

  /**
   * A short excerpt of the brief the lead wrote (a job's prompt is that brief, then the blocks the server appends after a `---` line), or ""
   * when it can't be shown. The raw text is private until proven otherwise: the whole head is redacted by the secret scanner BEFORE it is
   * clipped (a value that straddles the clip is found whole, not left as an unrecognisable piece), then the clipped result is checked by
   * the outside-query check with the chat the task came from. A scanner or check that can't answer leaves the excerpt out.
   */
  async function excerptOf(prompt, chat) {
    const head = String(prompt ?? "").split(/\n\s*---\s*\n/)[0].replace(/\s+/g, " ").trim();
    if (!head) return "";
    let redacted;
    try {
      redacted = await redact(head, chat);
    } catch {
      return "";
    }
    if (typeof redacted !== "string") return "";
    const excerpt = redacted.slice(0, EXCERPT_CHARS).trim();
    return excerpt && (await screened(excerpt, chat)) ? excerpt : "";
  }

  // ---- facts for the team check-up ----

  /**
   * The repeated kinds of work, for the check-up's fact sheet: every kind seen at least `FACTS_MIN_COUNT` times in the last 30 days, most
   * frequent first, as `{ label, last7, last30, agents, briefs }` (`briefs`: short excerpts of the newest briefs, from the job records; a
   * record that is gone leaves its excerpt out). A dismissed kind is left out. Throws when a saved file can't be read; the caller leaves
   * this fact out of the sheet, as it does any source that fails.
   */
  async function facts() {
    const { doc, supp } = await loadBoth();
    const at = now();
    const dismissed = new Set(supp.entries.map((e) => e.key));
    const groups = new Map();
    for (const it of doc.items) {
      if (dismissed.has(it.key) || at - ms(it.at) > 30 * DAY || ms(it.at) > at) continue;
      const g = groups.get(it.key) ?? { label: doc.clusters[it.key]?.label ?? it.label, items: [] };
      g.items.push(it);
      groups.set(it.key, g);
    }
    const repeated = [...groups.values()]
      .filter((g) => g.items.length >= FACTS_MIN_COUNT)
      .sort((a, b) => b.items.length - a.items.length || ms(b.items.at(-1).at) - ms(a.items.at(-1).at))
      .slice(0, FACTS_CLUSTERS_MAX);
    const newest = repeated.map((g) => g.items.slice(-FACTS_BRIEFS));
    let jobs = {};
    try {
      jobs = (await readJobs([...new Set(newest.flat().map((i) => i.jobId))])) ?? {};
    } catch (e) {
      log.warn?.(`[handoff-clusters] couldn't read the job records for the excerpts: ${e?.message ?? e}`);
    }
    return Promise.all(repeated.map(async (g, n) => ({
      label: g.label,
      last7: g.items.filter((i) => at - ms(i.at) <= 7 * DAY).length,
      last30: g.items.length,
      agents: [...new Set(g.items.map((i) => (isStr(i.agent) ? i.agent : "dev")))].sort(),
      briefs: (await Promise.all(newest[n].map((i) => excerptOf(jobs[i.jobId]?.prompt, i.chat)))).filter(Boolean),
    })));
  }

  /** Resolves when every handoff noted so far has been counted (tests, and a clean shutdown). */
  const idle = () => queue.runExclusive(async () => {});

  return { noteHandoff, facts, idle };
}
