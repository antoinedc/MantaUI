// The pure half of the tool-usage report (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, initiative 5): which Manta tools a kind of
// session really calls, as a share of its model calls, and where each tool sits (direct or behind Code Mode). No I/O; tool-usage.mjs feeds it
// the rows it reads from OpenCode's store.
//
// A "kind" is where a tool's definition is paid: a lead chat (plain top-level `build` agent: the lead's chats, the user's own chats, routine runs)
// or a task (an `agent-*` agent). A task's rules deny Code Mode, so only the lead chat's numbers decide what moves behind it.

export const KINDS = ["lead chat", "task"];

/** The kind of a model call: the agent of its message and whether its session is a child. null: OpenCode's own housekeeping agents and the like. */
export function kindOfCall({ agent, child }) {
  if (agent === "build" && !child) return "lead chat";
  if (typeof agent === "string" && agent.startsWith("agent-")) return "task";
  return null;
}

/**
 * `calls`: [{ kind, n }] model calls per kind; `tools`: [{ kind, tool, n }] tool calls per kind and name (a call made inside `execute` is counted
 * under its own name too, with the namespace dropped: `manta.webhook_list` → `webhook_list`). → { [kind]: { calls, tools: [{ tool, n, pct }] } },
 * tools by descending count.
 */
export function usageByKind(calls, tools) {
  const out = {};
  for (const k of KINDS) out[k] = { calls: 0, tools: [] };
  for (const { kind, n } of calls) if (out[kind]) out[kind].calls += n;
  const sums = new Map();
  for (const { kind, tool, n } of tools) {
    if (!out[kind]) continue;
    const name = String(tool).replace(/^[a-z]+\./, "");
    const key = `${kind}\u0000${name}`;
    sums.set(key, (sums.get(key) ?? 0) + n);
  }
  for (const [key, n] of sums) {
    const [kind, tool] = key.split("\u0000");
    out[kind].tools.push({ tool, n, pct: out[kind].calls ? (100 * n) / out[kind].calls : 0 });
  }
  for (const k of KINDS) out[k].tools.sort((a, b) => b.n - a.n || a.tool.localeCompare(b.tool));
  return out;
}

/** The tools used on at least `pct` percent of a kind's model calls. */
export function usedOnAtLeast(usage, kind, pct) {
  return (usage[kind]?.tools ?? []).filter((t) => t.pct >= pct).map((t) => t.tool);
}

/**
 * Where each tool of `registered` sits, and whether that agrees with its use: a tool used on >= `pct` percent of a lead chat's calls that is behind
 * Code Mode is a violation. → { rows: [{ tool, placement, leadPct, taskPct }], violations: [tool…] }.
 */
export function placementReport(usage, { registered, codeMode, pct = 1 }) {
  const behind = new Set(codeMode);
  const share = (kind, tool) => usage[kind]?.tools.find((t) => t.tool === tool)?.pct ?? 0;
  const rows = registered.map((tool) => ({ tool, placement: behind.has(tool) ? "code mode" : "direct", leadPct: share("lead chat", tool), taskPct: share("task", tool) }));
  return { rows, violations: rows.filter((r) => r.placement === "code mode" && r.leadPct >= pct).map((r) => r.tool) };
}

const f = (x) => (x === 0 ? "0" : x < 0.01 ? "<0.01" : x.toFixed(2));
export function renderUsage(usage, report = null) {
  const lines = [];
  for (const k of KINDS) {
    const u = usage[k];
    lines.push(`${k}: ${u.calls} model calls`);
    for (const t of u.tools.slice(0, 40)) lines.push(`  ${t.tool.padEnd(26)} ${String(t.n).padStart(6)}  ${f(t.pct).padStart(6)}%`);
  }
  if (report) {
    lines.push("", "Manta tools: placement and use (share of model calls)");
    for (const r of report.rows) lines.push(`  ${r.tool.padEnd(26)} ${r.placement.padEnd(10)} lead ${f(r.leadPct).padStart(6)}%  task ${f(r.taskPct).padStart(6)}%`);
    lines.push("", report.violations.length ? `VIOLATION: behind Code Mode but used on >= 1% of lead-chat calls: ${report.violations.join(", ")}` : "no tool used on >= 1% of lead-chat calls is behind Code Mode");
  }
  return lines.join("\n");
}
