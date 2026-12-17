// The pure half of the Code Mode trial report (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, initiative 5, "A/B check", live half).
// codemode-trial-report.mjs feeds it the plugin's arm records (docs/opencode-plugins-v2/manta/lib/codemode.ts) and the sessions' messages from OpenCode's
// store. No I/O here.
//
// The comparison is by the arm a session's id GIVES (intention to treat), over the sessions that had Code Mode available (`execute` in the request):
// a task whose rules deny it looks the same in both arms and would only dilute the difference, so it is counted apart.
//
// The spec's decision rule: keep Code Mode when the tool calls that error (or name a tool that doesn't exist) per 100 tool calls do not rise by more
// than 1, AND the model calls per user message do not rise by more than 5%.

export const MIN_SESSIONS_PER_ARM = 30;
export const MAX_ERROR_RISE_PER_100 = 1;
export const MAX_CALLS_PER_MESSAGE_RISE = 0.05;

/** A call that failed: OpenCode's own error status (a user interrupt is not a failure), or a Code Mode call whose code or nested tool failed. */
const CODE_ERROR_RE = /is not a function|is not defined|Invalid input for tool|SchemaError|ReferenceError|TypeError|SyntaxError|Unknown tool|No such tool/i;
const MISSING_TOOL_RE = /unknown tool|no such tool|tool .* not found|not a function|is not defined|not available/i;

