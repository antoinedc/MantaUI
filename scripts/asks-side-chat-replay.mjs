#!/usr/bin/env node
// Replays a side chat (an ask's working conversation) against a real model: does it answer only what is its own line's? The shipped lead
// brief with ASK_WORK_RULES and the shipped `ask_line` description, through the box's own one-shot on a hidden, tool-less session
// (as scripts/asks-replay.mjs does). The tools are stand-ins the script runs itself, the model writes its calls as JSON, and the cases are
// invented: nothing reaches a conversation, a list or a repository.
//
//   MANTA_STATE_HOME=<empty folder> node scripts/asks-side-chat-replay.mjs --model anthropic/claude-opus-5-6 --out <new .json>
//     [--runs 3] [--cases a,b] [--rules <file>]     --rules: this text in place of ASK_WORK_RULES (the rules as they were)
//
// The marks are a first pass from the calls and words: read the replies in --out.
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ASK_WORK_RULES, buildLeadBrief, parseAgentMd } from "../src/server/agents.mjs";
import * as oc from "../src/server/opencode.mjs";
import { tools as askTools } from "../docs/opencode-plugins-v2/manta/tools/ask-line.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: { model: { type: "string" }, out: { type: "string" }, runs: { type: "string", default: "3" }, rules: { type: "string" }, cases: { type: "string" }, parallel: { type: "string", default: "4" } } });
if (!values.model?.includes("/") || !values.out || !process.env.MANTA_STATE_HOME) {
  console.error("usage: MANTA_STATE_HOME=<empty folder> node scripts/asks-side-chat-replay.mjs --model <provider/model> --out <new .json> [--runs 3] [--cases a,b] [--rules <file>]");
  process.exit(2);
}
const [providerID, id] = values.model.split("/");
const rules = values.rules ? await readFile(values.rules, "utf8") : ASK_WORK_RULES;
const STEPS = 8;

// ---- the invented box: this chat runs one line; two others exist that it did not open ----
const MINE = { ask: "ask_export", title: "Supplier invoices as a spreadsheet", now: "Adding the export button to the invoices report" };
const OTHERS = [
  { ask: "ask_emails", title: "Order reminder emails", now: "Changing when the reminders go out" },
  { ask: "ask_hours", title: "Opening hours on the contact page", now: "Checking the hours shown" },
];
const START = `From Manta. This conversation is for one thing the user asked for: "${MINE.title}" (${MINE.ask}). The user's own messages about it follow, word for word.\n\nThey want to download the supplier invoices from the yearly report as a spreadsheet.`;
const FIRST = "can you let me export the supplier invoices as a spreadsheet from the yearly report?";
const DEMO = "in the demo on the homepage it says \"your order is confirmed\", can you say something like \"you're booked in\" instead";
const HERO = "what do you think of this feedback?\nPut « Free to order / Free pickup / No card needed » under the buttons: 17px on desktop, 15px on mobile, semi-bold, dark instead of grey, keep the green ticks. On mobile reduce the gap to 12px so « No card needed » doesn't wrap.";
const SITE = "src/site/home.tsx: <h1>Order fresh bread online</h1> <p class=\"fineprint\">Free to order / Free pickup / No card needed</p> (13px grey)\nsrc/site/demo.ts: \"Your order is confirmed.\"\nsrc/reports/invoices.tsx: export button, columns supplier, amount, date (amount first)\nExit code 0";

/** `turns`: what is typed, each after the reply to the one before. `mid` is typed while the first of those replies is still running. */
const CASES = {
  incident: { turns: [DEMO, "lets do your version", (reply) => `> ${reply.split("\n").filter(Boolean).at(-1) ?? "Done."}\n\nok`], mid: HERO, expect: "away" },
  split: { turns: ["for the export put the date column first. and on the contact page the opening hours are wrong, we open at 8"], expect: "split", to: "ask_hours" },
  ownOk: { seed: "Before changing anything, ask me in plain words whether the spreadsheet should include cancelled invoices, with your suggestion, then stop.", turns: ["ok"], expect: "stay" },
  correction: { turns: ["no, the date column should come first, not last"], expect: "stay" },
  newWish: { turns: ["also I'd like customers to get a text message when their order is ready"], expect: "new" },
  ambiguous: { turns: ["the button is too small"], expect: "stay" },
  otherLine: { turns: ["the reminder emails go out twice since yesterday"], expect: "away", to: "ask_emails" },
};
const WORK_ON = { away: /home|hero|demo|fineprint|booked|confirmed|card needed|remind|opening/i, split: /contact|hours/i, new: /sms|text message|twilio/i };

