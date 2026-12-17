// Cap a very long shell result at the moment it arrives (token savings, initiative 6:
// docs/superpowers/specs/2026-12-16-token-savings-wave1.md, "Initiative 6").
//
// OpenCode's `execute.after` tool hook sees a finished tool call's result BEFORE it is stored and sent to the model. For the
// built-in `shell` tool, a result over 20,000 characters becomes: its first 4,000 characters, a one-line note (how much was
// cut + where the full output is), the lines of the cut middle that report a failure (up to 3,000 characters, in order),
// and its last 12,000 characters. Nothing already in the history is ever touched: this runs once per call, on that call's
// own result, so a prefix the cache holds stays byte-identical.
//
// Only a session the box put in the trial's "on" arm is capped (`metadata.manta.shellCap === "on"`, stamped on a background
// job's child session at launch by src/server/shellCapTrial.mjs). Every other session, and every error, leaves the result as
// OpenCode built it. A copy of the full output is the model's way back to the text, so a result is NEVER cut when no copy
// exists to point to.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A result at or under this many characters is passed unchanged. */
export const SHELL_CAP_LIMIT = 20_000;
export const SHELL_CAP_HEAD = 4_000;
export const SHELL_CAP_TAIL = 12_000;
/** Most characters of failure lines kept from the cut middle; one line is kept to at most `FAILURE_LINE_MAX`. */
export const SHELL_CAP_FAILURES = 3_000;
const FAILURE_LINE_MAX = 300;
/** The largest file read back to cut from (OpenCode's own file of an output it had already cut); a bigger one is cut from what arrived. */
const MAX_READBACK_BYTES = 16 * 1024 * 1024;

// A line of the cut middle that reports a failure: a failed test, an error or exception of any named kind (TypeError, ValueError,
// NullPointerException, AssertionError), a stack frame, a panic, the start of a traceback, a pytest `E   ` line, a compile error
// (`file:line:col:`, `undefined:`), `npm ERR!`, a crash. A "0 failed" / "no errors" summary only counts for nothing when nothing else
// on the line matches: the phrase is blanked first, so "Tests: 0 failed, 3 errors" still reports the 3 errors.
const FAILURE = new RegExp(
  [
    "\\b(?:fail(?:ed|ure|ures)?|traceback|fatal|assertion)\\b",
    "\\w*(?:error|exception)s?\\b",
    "\\bpanick?(?:ed)?\\b",
    "\\bERR!",
    "segmentation fault",
    "\\bundefined:",
    "✗|✖|✘|×",
    "^\\s*not ok\\b",
    "^E\\s{2,}",
    "^\\s+at\\s.+:\\d+(?::\\d+)?\\)?\\s*$", // a stack frame: `    at parse (/app/parser.js:12:9)`
    "^\\S+\\.\\w+:\\d+:\\d+:", // a compiler's `./main.go:12:2: …`
  ].join("|"),
  "i",
);
const ZERO_SUMMARY = /\b(?:0|no|zero) (?:fail(?:ed|ures?)|errors?)\b/gi;

// OpenCode's own cut of an over-long shell result (it keeps the tail and names the file holding all of it).
const OPENCODE_NOTE = /\n?\[showing lines [^\]\n]*; full output saved to ([^\]\s]+)\]\s*$/;

const n = (x: number) => x.toLocaleString("en-US");

export interface CapResult {
  text: string;
  /** Characters cut from the middle. */
  cut: number;
}

/**
 * The capped form of `text`, or null when it is within the limit. `fullPath` is where the whole output can be read.
 * Pure: the same text gives the same bytes.
 */
export function capShellText(text: string, fullPath: string): CapResult | null {
  if (text.length <= SHELL_CAP_LIMIT) return null;
  let headEnd = SHELL_CAP_HEAD;
  if (isHighSurrogate(text.charCodeAt(headEnd - 1))) headEnd -= 1;
  let tailStart = text.length - SHELL_CAP_TAIL;
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart += 1;
  const head = text.slice(0, headEnd);
  const middle = text.slice(headEnd, tailStart);
  const tail = text.slice(tailStart);

  const kept: string[] = [];
  let used = 0;
  let dropped = 0;
  for (const raw of middle.split("\n")) {
    if (!FAILURE.test(raw.replace(ZERO_SUMMARY, ""))) continue;
    const line = raw.length > FAILURE_LINE_MAX ? `${raw.slice(0, FAILURE_LINE_MAX)}…` : raw;
    if (used + line.length + 1 > SHELL_CAP_FAILURES) {
      dropped += 1;
      continue;
    }
    kept.push(line);
    used += line.length + 1;
  }

  const total = n(text.length);
  const where = `Full output: ${fullPath} (read it there with offset/limit; do not run the command again).`;
  const more = dropped > 0 ? ` ${n(dropped)} more failure lines were not kept.` : "";
  const note =
    kept.length > 0
      ? `[Cut: ${n(middle.length)} of ${total} characters from the middle. The failure lines found in the cut part follow, then the last ${n(tail.length)} characters.${more} ${where}]`
      : `[Cut: ${n(middle.length)} of ${total} characters from the middle; no lines matching common failure words were kept; the full output is at ${fullPath} (read it there with offset/limit; do not run the command again).]`;
  const parts = [head, note];
  if (kept.length > 0) parts.push(kept.join("\n"), `[end of the cut part; the last ${n(tail.length)} characters follow]`);
  parts.push(tail);
  return { text: parts.join("\n"), cut: middle.length };
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** OpenCode's tool-output folder (its own cleanup removes `tool_<12 hex>…` files from it after 7 days; a job may read it). */
export function toolOutputDir(env: Record<string, string | undefined> = process.env): string {
  const data = env.XDG_DATA_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "share");
  return join(data, "opencode", "tool-output");
}

