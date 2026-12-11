// Pure helpers of the triage replay (scripts/background/triage-replay.mjs): which user messages in a history are background messages, the
// pick of a corpus, and the gate the replay's numbers must pass. No I/O here; the replay reads the stores read-only and feeds rows in.

const WEBHOOK_RE = /^\[Inbound webhook "/;
const PEER_RE = /^\[Message from peer agent session "/;
const PLUGIN_RE = /^\[MantaUI capability job\]/;

/**
 * What sent this user message, judged from its text alone (the live box records origins only from phase 1 on, so older history carries none).
 * A scheduled follow-up is recognised by its exact text: the stored job's prompt, with or without the routine memory preamble in front.
 * @param {string} text
 * @param {{ id: string, prompt: string, sessionID: string }[]} scheduleJobs
 * @param {string} sessionId
 * @returns {{ origin: "schedule"|"webhook"|"peer"|"plugin", sourceRef: string|null } | null}
 */
export function classifyBackgroundText(text, scheduleJobs, sessionId) {
  if (typeof text !== "string" || !text.trim()) return null;
  if (WEBHOOK_RE.test(text)) return { origin: "webhook", sourceRef: null };
  if (PEER_RE.test(text)) return { origin: "peer", sourceRef: null };
  if (PLUGIN_RE.test(text)) return { origin: "plugin", sourceRef: null };
  const t = text.trim();
  for (const job of scheduleJobs ?? []) {
    if (typeof job.prompt !== "string" || !job.prompt.trim()) continue;
    const p = job.prompt.trim();
    // a follow-up's chat may have been handed off since: a long prompt is its own evidence, a short one must be in the job's own chat
    if (job.sessionID !== sessionId && p.length < 60) continue;
    if (t === p || t.endsWith(`\n\n${p}`)) return { origin: "schedule", sourceRef: job.id };
  }
  return null;
}

/**
 * Pick up to `max` messages: every webhook / peer / plugin / tracker one first (the independent case), then scheduled ones round-robin over
 * their jobs (newest first within a job) so repeated identical check-ins of one job are represented, at least `minScheduled` of them when available.
 * @param {{ origin: string, sourceRef: string|null, at: number }[]} candidates
 */
export function pickCorpus(candidates, { max = 30, minScheduled = 10, capPerOrigin = { plugin: 8 } } = {}) {
  const sorted = [...candidates].sort((a, b) => b.at - a.at);
  const seen = {};
  // a source with a very long tail (plugin completions: hundreds) is capped so the other kinds are not crowded out
  const nonSched = sorted.filter((c) => c.origin !== "schedule" && (seen[c.origin] = (seen[c.origin] ?? 0) + 1) <= (capPerOrigin[c.origin] ?? Infinity));
  const sched = sorted.filter((c) => c.origin === "schedule");
  const wantSched = Math.min(sched.length, Math.max(minScheduled, max - nonSched.length));
  const chosenNon = nonSched.slice(0, Math.max(0, max - Math.min(wantSched, sched.length)));
  const byJob = new Map();
  for (const c of sched) byJob.set(c.sourceRef, [...(byJob.get(c.sourceRef) ?? []), c]);
  const chosenSched = [];
  const budget = max - chosenNon.length;
  for (let round = 0; chosenSched.length < budget; round++) {
    let added = false;
    for (const list of byJob.values()) {
      if (list[round] && chosenSched.length < budget) {
        chosenSched.push(list[round]);
        added = true;
      }
    }
    if (!added) break;
  }
  return [...chosenNon, ...chosenSched];
}

// Price weights of the plan, in units of one fresh input token: a cache write costs 1.25, a cache read 0.1, an output token 5.
export const PRICE_WEIGHTS = Object.freeze({ input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 });
export const priceOf = (t) => (t.input ?? 0) * PRICE_WEIGHTS.input + (t.cacheWrite ?? 0) * PRICE_WEIGHTS.cacheWrite + (t.cacheRead ?? 0) * PRICE_WEIGHTS.cacheRead + (t.output ?? 0) * PRICE_WEIGHTS.output;
/** The token split of one recorded assistant message (`info.tokens`: input, output, cache.read, cache.write). */
export const tokensOfMessage = (t) => ({ input: t?.input ?? 0, cacheRead: t?.cache?.read ?? 0, cacheWrite: t?.cache?.write ?? 0, output: t?.output ?? 0 });

const SOURCE_ORDER = ["webhook", "peer", "tracker", "schedule", "plugin"];
const interleave = (groups) => {
  const gs = groups.map((g) => [...g]).filter((g) => g.length);
  const out = [];
  while (gs.some((g) => g.length)) for (const g of gs) if (g.length) out.push(g.shift());
  return out;
};
/**
 * The messages a replay runs, in the order it runs them: the first `count` of the sources interleaved (the independent sources first, so each is
 * represented when the model-turn limit stops the run), then regrouped by source and put in TIME order within each, so the earlier outcomes of a
 * source exist when its next message is read.
 */
export function orderForReplay(corpus, { count = 20 } = {}) {
  const firstN = interleave(SOURCE_ORDER.map((o) => corpus.filter((c) => c.origin === o))).slice(0, count);
  return interleave(SOURCE_ORDER.map((o) => firstN.filter((c) => c.origin === o).sort((a, b) => a.at - b.at)));
}

const COULD_NOT_RE = /could(n't| not)|can't|cannot|unable to|no (shell|tool)|isn't available|not available in this session/i;
const sentences = (t) => String(t ?? "").split(/(?<=[.!?])\s+/).map((x) => x.replace(/[0-9a-f]{6,}|\d+/gi, "#").replace(/\s+/g, " ").trim().toLowerCase()).filter((x) => x.length >= 30);
/** A sentence (ids and numbers aside) told twice by the same source. */
export function repeatedFact(texts) {
  const seen = new Set();
  for (const t of texts) {
    const mine = new Set(sentences(t));
    for (const x of mine) if (seen.has(x)) return x;
    for (const x of mine) seen.add(x);
  }
  return null;
}

/**
 * The gate of round 2 of the owner review: one decision per message; no tell repeats a raw payload and none says a check could not run; one source's
 * run logs: at most 2 tells and no fact told twice; tells + asks at most 30% (6 of 20); the two peer messages keep their decisions (the independent
 * case); and the PRICE of a check-in at most 1/5 of the chat turn it replaces, on the rows marked `gated`.
 */
export function judgeReplay(rows, { ratio = 5, maxLoud = 0.3, peerQuiet = /Chat opened session to work on/, peerAsk = /ronda restore timing check/ } = {}) {
  const problems = [];
  for (const r of rows) {
    if (r.decisions !== 1) problems.push(`${r.id}: ${r.decisions} decisions (want exactly 1)`);
    const loud = r.action === "tell" || r.action === "ask";
    if (loud && r.text && r.payload && repeatsPayload(r.text, r.payload)) problems.push(`${r.id}: the ${r.action} repeats the raw payload`);
    if (loud && COULD_NOT_RE.test(r.text ?? "")) problems.push(`${r.id}: the ${r.action} says a check could not run`);
  }
  const byJob = new Map();
  for (const r of rows) if (r.origin === "schedule" && r.sourceRef) byJob.set(r.sourceRef, [...(byJob.get(r.sourceRef) ?? []), r]);
  for (const [job, list] of byJob) {
    const distinct = new Set(list.map((r) => r.payload.trim()));
    if (distinct.size === 1 && list.length > 1) {
      const loud = list.filter((r) => r.action === "tell" || r.action === "ask" || (r.action === "card" && r.news === true));
      // identical check-ins can differ in what they find; an identical message that was told to the founder every time is the failure we gate on
      if (loud.length === list.length) problems.push(`job ${job}: ${list.length} identical check-ins, every one reached the founder`);
    }
  }
  const bySource = new Map();
  for (const r of rows) if (r.origin === "webhook") bySource.set(r.sourceKey ?? r.sourceRef ?? "webhook", [...(bySource.get(r.sourceKey ?? r.sourceRef ?? "webhook") ?? []), r]);
  for (const [key, list] of bySource) {
    const tells = list.filter((r) => r.action === "tell");
    if (tells.length > 2) problems.push(`webhook source "${key}": ${tells.length} tells in ${list.length} firings (at most 2)`);
    const fact = repeatedFact(tells.map((r) => r.text));
    if (fact) problems.push(`webhook source "${key}": a fact is told more than once ("${fact.slice(0, 80)}")`);
  }
  const loudCount = rows.filter((r) => r.action === "tell" || r.action === "ask").length;
  // 6 of 20 at most; a run that stopped before 20 is held to the same share of what it ran
  const basis = Math.min(rows.length, 20);
  const limit = Math.floor(maxLoud * basis + 1e-9);
  if (loudCount > limit) problems.push(`${loudCount} tells + asks in ${rows.length} messages (at most ${limit} of ${basis})`);
  for (const [re, want] of [[peerQuiet, "quiet"], [peerAsk, "ask"]]) {
    const row = rows.find((r) => r.origin === "peer" && re.test(r.payload ?? ""));
    if (!row) problems.push(`the peer message ${re} was not run`);
    else if (row.action !== want) problems.push(`${row.id}: the peer message ${re} was ${row.action}, it stays ${want}`);
  }
  const gated = rows.filter((r) => r.gated);
  if (gated.length === 0) problems.push("no message has a measured price to gate on");
  if (gated.length > 0 && !gated.some((r) => r.mantaUi)) problems.push("none of the price-gated messages is from a MantaUI-project chat");
  for (const r of gated) {
    if (!Number.isFinite(r.triagePrice) || !Number.isFinite(r.chatPrice) || !(r.chatPrice > 0)) problems.push(`${r.id}: no price to compare`);
    else if (r.triagePrice * ratio > r.chatPrice) problems.push(`${r.id}: triage price ${Math.round(r.triagePrice)} is more than 1/${ratio} of the chat turn's ${Math.round(r.chatPrice)}`);
  }
  return { ok: problems.length === 0, problems, gated: gated.length };
}

/** Does `text` contain a long verbatim run of `payload`? (a note that pastes the message instead of saying it) */
export function repeatsPayload(text, payload, run = 80) {
  const t = String(text).replace(/\s+/g, " ");
  const p = String(payload).replace(/\s+/g, " ");
  if (p.length < run) return false;
  for (let i = 0; i + run <= p.length; i += 20) if (t.includes(p.slice(i, i + run))) return true;
  return false;
}