const textOfContent = (content) => (Array.isArray(content) ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n") : "");

/** What one tool part says: { error: bool, missing: bool, searchOnly: bool }. */
export function judgeToolPart(part) {
  const state = part?.state ?? {};
  if (state.status === "error") {
    const type = state.error?.type;
    if (type === "aborted") return { error: false, missing: false, searchOnly: false };
    const msg = String(state.error?.message ?? "");
    return { error: true, missing: MISSING_TOOL_RE.test(msg), searchOnly: false };
  }
  if (part?.name !== "execute") return { error: false, missing: false, searchOnly: false };
  const nested = Array.isArray(state.metadata?.toolCalls) ? state.metadata.toolCalls : [];
  const nestedFailed = nested.some((c) => c?.status && c.status !== "completed");
  const out = textOfContent(state.content);
  const codeFailed = CODE_ERROR_RE.test(out);
  const code = String(state.input?.code ?? "");
  return { error: nestedFailed || codeFailed, missing: codeFailed && MISSING_TOOL_RE.test(out), searchOnly: nested.length === 0 && /\bsearch\s*\(/.test(code) && !codeFailed };
}

/**
 * One session's numbers from its messages: `rows` = [{ type: "assistant" | "user", data }] in order (`data`: the parsed message).
 * calls: model calls (assistant messages); userMessages; toolCalls; errors; missing (named a tool that does not exist); searchOnly (`execute` calls that
 * only searched); prefix: the prompt tokens (input + cache read + cache write) of each model call.
 */
export function statsOfSession(rows) {
  const s = { calls: 0, userMessages: 0, toolCalls: 0, errors: 0, missing: 0, searchOnly: 0, prefix: [] };
  for (const { type, data } of rows) {
    if (type === "user") s.userMessages++;
    if (type !== "assistant") continue;
    s.calls++;
    const t = data?.tokens ?? {};
    s.prefix.push((t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0));
    for (const part of Array.isArray(data?.content) ? data.content : []) {
      if (part?.type !== "tool") continue;
      s.toolCalls++;
      const j = judgeToolPart(part);
      if (j.error) s.errors++;
      if (j.missing) s.missing++;
      if (j.searchOnly) s.searchOnly++;
    }
  }
  return s;
}

/**
 * The arm records of the plugin's file, one entry per session: the arm its id gives, and whether Code Mode was ever available to it. Lines that are
 * not records are skipped. Sessions before `since` (ms) are dropped.
 */
export function sessionsFromRecords(lines, { since = 0 } = {}) {
  const out = new Map();
  for (const r of lines) {
    if (!r || typeof r.sid !== "string" || (r.intended !== "codemode" && r.intended !== "direct") || typeof r.t !== "number") continue;
    const cur = out.get(r.sid);
    if (!cur) out.set(r.sid, { sid: r.sid, intended: r.intended, first: r.t, execute: !!r.execute, applied: new Set([r.applied]) });
    else {
      cur.execute ||= !!r.execute;
      cur.applied.add(r.applied);
    }
  }
  return [...out.values()].filter((s) => s.first >= since);
}

const median = (v) => {
  if (!v.length) return 0;
  const a = [...v].sort((x, y) => x - y);
  return a[Math.floor((a.length - 1) / 2)];
};
const sum = (a, k) => a.reduce((n, x) => n + x[k], 0);

/**
 * `sessions`: [{ intended, execute, stats }]. → { arms: { codemode, direct }, withoutCodeMode, verdict }. Each arm: sessions, calls, userMessages, toolCalls,
 * errors, missing, searchOnly, errorsPer100, callsPerMessage, medianPrefix (the median over sessions of each session's median prompt tokens).
 */
export function compareArms(sessions) {
  const arm = (name) => {
    const g = sessions.filter((s) => s.intended === name && s.execute && s.stats.calls > 0);
    const toolCalls = sum(g.map((s) => s.stats), "toolCalls");
    const calls = sum(g.map((s) => s.stats), "calls");
    const userMessages = sum(g.map((s) => s.stats), "userMessages");
    const errors = sum(g.map((s) => s.stats), "errors");
    return {
      sessions: g.length,
      calls,
      userMessages,
      toolCalls,
      errors,
      missing: sum(g.map((s) => s.stats), "missing"),
      searchOnly: sum(g.map((s) => s.stats), "searchOnly"),
      errorsPer100: toolCalls ? (100 * errors) / toolCalls : 0,
      callsPerMessage: userMessages ? calls / userMessages : 0,
      medianPrefix: median(g.map((s) => median(s.stats.prefix))),
    };
  };
  const arms = { codemode: arm("codemode"), direct: arm("direct") };
  const withoutCodeMode = { sessions: sessions.filter((s) => !s.execute && s.stats.calls > 0).length };
  return { arms, withoutCodeMode, verdict: verdictOf(arms) };
}

export function verdictOf(arms) {
  const { codemode: c, direct: d } = arms;
  if (c.sessions < MIN_SESSIONS_PER_ARM || d.sessions < MIN_SESSIONS_PER_ARM) {
    return { decision: "not enough data", why: `needs ${MIN_SESSIONS_PER_ARM} sessions with Code Mode per arm; has ${c.sessions} (codemode) and ${d.sessions} (direct)` };
  }
  const round = (x) => Math.round(x * 1e9) / 1e9; // 2.1 / 2 - 1 is 0.05000000000000004 in floating point: a limit met exactly must pass
  const errorRise = round(c.errorsPer100 - d.errorsPer100);
  const callsRise = round(d.callsPerMessage ? c.callsPerMessage / d.callsPerMessage - 1 : 0);
  const keep = errorRise <= MAX_ERROR_RISE_PER_100 && callsRise <= MAX_CALLS_PER_MESSAGE_RISE;
  return {
    decision: keep ? "keep Code Mode" : "revert",
    errorRisePer100: errorRise,
    callsPerMessageRise: callsRise,
    why: `errors per 100 tool calls ${errorRise >= 0 ? "+" : ""}${errorRise.toFixed(2)} (limit +${MAX_ERROR_RISE_PER_100}); model calls per user message ${callsRise >= 0 ? "+" : ""}${(100 * callsRise).toFixed(1)}% (limit +${100 * MAX_CALLS_PER_MESSAGE_RISE}%)`,
  };
}

export function renderComparison(cmp) {
  const row = (label, f) => `  ${label.padEnd(34)}${String(f(cmp.arms.codemode)).padStart(12)}${String(f(cmp.arms.direct)).padStart(12)}`;
  const n = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(2));
  return [
    `                                      codemode      direct`,
    row("sessions with Code Mode", (a) => a.sessions),
    row("model calls", (a) => a.calls),
    row("user messages", (a) => a.userMessages),
    row("model calls per user message", (a) => n(a.callsPerMessage)),
    row("tool calls", (a) => a.toolCalls),
    row("tool calls that failed", (a) => a.errors),
    row("  naming a tool that does not exist", (a) => a.missing),
    row("errors per 100 tool calls", (a) => n(a.errorsPer100)),
    row("`execute` calls that only search", (a) => a.searchOnly),
    row("median prompt tokens per call", (a) => a.medianPrefix),
    `  sessions without Code Mode (tasks): ${cmp.withoutCodeMode.sessions}`,
    `  verdict: ${cmp.verdict.decision}: ${cmp.verdict.why}`,
  ].join("\n");
}
