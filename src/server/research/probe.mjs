// probe.mjs — the weekly source-health probe's logic (docs/specs/research-upgrade.md, PR 8): one generic query per built-in research source
// (and the two fragile reads: an X post, a YouTube transcript) through the REAL transport, and a per-source verdict a person or a routine can act on.
// The research sources are unofficial routes that can break without a release (Brave's credit, fxtwitter, YouTube's InnerTube, Polymarket's and
// Bluesky's public APIs); this is how that shows up before an agent trips on it. The runner and the verdicts are pure: the engine and the clock are
// injected, so the tests drive fakes. `createProbeEngine` builds the engine the CLI (scripts/research/probe-sources.mjs) runs: the REAL engine with
// its own outside-query check on every request (the probe is not a way around it), nothing stored beyond a throwaway folder.
//
// Verdicts: `ok` (answered with results), `expected` (the status the check says to expect, e.g. Reddit's read is blocked by design, or a search that needs
// the box's Brave key says `not-configured` while none is saved),
// `degraded` (partial: an answer with a known gap), `empty` (answered but found nothing for a generic query: suspicious), `broken` (blocked,
// rate-limited, not-configured, timeout, failed or refused). Anything but ok / expected needs attention.

import { createResearchEngine } from "../research.mjs";
import { loadSecretsStrict as loadBoxSecrets } from "../secrets.mjs";
import { TRANSCRIPT_ROUTE } from "./sources/youtube.mjs";
import { BRAVE_KEY } from "./reach.mjs";

export const CHECK_TIMEOUT_MS = 60_000;

/**
 * The engine the probe drives. No `outside` override: the engine builds its own outside-query check and runs it on every request, redirect hops and
 * provider-derived follow-ups included. Reads the box's Brave key (Reddit and X search need it); the other shared credentials only for the opt-in
 * hosted checks. `hop` is injectable for tests.
 */
export function createProbeEngine({ root, hop, hosted = false, loadSecrets = loadBoxSecrets, log = { warn: (m) => console.error(m), info: () => {} } }) {
  return createResearchEngine({
    bind: async (b) => ({ childSessionID: b.sessionID || "probe" }),
    root,
    ...(hop ? { hop } : {}),
    loadSecretsStrict: async () => (await loadSecrets()).filter((s) => s.key === BRAVE_KEY || (hosted && s.key !== "GITHUB_TOKEN")),
    log,
  });
}

const NEEDS_BRAVE = "needs a Brave Search key saved as BRAVE_SEARCH_API_KEY in Settings → Secrets; none is saved on this box";

/** The generic, public queries — nothing project-specific ever goes in this list (it goes out to the sources). */
export const CHECKS = Object.freeze([
  { id: "hn", kind: "search", source: "hn", query: "retrieval augmented generation" },
  { id: "hn (last 30 days)", kind: "search", source: "hn", query: "open source", days: 30 },
  { id: "arxiv", kind: "search", source: "arxiv", query: "language model agents" },
  { id: "github", kind: "search", source: "github", query: "static site generator" },
  { id: "packages", kind: "search", source: "packages", query: "react" },
  { id: "stackoverflow", kind: "search", source: "stackoverflow", query: "python list comprehension" },
  { id: "reddit", kind: "search", source: "reddit", query: "best programming language to learn", alsoExpected: ["not-configured"], why: NEEDS_BRAVE },
  { id: "reddit (read a post)", kind: "fetch", url: "https://www.reddit.com/r/programming/comments/1abcdef/example_post/", expect: "blocked", why: "Reddit is never read directly; this makes no request" },
  { id: "x", kind: "search", source: "x", query: "open source software", alsoExpected: ["not-configured"], why: NEEDS_BRAVE },
  { id: "x (read a post)", kind: "fetch", url: "https://x.com/elonmusk/status/1585841080431321088" },
  { id: "polymarket", kind: "search", source: "polymarket", query: "election" },
  { id: "youtube", kind: "search", source: "youtube", query: "python tutorial" },
  // YouTube decides per video whether this box looks like a bot: a very popular video can answer while an ordinary one is blocked (2026-12-09), so both are read
  { id: "youtube (transcript, popular video)", kind: "fetch", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
  { id: "youtube (transcript, ordinary video)", kind: "fetch", url: "https://www.youtube.com/watch?v=aircAruvnKk" },
  { id: "bluesky", kind: "search", source: "bluesky", query: "open source" },
]);

const PROBE_VIDEO = "https://www.youtube.com/watch?v=EZrCg0xJklc";
export const HOSTED_CHECKS = Object.freeze([
  { id: "youtube (hosted search)", kind: "search", source: "youtube", query: "python tutorial", route: TRANSCRIPT_ROUTE },
  { id: "youtube (hosted transcript)", kind: "fetch", source: "youtube", url: PROBE_VIDEO, route: TRANSCRIPT_ROUTE },
  { id: "youtube (Gemini clip)", kind: "fetch", source: "youtube", url: PROBE_VIDEO, question: "Describe what is visible on the screen in this clip.", endSeconds: 30, route: "Gemini" },
]);

export const probeChecks = (hosted) => hosted ? [...CHECKS.filter((c) => !c.id.startsWith("youtube")), ...HOSTED_CHECKS] : CHECKS;

const sentence = (text) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);

