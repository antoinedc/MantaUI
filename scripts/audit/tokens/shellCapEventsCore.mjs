// The pure half of the shell-output cap trial's per-result report (design: docs/reviews/2026-12-20-fix-design-shell-cap-verdict-measurement.md,
// choice C). shellCapEvents.mjs feeds it the trial's sessions from OpenCode's store (shellCapScan.mjs); no I/O here.
//
// An EVENT is one shell result whose uncut size is over 20,000 characters, in a session of the trial ("on": the cap cuts it; "off": it is passed as
// OpenCode built it). Per event:
//   saved carry  on: (what OpenCode alone would have passed - what the cap passed) of text, priced with the carry function the audit already
//                uses (written once, read by each later request until the next compaction). What OpenCode alone passes is min(the full size, its own
//                cut); the full size is in the cap's note. off: the same figure as "would have saved": the cap's own function (shellCap.ts) is run
//                on the result as stored, so the size it would have passed is exact (an off result OpenCode already cut is cut again from what
//                it kept: the failure lines it would keep from the part OpenCode dropped are not counted, so the figure is slightly low).
//   re-run       the same command (whitespace normalised) is run again in the same session within the next 10 shell calls.
//   file reads   (on) later calls in the session that name the note's path; "without range" = a `read` with neither offset nor limit.
//   failures     (on) the note says failure lines were found in the cut part: the next 5 calls are checked for reading the file, re-running the
//                command, or naming a file path / the start of a failure line the note kept.

import { capShellText, SHELL_CAP_HEAD, SHELL_CAP_LIMIT } from "../../../docs/opencode-plugins-v2/manta/lib/shellCap.ts";
import { newcombeDiff, wilson } from "./ciCore.mjs";

/** A shell result's text is kept by the scan when it is longer than this (a capped result is at most ~19,500 characters). */
export const KEEP_TEXT_OVER = 15_000;
/**
 * What OpenCode passes of a result it cuts itself: its last 51,200 bytes (comment in shellCap.ts at "OpenCode already cut this one") plus its own
 * note line, measured on a live result 2026-12-20: 51,369 characters passed = 51,200 + 169.
 */
export const OPENCODE_KEPT_CHARS = 51_200;
export const OPENCODE_NOTE_CHARS = 170;
/** A path the size of the cap's real ones, for sizing what the cap would have passed on an "off" result. */
const REFERENCE_PATH = "/home/dev/.local/share/opencode/tool-output/tool_000000000000";
const RERUN_WINDOW = 10;
const FAILURE_WINDOW = 5;
const OPENCODE_NOTE = /\[showing lines [^\]\n]*; full output saved to [^\]\s]+\]\s*$/;
const num = (s) => Number(String(s).replace(/,/g, ""));

