// The plugin-load probe (docs/reviews/2026-12-20-fix-design-backend-speed.md, B3 step 1).
//
// OpenCode boots a "location" for every folder a request names and loads all three Manta plugins into it; the process then grows ~5 MB per
// boot. This probe turns "which share of that is ours" from INFERRED into MEASURED: every plugin setup appends ONE JSON line to
// <state home>/.manta/plugin-loads.jsonl saying how many times each plugin has been loaded in this process, whether this module copy is
// a fresh one, how many `exit` listeners the process holds, and how big the process is. Once per 10 minutes the line also carries the
// engine's cell counts (`bun:jsc` heapStats), which name what piles up (module records, global objects, function executables).
//
// CONTENT-FREE: no message, token or path other than the location's folder. Bounded: the file rotates at ~4 MB to .jsonl.1 (one old file).
// It lives in the `manta` plugin and the other two plugins import it from `../manta/lib/loadProbe.ts` (the pack is installed together, and
// a clone of it in each directory would fail the duplication gate); they import it dynamically, so a missing file costs them the probe only.
//
// NEVER THROWS and is never awaited by a setup (the callers do not wait for it): every failure is reported once per distinct message
// through `console.log`.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_LOADS_FILE = "plugin-loads.jsonl";
export const PLUGIN_LOADS_MAX_BYTES = 4 * 1024 * 1024;
/** The engine's cell counts walk the whole heap: at most one sample per process every 10 minutes. */
export const HEAP_SAMPLE_EVERY_MS = 10 * 60_000;

/** The process-wide counters: shared by the three plugins and by every copy of this module (a plugin is loaded as a fresh copy per boot). */
const STATE_KEY = Symbol.for("manta.plugin.loads");
interface ProbeState {
  /** Setups seen per plugin id in this process (≈ the number of location boots). */
  seq: Record<string, number>;
  lastHeapAt: number;
  lastError: string;
}

function state(): ProbeState {
  const g = globalThis as any;
  return (g[STATE_KEY] ??= { seq: {}, lastHeapAt: 0, lastError: "" });
}

export interface HeapSample {
  objectCount: number;
  heapSize: number;
  ModuleRecord: number;
  GlobalObject: number;
  FunctionExecutable: number;
}

export interface LoadProbeOptions {
  /** The directory of the log file (default: `<state home>/.manta`). Read at each write, so a test can move it. */
  dir?: () => string;
  now?: () => number;
  maxBytes?: number;
  /** The engine's heap sample, or null when this runtime has none (default: `bun:jsc`). A test seam. */
  heapStats?: () => Promise<HeapSample | null>;
  pid?: number;
}

/** `<state home>/.manta`, the state home honouring MANTA_STATE_HOME (the test seam; production resolves to $HOME). */
export function probeDir(env: Record<string, string | undefined> = process.env): string {
  const o = env.MANTA_STATE_HOME;
  return join(typeof o === "string" && o.trim() !== "" ? o : homedir(), ".manta");
}

async function bunHeapSample(): Promise<HeapSample | null> {
  let jsc: any;
  try {
    jsc = await import(/* @vite-ignore */ "bun:jsc" as string);
  } catch {
    return null; // not Bun (the unit tests): no engine counts, the rest of the line is still written
  }
  const s = jsc.heapStats();
  const t = s.objectTypeCounts ?? {};
  return { objectCount: s.objectCount, heapSize: s.heapSize, ModuleRecord: t.ModuleRecord ?? 0, GlobalObject: t.GlobalObject ?? 0, FunctionExecutable: t.FunctionExecutable ?? 0 };
}

function append(file: string, line: string, maxBytes: number, dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    /* no file yet */
  }
  if (size >= maxBytes) renameSync(file, `${file}.1`); // replaces the previous old file: one old file is kept
  appendFileSync(file, line, { mode: 0o600 });
}

/**
 * Record one plugin setup. `moduleGen` is the caller's own module-level counter (its setups in THIS module copy): 1 on every line means
 * every boot evaluated a fresh copy of the plugin. Returns once the line is written; callers do not wait for it.
 */
export async function recordPluginLoad(plugin: string, ctx: any, moduleGen: number, opts: LoadProbeOptions = {}): Promise<void> {
  const st = state();
  try {
    const now = opts.now ?? Date.now;
    const t = now();
    const loadSeq = (st.seq[plugin] = (st.seq[plugin] ?? 0) + 1);
    const dir = opts.dir ?? (() => probeDir());
    const mem = process.memoryUsage();
    const directory = typeof ctx?.location?.directory === "string" ? ctx.location.directory : null;
    const line: Record<string, unknown> = {
      t,
      pid: opts.pid ?? process.pid,
      plugin,
      loadSeq,
      moduleGen,
      directory,
      exitListeners: process.listenerCount("exit"),
      rss: mem.rss,
      heapUsed: mem.heapUsed,
    };
    if (t - st.lastHeapAt >= HEAP_SAMPLE_EVERY_MS) {
      st.lastHeapAt = t; // claimed before the walk: a second plugin booting now does not walk it again
      try {
        const heap = await (opts.heapStats ?? bunHeapSample)();
        if (heap) line.heap = heap;
      } catch (e) {
        report(st, e);
      }
    }
    const d = dir();
    append(join(d, PLUGIN_LOADS_FILE), `${JSON.stringify(line)}\n`, opts.maxBytes ?? PLUGIN_LOADS_MAX_BYTES, d);
  } catch (e) {
    report(st, e);
  }
}

function report(st: ProbeState, e: unknown): void {
  const msg = String((e as any)?.message ?? e);
  if (msg === st.lastError) return;
  st.lastError = msg;
  try {
    console.log(`[manta] plugin_load_probe_error ${JSON.stringify({ msg })}`);
  } catch {
    /* logging must never throw */
  }
}
