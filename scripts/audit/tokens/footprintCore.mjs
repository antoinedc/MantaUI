// Pure parts of the footprint report (docs/specs/token-optimisation.md, step 0): what the FIRST request of each kind of conversation
// carries, by surface. No I/O here; footprint.mjs feeds it captured requests and ledger rows.
//
// Tokens are bytes / 4, the repo's convention (src/server/contextReport.mjs: a tokenizer is a dependency for a number only used to compare).
// The live ledger reports the provider's own token counts; the report prints both and the ratio, so the convention's error is visible.

export const bytes = (s) => Buffer.byteLength(typeof s === "string" ? s : JSON.stringify(s ?? ""), "utf-8");
export const tok = (b) => Math.round(b / 4);

/** The kinds of conversation the report distinguishes, in report order. */
export const KINDS = ["lead chat", "@dev task", "@architect task", "other agent task"];

/** The kind of a ledger row: its agent key (`build` is the default agent every plain chat and every lead chat runs as) and whether it is a child session. */
export function kindOfLedgerRow({ agent, child }) {
  if (agent === "build" && !child) return "lead chat";
  if (agent === "agent-dev") return "@dev task";
  if (agent === "agent-architect") return "@architect task";
  if (typeof agent === "string" && agent.startsWith("agent-")) return "other agent task";
  return null; // OpenCode's own housekeeping agents (title, explore, general…) and the like: not a conversation of ours
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];

/**
 * Per kind and place: how many first requests, and the median / p25 / p75 of their prompt tokens (input + cache read + cache write).
 * `repoRe`: a folder matching it counts as "this repository" (where the root AGENTS.md loads).
 */
export function summarizeFirstRequests(rows, { repoRe }) {
  const groups = new Map();
  for (const r of rows) {
    const kind = kindOfLedgerRow(r);
    if (!kind) continue;
    const place = repoRe.test(r.dir ?? "") ? "this repository" : "other folders";
    const key = `${kind}\u0000${place}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push((r.input ?? 0) + (r.cacheRead ?? 0) + (r.cacheWrite ?? 0));
  }
  const out = [];
  for (const kind of KINDS) {
    for (const place of ["this repository", "other folders"]) {
      const v = groups.get(`${kind}\u0000${place}`);
      if (!v?.length) continue;
      v.sort((a, b) => a - b);
      out.push({ kind, place, n: v.length, median: quantile(v, 0.5), p25: quantile(v, 0.25), p75: quantile(v, 0.75) });
    }
  }
  return out;
}

/**
 * The tokens of one captured provider request, by surface. `known` names texts whose bytes are attributed to their own surface wherever
 * they appear inside a system block (OpenCode joins the global and project AGENTS.md files into one block with its Code Mode catalog, so a block
 * is split by removing each known text from it): `{ guidance, projectAgents, leadBrief, agentPrompt }`. Everything else in the system blocks is
 * "OpenCode base and other". Tools are split by name: `manta` maps a tool name to its group (`architect` | `lead` | `ownChat` | `other`),
 * anything not in it is one of OpenCode's own.
 */
export function surfacesOf(body, { known = {}, manta = new Map() } = {}) {
  const system = [].concat(body.system ?? []).map((b) => (typeof b === "string" ? b : (b?.text ?? "")));
  const s = { agentPrompt: 0, leadBrief: 0, projectAgents: 0, guidance: 0, systemOther: 0 };
  for (let text of system) {
    for (const key of ["leadBrief", "projectAgents", "guidance", "agentPrompt"]) {
      const t = known[key];
      if (!t) continue;
      const at = text.indexOf(t);
      if (at < 0) continue;
      s[key] += bytes(t);
      text = text.slice(0, at) + text.slice(at + t.length);
    }
    s.systemOther += bytes(text);
  }
  const t = { opencode: 0, architect: 0, lead: 0, ownChat: 0, otherManta: 0 };
  for (const tool of body.tools ?? []) {
    const group = manta.get(tool.name);
    const b = bytes(tool);
    if (group === undefined) t.opencode += b;
    else if (group === "other") t.otherManta += b;
    else t[group] += b;
  }
  const messages = bytes(body.messages ?? []);
  const toolsTotal = Object.values(t).reduce((a, b) => a + b, 0);
  const systemTotal = Object.values(s).reduce((a, b) => a + b, 0);
  return { system: s, tools: t, toolsTotal, systemTotal, messages, total: systemTotal + toolsTotal + messages, toolCount: (body.tools ?? []).length };
}

const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** The before / after table of the captured requests: one row per kind, surfaces in tokens (bytes / 4). `rows`: [{ kind, scenario, before, after }] from surfacesOf. */
export function renderCaptureTable(rows, scenario) {
  const head = "| kind | system prompt | AGENTS.md (project) | guidance | lead brief | OpenCode's own tools | Manta tools before | Manta tools after | **total before** | **total after** | change |";
  const lines = [head, head.replace(/[^|]/g, "-")];
  for (const r of rows.filter((x) => x.scenario === scenario)) {
    const manta = (x) => tok(x.tools.architect + x.tools.lead + x.tools.ownChat + x.tools.otherManta);
    const sys = tok(r.before.system.agentPrompt + r.before.system.systemOther);
    const change = (r.after.total - r.before.total) / r.before.total;
    lines.push(
      `| ${r.kind} | ${k(sys)} | ${k(tok(r.before.system.projectAgents))} | ${k(tok(r.before.system.guidance))} | ${k(tok(r.before.system.leadBrief))} | ${k(tok(r.before.tools.opencode))} | ${k(manta(r.before))} | ${k(manta(r.after))} | **${k(tok(r.before.total))}** | **${k(tok(r.after.total))}** | ${(change * 100).toFixed(0)}% |`,
    );
  }
  return lines.join("\n");
}

export function renderLedgerTable(summary) {
  const lines = ["| kind | folder | first requests | median | p25 | p75 |", "|---|---|---:|---:|---:|---:|"];
  for (const r of summary) lines.push(`| ${r.kind} | ${r.place} | ${r.n} | ${k(r.median)} | ${k(r.p25)} | ${k(r.p75)} |`);
  return lines.join("\n");
}