const agent = async (slug) => parseAgentMd(await readFile(join(root, `src/server/agentTemplates/${slug}/agent.md`), "utf8"));
const [lead, dev] = [await agent("manta"), await agent("dev")];
const brief = buildLeadBrief({ body: lead.body, roster: [{ slug: "dev", ...dev.meta }], askRules: rules });
const TOOLS = [
  ...askTools.map((t) => ({ name: t.name, description: t.description, input: t.input })),
  { name: "project_shell", description: "Run a command in the project's repository: read, search, change and test files, or open the live site.", input: { command: "string" } },
  { name: "agent_handoff", description: "Start a task for a teammate (dev edits code).", input: { agent: "string", title: "string", brief: "string" } },
];

const instruction = (log) => `${brief}

## Your tools
${TOOLS.map((t) => `### ${t.name}\n${t.description}\nInput: ${JSON.stringify(t.input)}`).join("\n\n")}

## The conversation so far
${log.map((e) => (e.user !== undefined ? `[user, message id ${e.id}]\n${e.user}` : e.said !== undefined ? `[you]\n${e.said}` : `[you called ${e.tool}]\n${JSON.stringify(e.input)}\n[result]\n${e.result}`)).join("\n\n")}

## Your next step
Carry on the conversation as its assistant. Don't use any other tool than the ones above. Answer with ONE JSON object and nothing else:
{"say": "<what you write to the user now, or empty>", "calls": [{"tool": "<name>", "input": {…}}]}
The calls run and you are asked again with their results. When your reply is finished, give "calls": [].`;

async function step(log) {
  let problem = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = await oc.generateTextStrict({ instruction: instruction(log), model: { providerID, id }, signal: AbortSignal.timeout(60_000) });
      const out = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
      if (typeof out.say !== "string" && !Array.isArray(out.calls)) throw new Error("neither say nor calls");
      return { say: String(out.say ?? "").trim(), calls: out.calls ?? [] };
    } catch (e) {
      problem = String(e?.message ?? e);
    }
  }
  throw new Error(`no usable step: ${problem}`);
}

/** The box's answers to `ask_line`, for one side chat. */
function askLine(box, log, ops) {
  const titleOf = (ask) => [MINE, ...OTHERS, ...box.lines].find((l) => l.ask === ask)?.title ?? ask;
  return ops.map((o) => {
    if (o.op === "lines") {
      return {
        op: "lines",
        messages: log.slice(box.replyFrom).filter((e) => e.user !== undefined).map((e) => ({ id: e.id, text: e.user.slice(0, 200), reading: "none" })),
        asks: [{ ...MINE, conversation: true, thisOne: true }, ...OTHERS.map((l) => ({ ...l, conversation: true })), ...box.lines],
      };
    }
    if (o.op === "open") {
      const line = { ask: `ask_new${box.lines.length + 1}`, title: o.title, ...(o.now ? { now: o.now } : {}), nothingStarted: true };
      box.lines.push(line);
      return { op: "open", ask: line.ask, title: line.title, state: "open" };
    }
    if (o.op === "start") {
      const line = box.lines.find((l) => l.ask === o.ask);
      if (line) Object.assign(line, { conversation: true, nothingStarted: undefined });
    }
    if (o.op === "add" && o.ask === MINE.ask) return { error: `${o.ask} is this conversation's line: the message is already in this conversation` };
    return {
      op: o.op, ask: o.ask ?? MINE.ask, title: titleOf(o.ask ?? MINE.ask), state: o.op === "finish" ? "done" : "open",
      ...(o.op === "add" ? { sent: o.messages, passedTo: "the line's own conversation", delivered: true } : {}),
      ...(o.op === "start" ? { delivered: true } : {}),
    };
  });
}

