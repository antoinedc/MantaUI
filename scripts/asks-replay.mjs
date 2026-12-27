#!/usr/bin/env node
// Runs the reader's method over one window of the private replay exam, through the box's own one-shot (2026-12-27-asks-part-2-build §5).
// The list at each message is the one the exam's run had, so each decision is compared on the same input.
//
//   node scripts/asks-replay.mjs --window <window.json> --exam <A-run.jsonl> --out <private folder> [--check]
//
// --check calls no model: it rebuilds every packet and decision from the exam's logged answers and says whether they are the exam's.
// Everything read and written is private; only counts are printed.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { method } from "../src/server/asks/reader/method.mjs";
import { buildPacket, renderPacket } from "../src/server/asks/reader/packet.mjs";

const { values } = parseArgs({ options: { window: { type: "string" }, exam: { type: "string" }, out: { type: "string" }, check: { type: "boolean" } } });
if (!values.window || !values.exam || (!values.out && !values.check)) {
  console.error("usage: node scripts/asks-replay.mjs --window <window.json> --exam <A-run.jsonl> --out <private folder> [--check]");
  process.exit(2);
}
const messages = JSON.parse(readFileSync(values.window, "utf8"));
const exam = readFileSync(values.exam, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const letter = basename(values.window, ".json");
const lines = []; // the exam's list so far, in opening order

/** What the exam's view took as written since the person's previous message: in the chat, and in this session when that was longer ago. */
function eventsBefore(n) {
  if (!n) return [];
  const { t: now, s: session } = messages[n];
  const low = messages[n - 1].t;
  const previous = messages.slice(0, n).findLast((x) => x.s === session && x.t < now)?.t;
  return messages.slice(0, n)
    .flatMap((x) => x.events.map((e, j) => ({ e, i: x.i, j, same: x.s === session })))
    .filter(({ e, same }) => e.t < now && (e.t >= low || (same && previous !== undefined && (e.kind === "reply" || e.kind === "question") && e.t >= previous)))
    .sort((a, b) => a.e.t - b.e.t || a.i - b.i || a.j - b.j)
    .map(({ e, i, same }) => ({ kind: e.kind, after: i, other: !same, text: e.text, options: e.options, cut: e.cut }));
}

function packetAt(n) {
  const m = messages[n];
  const message = { number: n, text: m.text, attachments: m.attachments, cut: m.cut, questions: m.card_questions.filter((q) => q.t < m.t) };
  return buildPacket({ lines, message, events: eventsBefore(n) });
}

const summary = (acts) => ({ opened: acts.filter((a) => a.do === "open").length, joined: [...new Set(acts.filter((a) => a.do === "join").map((a) => a.line))].sort() });
const same = (a, b) => a.opened === b.opened && a.joined.join() === b.joined.join();

/** Put the exam's own decision on the list, through `decide`. */
function follow(n, record, packet) {
  if (!record.ok) return { acts: [] };
  const decided = method.decide(JSON.stringify(record.answer), packet);
  for (const act of decided.acts) {
    if (act.do === "open") {
      const id = `${letter}${lines.length + 1}`;
      lines.push({ ask: id, id, title: act.title, opening: act.opening, opened: n, last: n, state: "open" });
    } else {
      const line = lines.find((l) => l.ask === act.ask);
      line.last = n;
      line.state = "open";
    }
  }
  return decided;
}

let generate;
if (!values.check) {
  const oc = await import("../src/server/opencode.mjs");
  generate = (instruction) => oc.generateTextStrict({ instruction, model: method.model, signal: AbortSignal.timeout(60_000) });
  mkdirSync(values.out, { recursive: true, mode: 0o700 });
  writeFileSync(join(values.out, `${letter}.jsonl`), "", { mode: 0o600 });
}

const totals = { messages: 0, samePacket: 0, sameDecision: 0, valid: 0, retried: 0, agreed: 0, compared: 0, opened: 0, examOpened: 0, times: [], charsIn: 0, charsOut: 0 };
for (const [n, record] of exam.entries()) {
  const packet = packetAt(n);
  const { blocks, rest } = renderPacket(packet);
  totals.messages++;
  totals.samePacket += createHash("sha256").update(blocks.join("\n") + rest).digest("hex") === record.input;
  if (values.check) {
    const examSaid = summary((record.did ?? []).map((d) => (d.do === "open" ? { do: "open" } : { do: "join", line: d.line })));
    totals.sameDecision += same(summary(follow(n, record, packet).acts), examSaid);
    continue;
  }
  const started = Date.now();
  let problems = null;
  let raw = "";
  let acts = null;
  for (let attempt = 0; attempt < 2 && !acts; attempt++) {
    const instruction = method.build(packet, problems);
    totals.charsIn += instruction.length;
    try {
      raw = await generate(instruction);
    } catch (e) {
      problems = [`the call failed: ${e?.message ?? e}`];
      break;
    }
    totals.charsOut += raw.length;
    problems = method.check(raw, packet);
    totals.retried += attempt;
    if (!problems.length) acts = method.decide(raw, packet).acts;
  }
  const ms = Date.now() - started;
  totals.times.push(ms);
  const examActs = (record.did ?? []).map((d) => (d.do === "open" ? { do: "open" } : { do: "join", line: d.line }));
  if (acts) {
    totals.valid++;
    totals.opened += summary(acts).opened;
  }
  if (record.ok) {
    totals.compared++;
    totals.examOpened += summary(examActs).opened;
    totals.agreed += !!acts && same(summary(acts), summary(examActs));
  }
  appendFileSync(join(values.out, `${letter}.jsonl`), `${JSON.stringify({ n, version: method.version, packet, raw, problems: acts ? null : problems, acts, ms })}\n`);
  follow(n, record, packet);
  process.stdout.write(`\r${n + 1}/${exam.length}`);
}

const share = (a, b) => `${a}/${b} (${b ? ((100 * a) / b).toFixed(1) : "0.0"}%)`;
console.log(`\n${method.version}, ${totals.messages} messages; same input as the exam: ${share(totals.samePacket, totals.messages)}`);
if (values.check) console.log(`same decision from the exam's answers: ${share(totals.sameDecision, totals.messages)}`);
else {
  const sorted = totals.times.sort((a, b) => a - b);
  const at = (q) => ((sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0) / 1000).toFixed(1);
  // The one-shot reports no usage, so tokens are estimated at four characters each and priced without any cache.
  const inTokens = Math.round(totals.charsIn / 4);
  const outTokens = Math.round(totals.charsOut / 4);
  console.log(`valid after one retry: ${share(totals.valid, totals.messages)}; retried ${totals.retried}`);
  console.log(`agreement with the exam (same number of new lines, same lines joined): ${share(totals.agreed, totals.compared)}; new lines ${totals.opened}, exam ${totals.examOpened}`);
  console.log(`time: median ${at(0.5)} s, 95th percentile ${at(0.95)} s`);
  console.log(`tokens (estimated): ${inTokens} in, ${outTokens} out; about $${((inTokens * 5 + outTokens * 20) / 1e6).toFixed(2)} at list price without cache`);
}
