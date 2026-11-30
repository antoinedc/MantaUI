// contextReport.mjs — what instruction text a background task received, and how big each piece was.
//
// Spec docs/superpowers/specs/2026-11-30-project-context-architecture.md §4 step 1. No model call, no tokenizer: the size of a
// source is its UTF-8 byte count and a "token" is bytes / 4 rounded up (the spec's own rule of thumb; a real tokenizer is a
// dependency for a number that is only used to compare a task before and after a change, so none was added).
//
// A report is small and stored with the task's record:
//   { v: 1, at, bytes, tokens, sources: [{ kind, bytes, name? }] }
// Kinds: global-agents-md · agents-md (name = the file) · agent-instructions · seat-brief · learned-preferences · research-rules ·
// request · chat-excerpt · architect-context · job-boilerplate · run-prompt · knowledge-briefing · other (the smallest ones folded
// together when a report would list more than MAX_SOURCES).
//
// The AGENTS.md files are the ones opencode loads when the session starts for its folder (the folder's own and every parent up to
// the home folder, plus the global one). Nested files that load later, when an agent reads another folder, are not counted.

import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const REPORT_VERSION = 1;
export const MAX_SOURCES = 24;
/** Sources a task receives that are not part of its prompt text (the agent's own instructions are its system prompt). */
export const OUTSIDE_PROMPT_KINDS = new Set(["agent-instructions"]);

export const bytesOf = (text) => Buffer.byteLength(String(text ?? ""), "utf8");
export const tokensOf = (bytes) => Math.ceil((Number.isFinite(bytes) && bytes > 0 ? bytes : 0) / 4);

async function fileSize(path, statFn) {
  try {
    const s = await statFn(path);
    return s?.isFile?.() ? s.size : null;
  } catch {
    return null; // missing or unreadable: not loaded, so not counted
  }
}

/** The folder → home chain, nearest first (home included; a folder outside home walks to the filesystem root). */
function chainOf(directory, home) {
  const out = [];
  let dir = resolve(directory);
  const top = resolve(home);
  for (;;) {
    out.push(dir);
    if (dir === top) break;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return out;
}

/**
 * The instruction files opencode loads for a session started in `directory`, with their sizes:
 * `[{ kind: "global-agents-md" | "agents-md", name: <path>, bytes }]`. The global file first, then the folder's own and its parents,
 * nearest first. CLAUDE.md stands in only where no AGENTS.md exists at all (opencode's own fallback). Never throws.
 */
export async function instructionFiles({ directory, home = homedir(), configDir, stat: statFn = stat } = {}) {
  const out = [];
  const seen = new Set();
  const add = (kind, path, bytes) => {
    if (bytes === null || seen.has(path)) return;
    seen.add(path);
    out.push({ kind, name: path, bytes });
  };
  const cfg = configDir || process.env.OPENCODE_CONFIG_DIR || join(home, ".config", "opencode");
  const globalAgents = join(cfg, "AGENTS.md");
  let globalBytes = await fileSize(globalAgents, statFn);
  let globalPath = globalAgents;
  if (globalBytes === null) {
    globalPath = join(home, ".claude", "CLAUDE.md");
    globalBytes = await fileSize(globalPath, statFn);
  }
  add("global-agents-md", globalPath, globalBytes);

  if (typeof directory === "string" && directory.trim()) {
    const chain = chainOf(directory, home);
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const found = [];
      for (const dir of chain) {
        const path = join(dir, name);
        const bytes = await fileSize(path, statFn);
        if (bytes !== null) found.push([path, bytes]);
      }
      if (found.length === 0) continue; // nothing of this name anywhere: try the fallback name
      for (const [path, bytes] of found) add("agents-md", path, bytes);
      break;
    }
  }
  return out;
}

const cleanSource = (p) => {
  if (!p || typeof p !== "object") return null;
  const kind = typeof p.kind === "string" ? p.kind.trim() : "";
  const bytes = Number.isFinite(p.bytes) ? Math.floor(p.bytes) : 0;
  if (!kind || bytes <= 0) return null;
  return { kind, ...(typeof p.name === "string" && p.name ? { name: p.name } : {}), bytes };
};

function finish(sources, at) {
  let list = sources;
  const total = list.reduce((n, s) => n + s.bytes, 0);
  if (list.length > MAX_SOURCES) {
    // keep the largest MAX_SOURCES-1 in their original order, fold the rest into one "other" source
    const keep = new Set([...list.keys()].sort((a, b) => list[b].bytes - list[a].bytes || a - b).slice(0, MAX_SOURCES - 1));
    const folded = list.filter((_, i) => !keep.has(i)).reduce((n, s) => n + s.bytes, 0);
    list = [...list.filter((_, i) => keep.has(i)), { kind: "other", bytes: folded }];
  }
  return { v: REPORT_VERSION, at, bytes: total, tokens: tokensOf(total), sources: list };
}

/** The report of a task: instruction files plus the named parts of its prompt. Parts of size 0 are left out. */
export function buildReport({ files = [], parts = [], now = Date.now() } = {}) {
  const sources = [...files, ...parts].map(cleanSource).filter(Boolean);
  return finish(sources, now);
}

/** `report` with one more source (replacing one of the same kind and name); totals recomputed. Never mutates. */
export function withPart(report, part, now = Date.now()) {
  const p = cleanSource(part);
  const base = report && typeof report === "object" && Array.isArray(report.sources) ? report : null;
  if (!p) return base ?? buildReport({ now });
  const rest = (base?.sources ?? []).filter((s) => !(s.kind === p.kind && (s.name ?? "") === (p.name ?? "")));
  return finish([...rest, p], base?.at ?? now);
}

/**
 * Numbers for a set of records (delegate jobs, routine runs, trial cases — anything with `contextReport`): totals, per-kind sums and
 * one row per record. Records without a report are counted apart.
 */
export function summarizeReports(records) {
  const rows = [];
  const byKind = {};
  let without = 0;
  for (const r of Array.isArray(records) ? records : []) {
    const rep = r?.contextReport;
    if (!rep || !Array.isArray(rep.sources)) {
      without += 1;
      continue;
    }
    rows.push({ id: r.id, bytes: rep.bytes, tokens: rep.tokens });
    for (const s of rep.sources) {
      const k = (byKind[s.kind] ??= { bytes: 0, tasks: 0 });
      k.bytes += s.bytes;
    }
    for (const kind of new Set(rep.sources.map((s) => s.kind))) byKind[kind].tasks += 1;
  }
  const total = rows.reduce((n, r) => n + r.bytes, 0);
  return {
    withReport: rows.length,
    without,
    bytes: { total, mean: rows.length ? Math.round(total / rows.length) : 0, max: rows.reduce((m, r) => Math.max(m, r.bytes), 0) },
    byKind,
    rows,
  };
}