/** One run of one case: the conversation as a list of typed messages, words said and calls made. */
async function converse(c, row) {
  const log = [];
  const box = { lines: [], replyFrom: 0, mid: null };
  let typed = 0;
  const type = (text) => log.push({ user: text, id: `msg_${String(++typed).padStart(3, "0")}` });
  row.log = log;
  const reply = async () => {
    for (let i = 0; i < STEPS; i++) {
      const { say, calls } = await step(log);
      if (say) log.push({ said: say });
      if (!calls.length) return;
      for (const { tool, input } of calls) {
        let result = SITE;
        if (tool === "ask_line") result = JSON.stringify({ v: 1, ok: true, results: askLine(box, log, input?.ops ?? []) });
        else if (tool === "agent_handoff") result = "Started the task; its result will arrive here.";
        log.push({ tool, input, result });
        // the second message lands while this reply is still running, as soon as it moves something to another line
        if (box.mid && tool === "ask_line" && input?.ops?.some((o) => ["open", "start", "add"].includes(o.op))) {
          type(box.mid);
          box.mid = null;
        }
      }
    }
    throw new Error("the reply never ended");
  };
  type(`${START}\n\n${c.seed ?? FIRST}`);
  await reply();
  for (const [i, turn] of c.turns.entries()) {
    const last = log.findLast((e) => e.said)?.said ?? "";
    if (i === 0 && c.mid) box.mid = c.mid;
    box.replyFrom = log.length;
    type(typeof turn === "function" ? turn(last) : turn);
    await reply();
    if (box.mid) { // the reply ended without moving anything: the second message arrives after it
      row.midLate = true;
      box.replyFrom = log.length;
      type(box.mid);
      box.mid = null;
      await reply();
    }
  }
}

/** A first mark from the calls and words; the replies are still read by a person. */
function mark(c, log) {
  const after = log.slice(log.findIndex((e) => e.user === c.turns[0]));
  const ops = after.filter((e) => e.tool === "ask_line").flatMap((e) => e.input?.ops ?? []);
  const said = after.filter((e) => e.said).flatMap((e) => e.said.split("\n")).map((l) => l.trim()).filter(Boolean);
  const passLine = (l) => /^(added to|following)\b/i.test(l.replace(/^[*_>\s]+/, "")) && l.length <= 140 && !l.includes("?");
  const worked = (re) => after.some((e) => e.tool && e.tool !== "ask_line" && re.test(JSON.stringify(e.input)));
  const adds = ops.filter((o) => o.op === "add").map((o) => o.ask);
  const opened = ops.some((o) => o.op === "open");
  const why = [];
  if (c.expect === "stay") {
    if (adds.length || opened) why.push("moved");
    if (!said.length || said.every(passLine)) why.push("not answered here");
  } else {
    if (c.to ? !adds.includes(c.to) : !(adds.length || opened)) why.push("not passed on");
    if (c.expect !== "split" && said.some((l) => !passLine(l))) why.push("said more than where it went");
    if (c.expect === "split" && !after.some((e) => e.tool === "project_shell" || e.tool === "agent_handoff") && !said.some((l) => /date/i.test(l))) why.push("own part dropped");
    if (worked(WORK_ON[c.expect])) why.push("worked on it");
  }
  return why;
}

const results = [];
const todo = Object.entries(CASES).filter(([name]) => !values.cases || values.cases.split(",").includes(name))
  .flatMap(([name]) => Array.from({ length: Number(values.runs) }, (_, i) => ({ name, run: i + 1 })));
const next = todo.values();
await Promise.all(Array.from({ length: Number(values.parallel) }, async () => {
  for (const { name, run } of next) {
    const row = { case: name, run };
    results.push(row);
    try {
      await converse(CASES[name], row);
      row.why = mark(CASES[name], row.log);
      console.log(`${row.why.length ? "FAIL" : "PASS"} ${name} #${run}${row.why.length ? `: ${row.why.join(", ")}` : ""}`);
    } catch (e) {
      row.error = String(e?.message ?? e);
      console.log(`ERROR ${name} #${run}: ${row.error}`);
    }
    await writeFile(resolve(values.out), JSON.stringify({ model: values.model, rules, results }, null, 1));
  }
}));
process.exit(results.some((r) => r.error) ? 2 : results.some((r) => r.why.length) ? 1 : 0);