/** The verdict of one answer: `{ status, verdict, detail }`. */
export function judge(check, answer) {
  const status = answer?.status ?? (answer?.ok === true ? "ok" : "failed");
  const expected = check.expect ?? "ok";
  const alsoExpected = check.alsoExpected ?? []; // statuses that are as good as `expected` (a source that needs a key says `not-configured` without one)
  if (answer?.ok === true) {
    if (check.route && answer.route !== check.route) return { status, verdict: "degraded", detail: `Expected ${check.route}, got ${answer.route ?? "unknown route"}. ${sentence(answer.note)}` };
    const count = Array.isArray(answer.results) ? answer.results.length : null;
    const first = Array.isArray(answer.results) ? answer.results[0] : null;
    const detail = [answer.route, count !== null ? `${count} result${count === 1 ? "" : "s"}` : answer.title ? `read "${sentence(answer.title)}"` : "read", first?.title ? `first: ${sentence(first.title)}` : null, answer.tokens ? `${answer.tokens.prompt} prompt / ${answer.tokens.total} total tokens` : null, answer.note ? sentence(answer.note) : null].filter(Boolean).join("; ");
    if (status === "ok") return { status, verdict: expected === "ok" ? "ok" : "broken", detail: expected === "ok" ? detail : `expected ${expected} but it answered: ${detail}` };
    if (status === "partial") return { status, verdict: "degraded", detail };
    return { status, verdict: status === expected ? "expected" : "empty", detail: status === expected ? detail : `answered but found nothing: ${detail}` };
  }
  const detail = sentence(answer?.error);
  const isExpected = status === expected || alsoExpected.includes(status);
  return { status, verdict: isExpected ? "expected" : "broken", detail: isExpected && check.why ? `${check.why} (${detail})` : detail };
}

/**
 * Run every check (or the `only` ids) one after another through `engine` (`search` / `fetch` of research.mjs, already bound). Never throws:
 * a check that throws or runs past `timeoutMs` is `broken` with that reason. `[{ id, status, verdict, detail, ms }]`.
 */
export async function runProbe({ engine, checks = CHECKS, only = null, now = Date.now, timeoutMs = CHECK_TIMEOUT_MS }) {
  const chosen = only ? checks.filter((c) => only.includes(c.id) || only.includes(c.source)) : checks;
  const out = [];
  for (const check of chosen) {
    const started = now();
    let timer;
    let result;
    try {
      const { url, question, endSeconds } = check;
      const run = check.kind === "fetch" ? engine.fetch({ url, ...(question ? { question, endSeconds } : {}) }) : engine.search({ source: check.source, query: check.query, ...(check.days ? { days: check.days } : {}) });
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`), { probeTimeout: true })), timeoutMs);
      });
      result = judge(check, await Promise.race([run, timeout]));
    } catch (e) {
      result = { status: e?.probeTimeout ? "timeout" : "failed", verdict: "broken", detail: sentence(e?.message ?? e) };
    } finally {
      clearTimeout(timer);
    }
    out.push({ id: check.id, ...result, ms: Math.max(0, now() - started) });
  }
  return out;
}

const pad = (s, n) => String(s).padEnd(n);

/** The report as text: one line per check, then a summary naming what needs attention. */
export function formatReport(results, { at = new Date().toISOString() } = {}) {
  const width = Math.max(6, ...results.map((r) => r.id.length));
  const lines = [`Research source probe — ${at}`, "", `${pad("source", width)}  ${pad("status", 13)} ${pad("verdict", 9)} ${pad("ms", 6)} detail`];
  for (const r of results) lines.push(`${pad(r.id, width)}  ${pad(r.status, 13)} ${pad(r.verdict.toUpperCase(), 9)} ${pad(r.ms, 6)} ${r.detail}`);
  const need = results.filter((r) => r.verdict !== "ok" && r.verdict !== "expected");
  const count = (v) => results.filter((r) => r.verdict === v).length;
  lines.push("", `${count("ok")} ok, ${count("expected")} expected, ${need.length} need attention${need.length > 0 ? `: ${need.map((r) => `${r.id} ${r.status}`).join("; ")}` : ""}`);
  return lines.join("\n");
}

/** 0 when every check is ok or as expected; 1 when any needs attention. */
export const exitCodeOf = (results) => (results.every((r) => r.verdict === "ok" || r.verdict === "expected") ? 0 : 1);
