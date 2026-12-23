// The Code Mode trial for the rare Manta tools (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, initiative 5).
//
// What OpenCode 2.6.7 does (proven by scripts/opencode-v2/codemode.e2e.mjs on the pinned binary):
//   - a plugin tool registered `codemode: true` is NOT in the request's tool list: it is one entry of the Code Mode catalog, a block of the
//     system prompt, and the model reaches it from inside the generic `execute` tool as `tools.<namespace>.<name>(…)`;
//   - a tool registered twice, once direct and once with `{ codemode: true, namespace }`, coexists: the direct one is in `event.tools`
//     (the `context` hook's object), the Code Mode one only in the catalog text;
//   - the catalog respects a session's rules: a task whose rules deny `execute` has no Code Mode at all, and a Code Mode tool is then
//     NOT listed directly (it is unreachable). So a tool is only ever taken out of a request that still carries `execute`.
//
// So the plugin registers every tool in tools/codemode.ts TWICE (index.ts) and this module decides, per request, which copy the model sees:
//   arm "codemode"  the direct copies are removed from `event.tools`; the model reaches them through the catalog;
//   arm "direct"    (today's behaviour) the direct copies stay and the `manta` group is cut out of the catalog text, so the prefix is what it was.
// The arm is a pure function of the session id (even hash = codemode), so it never changes during a conversation and a report can recompute
// it. The arm is applied only when ALL hold: the trial is on, the box answered the tool-set question for this session (the same fail-open
// as lib/toolScope.ts: a box that can't answer keeps every tool direct), the request carries `execute`, and the catalog block really holds
// the `manta` group (so a direct copy is never removed without a way to reach it). Anything else is the "direct" arm.
//
// RECORDED, so the 7-day report can compare the arms: one content-free JSON line per session (and per change of its facts) in
// <state home>/.manta/codemode-arms.jsonl: { t, sid, intended, applied, execute, catalog, v }. Never message text, never a tool input.
// Never throws, never delays a request.

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { remember } from "./briefing.ts";
import { CODE_MODE_NAMESPACE, CODE_MODE_TOOLS } from "../tools/codemode.ts";

export type Arm = "codemode" | "direct";

/** `MANTA_CODEMODE_TRIAL=0` (or `off` / `false`) turns the whole thing off: no second registration, no hook effect, today's request. */
export const TRIAL_ENV = "MANTA_CODEMODE_TRIAL";
export const ARMS_FILE = "codemode-arms.jsonl";
export const ARMS_MAX_BYTES = 5 * 1024 * 1024;
const MAX_TRACKED = 500;

export function trialEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env[TRIAL_ENV] ?? "").trim().toLowerCase();
  return !(v === "0" || v === "off" || v === "false" || v === "no");
}

/** The arm of a session: sha256 of its id, even first 32 bits = "codemode". Deterministic, evenly split, independent of the id's alphabet. */
export function armOf(sessionID: string): Arm {
  const n = createHash("sha256").update(sessionID).digest().readUInt32BE(0);
  return n % 2 === 0 ? "codemode" : "direct";
}

// How OpenCode 2.6.7 prints the catalog (its codemode/catalog.ts; checked against the pinned binary by codemode.e2e.mjs): namespaces are
// listed by name only, one line each (`- manta`, `- opencode // …`), in a list under "## Namespaces" that ends at a blank line. A line that
// starts with two spaces belongs to the entry above it (its description, or a tool OpenCode pins under it).
const NAMESPACES = "## Namespaces\n\nA namespace is not a tool. Call `search({ namespace })` to find its tools.\n\n";

/** Where the entry of namespace `ns` is in the list: [start, end) of its lines, plus the bounds of the list. Null when it isn't listed. */
function findGroup(text: string, ns: string): { start: number; end: number; listStart: number; listEnd: number } | null {
  const head = text.indexOf(NAMESPACES);
  if (head < 0) return null;
  const listStart = head + NAMESPACES.length;
  const blank = text.indexOf("\n\n", listStart);
  const listEnd = blank < 0 ? text.length : blank;
  let at = listStart;
  while (at < listEnd) {
    let end = at;
    do {
      const nl = text.indexOf("\n", end + 1);
      end = nl < 0 || nl > listEnd ? listEnd : nl;
    } while (end < listEnd && text.startsWith("  ", end + 1));
    const line = text.slice(at, end).split("\n", 1)[0];
    if (line === `- ${ns}` || line.startsWith(`- ${ns} `)) return { start: at, end, listStart, listEnd };
    at = end + 1;
  }
  return null;
}

