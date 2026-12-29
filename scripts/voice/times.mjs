// The times of the voice calls in one log file (`~/.manta/voice-log/<day>.jsonl`), per command: how long to the first answer sound
// (`answerMs`), the longest silence before it (`silenceMs`), and how many answers were partial, late or cut. For the open mockup, also what
// its second choice and the press took (`pickMs`, `windowMs`). Prints no words.
//
//   node scripts/voice/times.mjs ~/.manta/voice-log/<day>.jsonl
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/voice/times.mjs <file.jsonl>");
  process.exit(1);
}

const commands = new Map();
const of = (name) => {
  if (!commands.has(name)) commands.set(name, { count: 0, answerMs: [], silenceMs: [], partial: 0, late: 0, cut: 0 });
  return commands.get(name);
};
const turns = new Map(); // turn number → its command; numbers start again with each call
const cut = new Set(); // turns already counted as cut
const mockup = { count: 0, pickMs: [], windowMs: [] };
let unreadable = 0;

for (const text of readFileSync(file, "utf8").split("\n")) {
  if (!text) continue;
  let line;
  try {
    line = JSON.parse(text);
  } catch {
    unreadable++;
    continue;
  }
  if (line.event === "mockup") {
    mockup.count++;
    if (typeof line.pickMs === "number") mockup.pickMs.push(line.pickMs);
    if (typeof line.windowMs === "number") mockup.windowMs.push(line.windowMs);
  } else if (line.event === "ended") {
    turns.clear();
    cut.clear();
  } else if (line.event === "turn" && line.result) {
    turns.set(line.turn, line.result);
    const c = of(line.result);
    c.count++;
    if (typeof line.answerMs === "number") c.answerMs.push(line.answerMs);
    if (typeof line.silenceMs === "number") c.silenceMs.push(line.silenceMs);
    if (line.answered === "partial") c.partial++;
  } else if (line.event === "sound" && turns.has(line.turn) && ["answer", "partial", "late"].includes(line.kind)) {
    const c = of(turns.get(line.turn));
    if (line.kind === "late") c.late++;
    // counted once per turn, and only when some of it had been heard
    if (line.cut && line.firstSoundMs !== null && !cut.has(line.turn)) {
      cut.add(line.turn);
      c.cut++;
    }
  }
}

const spread = (values) => {
  if (!values.length) return "median - max -";
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length / 2;
  const median = Number.isInteger(half) ? Math.round((sorted[half - 1] + sorted[half]) / 2) : sorted[Math.floor(half)];
  return `median ${median} max ${sorted.at(-1)}`;
};

for (const [name, c] of [...commands].sort(([a], [b]) => a.localeCompare(b))) {
  console.log(`${name}: count ${c.count} | answerMs ${spread(c.answerMs)} | silenceMs ${spread(c.silenceMs)} | partial ${c.partial} late ${c.late} cut ${c.cut}`);
}
if (mockup.count) console.log(`mockup second choice: count ${mockup.count} | pickMs ${spread(mockup.pickMs)} | windowMs ${spread(mockup.windowMs)}`);
if (unreadable) {
  console.error(`${unreadable} line(s) couldn't be read`);
  process.exitCode = 1;
}