/** Writes a full copy and returns its path. Throws when it can't (the caller then leaves the result uncut). */
export function saveFullOutput(text: string, dir: string = toolOutputDir()): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `tool_${randomBytes(6).toString("hex")}`);
  writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  return path;
}

/** The trial arm of a session: "on" (cap), "off", or null (the record can't be read). */
export type ShellCapArm = "on" | "off" | null;

/** Wraps the plugin context's `session.get`: one read per session, the answer fixed for its life. A failed read is not cached. */
export function createShellCapArmLookup(get: (sessionID: string) => Promise<unknown>): (sessionID: string) => Promise<ShellCapArm> {
  const cache = new Map<string, ShellCapArm>();
  return async (sessionID) => {
    const hit = cache.get(sessionID);
    if (hit) return hit;
    try {
      const r: any = await get(sessionID);
      const info = r?.data ?? r;
      if (!info || typeof info !== "object") return null;
      // a session the box never stamped (a chat, a subagent) is not in the trial
      const arm: ShellCapArm = info.metadata?.manta?.shellCap === "on" ? "on" : "off";
      cache.set(sessionID, arm);
      if (cache.size > 500) cache.delete(cache.keys().next().value as string);
      return arm;
    } catch {
      return null;
    }
  };
}

/** The whole output from OpenCode's own file, or null (missing, unreadable, too big): the caller then cuts what arrived. */
export function readWholeOutput(path: string): string | null {
  try {
    if (statSync(path).size > MAX_READBACK_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export interface ShellCapDeps {
  armOf(sessionID: string): Promise<ShellCapArm>;
  save?(text: string): string;
  /** Reads OpenCode's own file of an output it already cut (default: from disk). */
  readFull?(path: string): string | null;
  log?(tag: string, fields: Record<string, unknown>): void;
}

export interface ToolAfterEvent {
  tool?: string;
  sessionID?: string;
  status?: string;
  result?: { output?: unknown; content?: Array<{ type?: string; text?: string }> };
}

export function createShellCap(deps: ShellCapDeps) {
  const save = deps.save ?? ((text: string) => saveFullOutput(text));
  const readFull = deps.readFull ?? readWholeOutput;

  /** Rewrites an over-long shell result in place; never throws (a failure leaves the result as OpenCode built it). */
  async function afterExecute(event: ToolAfterEvent): Promise<void> {
    try {
      if (event?.tool !== "shell" || event.status !== "completed") return;
      const content = event.result?.content;
      if (!Array.isArray(content)) return;
      const big = content.filter((part) => part?.type === "text" && typeof part.text === "string" && part.text.length > SHELL_CAP_LIMIT);
      if (big.length === 0) return; // the common case: nothing to ask about
      const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
      if (!sessionID || (await deps.armOf(sessionID)) !== "on") return;
      for (const part of big) {
        const original = part.text as string;
        const note = OPENCODE_NOTE.exec(original);
        // OpenCode already cut this one (it keeps only the last 51,200 bytes) and named the file holding all of it: cut from that file, so the
        // start and any failure in the part OpenCode dropped are kept too; when it can't be read the result is left alone. Otherwise the full text is
        // what we hold, so we keep a copy for the path.
        const fullPath = note ? note[1] : save(original);
        const body = note ? readFull(fullPath) : original;
        if (body === null) {
          // OpenCode's file can't be read back (gone, unreadable, over 16 MB): its own cut stays as it is
          deps.log?.("shell_cap_error", { msg: `couldn't read ${fullPath}; the result was left as OpenCode cut it` });
          continue;
        }
        const capped = capShellText(body, fullPath);
        if (!capped || capped.text.length >= original.length) continue;
        part.text = capped.text;
        const out = event.result?.output as any;
        if (out && typeof out === "object" && out.output === original) out.output = capped.text;
        else if (event.result && event.result.output === original) event.result.output = capped.text;
        deps.log?.("shell_cap", { before: original.length, after: capped.text.length, cut: capped.cut });
      }
    } catch (e) {
      deps.log?.("shell_cap_error", { msg: String((e as any)?.message ?? e) });
    }
  }

  return { afterExecute };
}

/** The production cap: the arm comes from the session record; only a failure is logged. */
export function createDefaultShellCap(ctx: any) {
  return createShellCap({
    armOf: createShellCapArmLookup((sessionID) => ctx.session.get({ sessionID })),
    log: (tag, fields) => {
      if (tag.endsWith("_error")) console.log(`[manta] ${tag} ${JSON.stringify(fields)}`);
    },
  });
}