/** What the cap's note says, or null when the text is not a result the cap cut. The note follows the first 4,000 characters, which anchors it against output that prints one. */
export function parseCapNote(text) {
  const at = text.indexOf("\n[Cut: ", SHELL_CAP_HEAD - 10);
  if (at < 0 || at > SHELL_CAP_HEAD + 10) return null;
  const lineEnd = text.indexOf("\n", at + 1);
  const line = text.slice(at + 1, lineEnd < 0 ? text.length : lineEnd);
  const m = /^\[Cut: ([\d,]+) of ([\d,]+) characters from the middle[.;]/.exec(line);
  const p = /(?:Full output: |the full output is at )(\S+) \(read it/.exec(line);
  if (!m || !p) return null;
  let failureLines = [];
  if (line.includes("The failure lines found in the cut part follow")) {
    const end = text.indexOf("\n[end of the cut part; the last", lineEnd);
    if (end > 0) failureLines = text.slice(lineEnd + 1, end).split("\n").filter(Boolean);
  }
  const dropped = /(\d[\d,]*) more failure lines were not kept/.exec(line);
  return { cut: num(m[1]), total: num(m[2]), path: p[1], failureLines, failureDropped: dropped ? num(dropped[1]) : 0 };
}

/** What a later call would have to contain to be acting on a kept failure line: a file path in it, or the line's first 40 characters. */
export function failureMarkers(lines) {
  const out = new Set();
  for (const line of lines) {
    for (const m of line.matchAll(/[\w.@~-]*\/[\w./@~-]+/g)) {
      const p = m[0].replace(/:\d+(?::\d+)?$/, "");
      if (p.length >= 6) out.add(p);
    }
    const head = line.trim().slice(0, 40);
    if (head.length >= 20) out.add(head);
  }
  return [...out];
}

const isShell = (c) => c.name === "shell" || c.name === "bash";
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/**
 * One session's events. `session`: `{ sid, arm, calls }`; `calls` in order, each `{ seq, i, t, name, cmd, input, out, text, ranged }` (seq: the message it
 * arrived in; cmd: a shell call's whitespace-normalised command; input: the call's input as JSON, cut short; out: result characters; text: the
 * result's text when it is a shell result of more than KEEP_TEXT_OVER characters; ranged: a `read` with offset or limit). `from` / `to` (ms): only a
 * result that arrived in the window is an event; later calls are looked at wherever they fall. `carry(sid, seq, chars)` prices text.
 */
export function eventsOfSession(session, { carry, from = 0, to = Infinity }) {
  const { sid, arm, calls } = session;
  const events = [];
  calls.forEach((call, p) => {
    if (!isShell(call) || call.t < from || call.t >= to) return;
    let cap = null;
    let uncut;
    let saved = 0;
    if (arm === "on") {
      cap = call.text ? parseCapNote(call.text) : null;
      if (cap) {
        uncut = cap.total;
        saved = Math.max(0, Math.min(cap.total, OPENCODE_KEPT_CHARS + OPENCODE_NOTE_CHARS) - call.out);
      } else if (call.out > SHELL_CAP_LIMIT) uncut = call.out;
      else return;
    } else {
      if (call.out <= SHELL_CAP_LIMIT) return;
      uncut = call.out;
      const would = call.text ? capShellText(call.text, REFERENCE_PATH) : null;
      saved = would ? Math.max(0, call.out - would.text.length) : 0;
    }
    const event = {
      sid, arm, seq: call.seq, t: call.t, day: dayOf(call.t),
      capped: !!cap, uncutChars: uncut, passedChars: call.out, savedChars: saved, savedUsd: saved ? carry(sid, call.seq, saved) : 0,
      // an "off" result carries OpenCode's own note; an "on" one lost it to the cap's, but its full size says whether OpenCode would have cut it
      openCodeCut: cap ? cap.total > OPENCODE_KEPT_CHARS : !!call.text && OPENCODE_NOTE.test(call.text),
      reRun: false, reads: 0, readsWithoutRange: 0, failureLines: 0, failureDropped: 0, follow: null,
    };
    if (call.cmd) {
      let seen = 0;
      for (let q = p + 1; q < calls.length && seen < RERUN_WINDOW; q++) {
        if (!isShell(calls[q])) continue;
        seen++;
        if (calls[q].cmd === call.cmd) {
          event.reRun = true;
          break;
        }
      }
    }
    if (cap) {
      for (let q = p + 1; q < calls.length; q++) {
        if (!calls[q].input.includes(cap.path)) continue;
        event.reads++;
        if (calls[q].name === "read" && !calls[q].ranged) event.readsWithoutRange++;
      }
      event.failureLines = cap.failureLines.length;
      event.failureDropped = cap.failureDropped;
      if (cap.failureLines.length > 0 || cap.failureDropped > 0) {
        const markers = failureMarkers(cap.failureLines);
        const next = calls.slice(p + 1, p + 1 + FAILURE_WINDOW);
        event.follow = {
          read: next.some((c) => c.input.includes(cap.path)),
          reRun: !!call.cmd && next.some((c) => isShell(c) && c.cmd === call.cmd),
          acted: next.some((c) => markers.some((m) => c.input.includes(m))),
        };
      }
    }
    events.push(event);
  });
  return events;
}

const blank = () => ({
  events: 0, capped: 0, notCut: 0, openCodeCut: 0, savedChars: 0, savedUsd: 0, reRuns: 0,
  readEvents: 0, reads: 0, readsWithoutRange: 0,
  withFailures: 0, failuresDropped: 0, followRead: 0, followReRun: 0, followActed: 0, followAny: 0,
  perDay: {},
});

/** Totals per arm, per day, and the sessions to sample by hand. `events`: eventsOfSession's output over all sessions. */
export function summarizeEvents(events, { sampleSize = 10 } = {}) {
  const arms = { on: blank(), off: blank() };
  const flagged = [];
  const rest = [];
  for (const e of events) {
    const a = arms[e.arm];
    a.events++;
    if (e.capped) a.capped++;
    else if (e.arm === "on") a.notCut++;
    if (e.openCodeCut) a.openCodeCut++;
    a.savedChars += e.savedChars;
    a.savedUsd += e.savedUsd;
    if (e.reRun) a.reRuns++;
    if (e.reads > 0) a.readEvents++;
    a.reads += e.reads;
    a.readsWithoutRange += e.readsWithoutRange;
    const day = (a.perDay[e.day] ??= { events: 0, savedUsd: 0 });
    day.events++;
    day.savedUsd += e.savedUsd;
    if (e.follow) {
      a.withFailures++;
      if (e.failureDropped > 0) a.failuresDropped++;
      if (e.follow.read) a.followRead++;
      if (e.follow.reRun) a.followReRun++;
      if (e.follow.acted) a.followActed++;
      const any = e.follow.read || e.follow.reRun || e.follow.acted;
      if (any) a.followAny++;
      (any ? flagged : rest).push({ sid: e.sid, seq: e.seq, ...e.follow, dropped: e.failureDropped });
    }
  }
  const reRunDiff = newcombeDiff(arms.on.reRuns, arms.on.events, arms.off.reRuns, arms.off.events);
  return { on: arms.on, off: arms.off, reRunDiff, failureSample: [...flagged, ...rest].slice(0, sampleSize) };
}

const usd = (x) => `$${x.toFixed(2)}`;
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const signed = (x) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}`;

/** The report's lines. `windowText` names the window the numbers cover. */
export function renderEvents(summary, windowText) {
  const { on, off, reRunDiff, failureSample } = summary;
  const rate = (x, n) => {
    const w = wilson(x, n);
    return `${x}/${n} = ${pct(w.p)} (95% CI ${pct(w.lo)}–${pct(w.hi)})`;
  };
  const lines = [`Shell results over 20,000 characters (uncut size), per arm. ${windowText}`];
  lines.push(`   on : ${on.events} results; ${on.capped} cut by the cap, ${on.notCut} passed uncut; ${on.openCodeCut} OpenCode had cut first`);
  lines.push(`   off: ${off.events} results; ${off.openCodeCut} OpenCode had cut first`);
  lines.push(`   saved carry  on: ${usd(on.savedUsd)} from ${Math.round(on.savedChars / 1e3)}k characters;  off ("would have saved"): ${usd(off.savedUsd)} from ${Math.round(off.savedChars / 1e3)}k characters`);
  for (const day of [...new Set([...Object.keys(on.perDay), ...Object.keys(off.perDay)])].sort()) {
    const o = on.perDay[day] ?? { events: 0, savedUsd: 0 };
    const f = off.perDay[day] ?? { events: 0, savedUsd: 0 };
    lines.push(`      ${day} (UTC)  on ${o.events} results, ${usd(o.savedUsd)} saved;  off ${f.events} results, ${usd(f.savedUsd)} would have saved`);
  }
  lines.push(`   re-run of the same command within 10 shell calls:  on ${rate(on.reRuns, on.events)};  off ${rate(off.reRuns, off.events)}`);
  lines.push(reRunDiff ? `      on minus off: ${signed(reRunDiff.diff)} points (95% CI ${signed(reRunDiff.lo)} … ${signed(reRunDiff.hi)})` : "      on minus off: n/a (an arm has no results)");
  lines.push(`   later calls naming the note's path (on): ${on.reads} calls in ${on.readEvents} of ${on.capped} cut results; ${on.readsWithoutRange} were a read with no offset or limit`);
  lines.push(`   failure lines in the cut part (on): ${on.withFailures} results; ${on.failuresDropped} had more failure lines than the note keeps; in the next 5 calls: ${on.followRead} read the file, ${on.followReRun} re-ran the command, ${on.followActed} named a file or failure line the note kept (${on.followAny} any)`);
  if (failureSample.length) {
    lines.push("   sessions to sample by hand (a follow-up first), session / message / read / re-ran / acted / lines not kept:");
    for (const s of failureSample) lines.push(`      ${s.sid} seq ${s.seq}  ${s.read ? "read" : "-"} ${s.reRun ? "re-ran" : "-"} ${s.acted ? "acted" : "-"}  ${s.dropped}`);
  }
  return lines;
}