/** `text` without our namespace in its Code Mode catalog, or null when it isn't listed there. A list left empty goes with its heading. */
export function cutGroup(text: string, ns: string = CODE_MODE_NAMESPACE): string | null {
  const g = findGroup(text, ns);
  if (!g) return null;
  if (g.start === g.listStart && g.end === g.listEnd) return text.slice(0, g.listStart - NAMESPACES.length).replace(/\n\n$/, "") + text.slice(g.listEnd);
  if (g.end === g.listEnd) return text.slice(0, g.start - 1) + text.slice(g.end); // the last entry: drop the line break before it
  return text.slice(0, g.start) + text.slice(g.end + 1);
}

const textOf = (b: any): string | null => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : null);

/** The system block that holds the Code Mode catalog with a group of ours in it. */
function findHolder(system: any[]): { i: number; text: string } | null {
  for (let i = 0; i < system.length; i++) {
    const text = textOf(system[i]);
    if (text !== null && text.includes("Code Mode") && findGroup(text, CODE_MODE_NAMESPACE)) return { i, text };
  }
  return null;
}

export interface ArmRecord {
  t: number;
  sid: string;
  /** The arm the session's id gives. */
  intended: Arm;
  /** The arm this request got: "codemode" only when every condition above held. */
  applied: Arm;
  /** The request carried `execute` (a task's rules deny it: both arms then look the same). */
  execute: boolean;
  /** What happened to the catalog: "kept" (codemode), "cut" (direct, the group removed), "absent" (no catalog / no group in it), "off". */
  catalog: "kept" | "cut" | "absent";
  v: 1;
}

export interface CodeModeDeps {
  enabled: boolean;
  now?: () => number;
  /** Where one record goes; the default appends to the arms file. */
  record?: (r: ArmRecord) => void;
  log?: (message: string) => void;
}

function stateHome(): string {
  return process.env.MANTA_STATE_HOME || homedir();
}

export function createArmsWriter(log: (m: string) => void = () => {}) {
  const dir = () => join(stateHome(), ".manta");
  const file = () => join(dir(), ARMS_FILE);
  let warned = new Set<string>();
  return (r: ArmRecord): void => {
    try {
      mkdirSync(dir(), { recursive: true, mode: 0o700 });
      try {
        if (statSync(file()).size > ARMS_MAX_BYTES) renameSync(file(), `${file()}.1`);
      } catch {
        /* no file yet */
      }
      appendFileSync(file(), JSON.stringify(r) + "\n", { mode: 0o600 });
    } catch (e: any) {
      const m = String(e?.message ?? e);
      if (!warned.has(m)) {
        warned.add(m);
        log(`[manta] codemode arm record failed: ${m}`);
      }
    }
  };
}

export function createCodeMode(deps: CodeModeDeps) {
  const now = deps.now ?? Date.now;
  const record = deps.record ?? createArmsWriter(deps.log);
  const last = new Map<string, string>(); // sessionID → the facts of the last line written for it

  function write(sid: string, intended: Arm, applied: Arm, execute: boolean, catalog: ArmRecord["catalog"]): void {
    const key = `${intended}|${applied}|${execute}|${catalog}`;
    if (last.get(sid) === key) return;
    remember(last, sid, key, MAX_TRACKED);
    record({ t: now(), sid, intended, applied, execute, catalog, v: 1 });
  }

  return {
    /**
     * The `context` hook, AFTER the tool scoping. `answered`: the box answered the tool-set question for this session (the scoping applied its answer).
     * Edits `event.tools` (arm codemode) or the Code Mode block of `event.system` (arm direct); never throws.
     */
    onContext(event: any, { answered }: { answered: boolean }): void {
      try {
        if (!deps.enabled) return;
        const sid = event?.sessionID;
        const tools = event?.tools;
        const system = event?.system;
        if (typeof sid !== "string" || !sid || !tools || typeof tools !== "object" || Array.isArray(tools)) return;
        const intended = armOf(sid);
        const execute = "execute" in tools;
        if (!execute) {
          write(sid, intended, "direct", false, "absent"); // a task / a session whose rules deny Code Mode: nothing to move, nothing to cut
          return;
        }
        // the block that carries the catalog, and the group of ours in it (a block is a string or `{ type: "text", text }`)
        const holder = Array.isArray(system) ? findHolder(system) : null;
        if (answered && intended === "codemode" && holder) {
          for (const name of CODE_MODE_TOOLS) delete tools[name];
          write(sid, intended, "codemode", true, "kept");
          return;
        }
        // the "direct" arm: today's request, so the group of ours is not shown
        if (holder) {
          const cut = cutGroup(holder.text);
          if (cut !== null) {
            system[holder.i] = typeof system[holder.i] === "string" ? cut : { ...system[holder.i], text: cut };
            write(sid, intended, "direct", true, "cut");
            return;
          }
        }
        write(sid, intended, "direct", true, "absent");
      } catch (e: any) {
        deps.log?.(`[manta] codemode trial skipped a request: ${String(e?.message ?? e)}`);
      }
    },
  };
}

export function createDefaultCodeMode(enabled: boolean, log?: (m: string) => void) {
  return createCodeMode({ enabled, log });
}
