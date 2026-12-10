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

/** The gate of the brief: one decision per message, no raw payload repeated, no-change check-ins stay quiet, tokens at most a fifth of the chat turn. */
export function judgeReplay(rows, { ratio = 5 } = {}) {
  const problems = [];
  for (const r of rows) {
    if (r.decisions !== 1) problems.push(`${r.id}: ${r.decisions} decisions (want exactly 1)`);
    if ((r.action === "tell" || r.action === "ask") && r.text && r.payload && repeatsPayload(r.text, r.payload)) problems.push(`${r.id}: the ${r.action} repeats the raw payload`);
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
  const measured = rows.filter((r) => Number.isFinite(r.triageTokens) && Number.isFinite(r.chatTurnTokens) && r.chatTurnTokens > 0);
  for (const r of measured) if (r.triageTokens * ratio > r.chatTurnTokens) problems.push(`${r.id}: triage ${r.triageTokens} tokens is more than 1/${ratio} of the chat turn ${r.chatTurnTokens}`);
  return { ok: problems.length === 0, problems, measured: measured.length };
}

/** Does `text` contain a long verbatim run of `payload`? (a note that pastes the message instead of saying it) */
export function repeatsPayload(text, payload, run = 80) {
  const t = String(text).replace(/\s+/g, " ");
  const p = String(payload).replace(/\s+/g, " ");
  if (p.length < run) return false;
  for (let i = 0; i + run <= p.length; i += 20) if (t.includes(p.slice(i, i + run))) return true;
  return false;
}
