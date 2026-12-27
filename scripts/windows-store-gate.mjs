#!/usr/bin/env node
// windows-store-gate.mjs — the verdict of the window record beside tmux (docs/repo-notes/windows-store.md). The server's
// log on stdin; prints PASS, FAIL or NOT PROVEN, the counts, each failing line and the operations never seen.
// Exit 0 on PASS, 1 otherwise. The 24 hours are the caller's `journalctl --since`. Takes both modes: a `diff` line with
// `mode=decide` is judged by "decide"'s rule (any difference on a chat window, unless a repair fixed a lost one).
//
//   journalctl --user -u manta-server --since "<start>" -o cat | node scripts/windows-store-gate.mjs
import { createInterface } from "node:readline";
import { isFailingDiff, OPERATIONS } from "../src/server/windowsStore.mjs";

const NEEDED = { compared: 10_000, opened: 20, closed: 20, newChat: 5, restarts: 2 };
const OPENS = ["new-session", "new-window", "chat-window"];
const CLOSES = ["kill-window", "kill-session"]; // commands: a closed workspace counts once

const counts = { compared: 0, opened: 0, closed: 0, newChat: 0, restarts: 0 };
const ops = new Map();
const failing = [];
let repairs = 0;
const lost = []; // "decide": chat windows tmux lost, waiting for their repair

for await (const line of createInterface({ input: process.stdin })) {
  const at = line.indexOf("[windows] ");
  if (at < 0) continue;
  const [word, ...rest] = line.slice(at + "[windows] ".length).split(" ");
  const field = Object.fromEntries(rest.map((part) => part.split("=")));
  if (word === "diff" && field.mode === "decide") {
    if (field.chat !== "1" || field.kind === "active") continue;
    if (field.kind === "extra") for (let i = 0; i < Number(field.n); i++) lost.push(line);
    else failing.push(line);
  } else if (word === "diff") {
    if (isFailingDiff(field.origin, field.kind, field.chat === "1")) failing.push(line);
  } else if (word === "repaired") {
    repairs += Number(field.n);
    lost.splice(0, Number(field.n));
  } else if (word === "unrepaired") {
    failing.push(line);
  } else if (word === "sum") {
    counts.compared += Number(field.compared);
    if (Number(field.saveFailed) > 0 || Number(field.unrepaired ?? 0) > 0) failing.push(line);
    for (const part of (field.ops ?? "").split(",").filter(Boolean)) {
      const [op, n] = part.split(":");
      ops.set(op, (ops.get(op) ?? 0) + Number(n));
    }
  } else if (word === "save-failed" || (word === "off" && field.reason === "error")) {
    failing.push(line);
  } else if (word === "start" && (field.compared !== undefined || rest[0] === "decide")) {
    counts.restarts++;
  }
}

failing.push(...new Set(lost));

const total = (words) => words.reduce((n, op) => n + (ops.get(op) ?? 0), 0);
counts.opened = total(OPENS);
counts.closed = total(CLOSES);
counts.newChat = total(["new-chat"]);

const short = Object.keys(NEEDED).filter((k) => counts[k] < NEEDED[k]);
const verdict = failing.length ? "FAIL" : short.length ? "NOT PROVEN" : "PASS";
console.log(verdict);
console.log(Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(" "));
if (repairs) console.log(`repaired=${repairs}`);
if (short.length) console.log(`too few: ${short.map((k) => `${k} (${counts[k]} of ${NEEDED[k]})`).join(", ")}`);
for (const line of failing) console.log(line);
console.log(`never seen: ${OPERATIONS.filter((op) => !ops.has(op)).join(", ") || "none"}`);
process.exitCode = verdict === "PASS" ? 0 : 1;
