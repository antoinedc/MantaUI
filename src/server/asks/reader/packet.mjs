// What the reader sees of one message (2026-12-27-asks-part-2-build §5), as version A of the replay exam saw it: the message cut into
// numbered sentences, what the assistant wrote since the user's previous message, and a bounded list of lines. Pure.

const RECENT = 40;
const OLDER = 5;
const OPENING = 200;
const ACCEPTED = 160;
const REPLY_CAP = 2500;
const USER_CAP = 6000;

const STOP = new Set("the a an and or of to in on for with from by at is it its as be are was were not no new our your my this that these those all one into out up so do does did can could we you i they he she them how why what when which should would will have has had there here also just like please yes ok okay if but then than now more about make".split(" "));
const WORD = /[\p{L}\p{N}_]+/gu;
const words = (s) => s.toLowerCase().match(WORD) ?? [];
export const flat = (s) => words(s).join(" ");
const stems = (s) => new Set(words(s).filter((w) => !STOP.has(w) && [...w].length > 2).map((w) => [...w].slice(0, 6).join("")));
const cut = (s, max) => {
  const all = [...s];
  return all.length > max ? all.slice(0, max).join("") : s;
};

export function sentences(text) {
  const out = [];
  for (const line of text.split("\n")) {
    for (const s of line.split(/(?<=[.!?])\s+(?=\S)/)) if (/[\p{L}\p{N}_]/u.test(s)) out.push(s.trim());
  }
  return out.length ? out : text.trim() ? [text.trim()] : [];
}

const CARD = /^\s*Answer from the user to (?:your|the) question "(.+?)"(?: from your earlier task “[^”]*”)?: ?(.*)$/;
const SEP = /"(?: from your earlier task “[^”]*”)?: ?/g;
const label = (o) => (typeof o === "string" ? o : String(o?.label ?? ""));
export const fullOption = (o) => (o && typeof o === "object" && o.description ? `${o.label}: ${o.description}` : label(o));

/** `[question text, the question as it was asked or null, the answer]`, or null when the line answers no card. */
function card(line, questions) {
  const m = CARD.exec(line);
  if (!m) return null;
  for (const q of [...questions].sort((a, b) => b.text.length - a.text.length)) {
    const at = line.indexOf(`"${q.text}`);
    if (at < 0) continue;
    SEP.lastIndex = at + 1 + q.text.length;
    if (SEP.exec(line)) return [q.text, q, line.slice(SEP.lastIndex)];
  }
  const asked = m[1].replace(/…+$/, "").trimEnd();
  const q = asked ? questions.find((x) => x.text.startsWith(asked)) : undefined;
  return [q ? q.text : m[1], q ?? null, m[2]];
}

/** The message cut into typed text, card answers, quotes, page notes and page data. */
function cutParts(text, questions) {
  const out = [];
  let block = false;
  const add = (kind, line, fresh = false) => {
    if (fresh || !out.length || out.at(-1).kind !== kind) out.push({ kind, lines: [] });
    out.at(-1).lines.push(line);
  };
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (block) {
      add("data", line);
      block = !s.startsWith("```");
      continue;
    }
    const c = card(line, questions);
    if (c) {
      const [question, q, answer] = c;
      const labels = (q?.options ?? []).map(label).sort((a, b) => b.length - a.length);
      const chosen = [];
      let rest = answer;
      while (rest) {
        const hit = labels.find((x) => x && (rest === x || rest.startsWith(`${x}, `)));
        if (!hit) break;
        chosen.push(hit);
        rest = rest.slice(hit.length + 2);
      }
      out.push({ kind: "card", lines: rest ? [rest] : [], question, chosen, options: (q?.options ?? []).map(fullOption) });
    } else if (s.startsWith("```")) {
      block = true;
      add("data", line, true);
    } else if (s.startsWith(">")) add("quote", s.replace(/^[> ]+/, ""));
    else if (s.startsWith("The user dismissed your question")) add("dismissed", line, true);
    else if (s.startsWith("Feedback on the page ")) add("data", line, true);
    else if (s.startsWith("Note:") || s.startsWith("Voice note,")) add("note", line, true);
    else if (!s) continue;
    else if (out.length && (out.at(-1).kind === "card" || out.at(-1).kind === "note")) out.at(-1).lines.push(line);
    else add("text", line);
  }
  return out;
}

/**
 * The message as the model reads it, and the sentences that are the person's own. `questions`: those asked before it, with options.
 * @param {{ text: string, attachments?: {kind: string, name: string}[], questions?: {text: string, options: any[]}[], cut?: boolean }} m
 */
export function renderMessage({ text, attachments = [], questions = [], cut: wasCut = false }) {
  const out = [];
  const units = [];
  const say = (s, pre = "") => {
    units.push(s);
    out.push(`[${units.length}] ${pre}${s}`);
  };
  for (const p of cutParts(text, questions)) {
    if (p.kind === "card") {
      out.push(`(answer to the assistant's question: ${p.question}`);
      for (const o of p.options) out.push(`  option offered: ${o}`);
      if (!p.options.length) out.push("  the options offered are not known");
      out.push(")");
      for (const c of p.chosen) say(c, "(chosen option) ");
    } else if (p.kind === "quote" || p.kind === "data") {
      out.push(`(${p.kind === "quote" ? "quoted by the person, not their words: " : "attached data, not their words: "}${p.lines.join("\n")})`);
      continue;
    } else if (p.kind === "note") out.push("(note on a page)");
    else if (p.kind === "dismissed") out.push("(a question was dismissed without an answer)");
    for (const s of sentences(p.lines.join("\n"))) say(s, p.kind === "card" && !p.options.length ? "(typed or chosen) " : "");
  }
  for (const a of attachments) out.push(`(attached ${a.kind}: ${a.name})`);
  if (wasCut) out.push("(the message was cut in the source)");
  return { text: out.join("\n"), sentences: units };
}

/** A new line's opening words: its sentences (all of them when none is named), then what a go-ahead accepted. */
export function openingWords(units, numbers, accepted = null) {
  const picked = numbers?.length ? numbers.map((i) => units[i - 1]) : units;
  const s = picked.join(" ").split(/\s+/).filter(Boolean).join(" ");
  const short = cut(s, OPENING);
  return (short === s ? s : `${short}…`) + (accepted ? ` (accepted: ${cut(accepted, ACCEPTED)})` : "");
}

/** The bounded list: the 40 lines used last, and 5 older ones sharing words with the message. `lines` are in opening order. */
function shownLines(lines, text) {
  const ordered = lines.map((line, n) => ({ line, n }));
  const byUse = [...ordered].sort((a, b) => b.line.last - a.line.last || b.n - a.n);
  const want = stems(text);
  const older = byUse.slice(RECENT)
    .map((x) => ({ ...x, shared: [...stems(`${x.line.title} ${x.line.opening}`)].filter((w) => want.has(w)).length }))
    .sort((a, b) => b.shared - a.shared || b.line.last - a.line.last || b.n - a.n);
  const keep = new Set([...byUse.slice(0, RECENT), ...older.slice(0, OLDER).filter((x) => x.shared)].map((x) => x.n));
  return lines.filter((_, n) => keep.has(n));
}

/**
 * The packet of one message, plain data.
 * @param {object} input
 * @param {{ask: string, id?: string, title: string, opening: string, opened: number, last: number, state: string}[]} input.lines  in opening order
 * @param {{number: number, text: string, attachments?: object[], questions?: object[], cut?: boolean}} input.message
 * @param {{kind: string, after: number, other?: boolean, text: string, options?: any[], cut?: boolean}[]} input.events
 */
export function buildPacket({ lines, message, events }) {
  const rendered = renderMessage(message);
  const list = shownLines(lines, message.text).map((l, i) => ({ id: l.id ?? `a${i + 1}`, ask: l.ask, title: l.title, opening: l.opening, opened: l.opened, state: l.state, last: l.last }));
  return {
    list: list.map(({ last: _last, ...l }) => l),
    last: list.map((l) => ({ id: l.id, message: l.last })),
    assistant: events.map((e) => ({ kind: e.kind, after: e.after, other: !!e.other, text: e.text, options: (e.options ?? []).map(fullOption), cut: !!e.cut })),
    message: { number: message.number, text: rendered.text },
    sentences: rendered.sentences,
  };
}

/** The packet as text: the list blocks, then the rest (the exam cached them apart). */
export function renderPacket(packet) {
  const { list } = packet;
  const blocks = [`# THE LIST (one line per thing asked, in the order they were opened; finished ones included)${list.length ? "" : "\n(empty)"}`,
    ...list.map((a) => `${a.id} | ${a.title} | opened at message ${a.opened} with: ${a.opening}`)];
  const out = [];
  if (list.length) {
    out.push(`Last used at message: ${packet.last.map((l) => `${l.id}:${l.message}`).join(" ")}`);
    for (const state of ["done", "dropped"]) {
      const ids = list.filter((a) => a.state === state).map((a) => a.id);
      if (ids.length) out.push(`${state}: ${ids.join(" ")}`);
    }
  }
  out.push("# FROM THE ASSISTANT since the person's previous message, complete");
  for (const e of packet.assistant) {
    const options = e.options.map((o) => `\n  option: ${o}`).join("");
    out.push(`<${e.kind}, after message ${e.after}${e.other ? ", other conversation" : ""}>\n${e.text}${options}${e.cut ? " [cut in source]" : ""}`);
  }
  if (!packet.assistant.length) out.push("(nothing)");
  out.push(`# MESSAGE ${packet.message.number} FROM THE PERSON\n${packet.message.text}`);
  return { blocks, rest: out.join("\n") };
}

// ---- reading a transcript (the `{info, parts}` messages every reader of the box gets) ----

const WORK_TOOLS = new Set(["agent_handoff", "agent_start_task", "delegate", "delegate_send", "subagent", "task", "tracker_file", "routine_create", "schedule_create"]);
const REFUSED = /^\s*(?:Error\b|Refused\b|Could not\b|Unable to\b|Not started\b|No (?:job|task)\b)/i;
const ASK_TOOL_TALK = /`ask`|\bask tool\b|\btool (?:named|called) ask\b/i;

function questionsIn(input) {
  const fields = Array.isArray(input?.questions) ? input.questions : Array.isArray(input?.fields) ? input.fields : [input ?? {}];
  return fields.flatMap((f) => {
    const text = f?.question || f?.text;
    return typeof text === "string" && text ? [{ kind: "question", text, options: Array.isArray(f.options) ? f.options : [] }] : [];
  });
}

/** What the person saw an assistant message do and say: questions, work started, files delivered, then its reply. */
export function assistantEvents(message) {
  const out = [];
  const said = [];
  for (const p of message.parts ?? []) {
    if (p.type === "text" && typeof p.text === "string" && !ASK_TOOL_TALK.test(p.text)) said.push(p.text);
    if (p.type !== "tool") continue;
    const status = p.state?.status;
    // A question still waiting for its answer has been seen; a tool that didn't finish did nothing visible.
    if (p.tool === "question" && status !== "error") out.push(...questionsIn(p.state?.input));
    else if ((WORK_TOOLS.has(p.tool) || p.tool === "deliver") && status === "completed" && !REFUSED.test(String(p.state?.output ?? ""))) {
      const i = p.state?.input ?? {};
      const title = i.title || i.name || i.description || i.label;
      if (typeof title === "string" && title) out.push({ kind: p.tool === "deliver" ? "delivered" : "started", text: title });
    }
  }
  const text = said.join("\n\n").trim();
  if (text) out.push({ kind: "reply", text: cut(text, REPLY_CAP), cut: cut(text, REPLY_CAP) !== text });
  return out;
}

/** Did a person send this? Background senders are stamped with `info.origin` (promptOriginWire.mjs). */
export const isUserMessage = (m) => m?.info?.role === "user" && !m.info.origin;

/** The assistant's own writing: not a task's result or an outcome card the box posted, nor a compaction summary. */
export const isAssistantMessage = (m) => m?.info?.role === "assistant" && !m.info.background && !m.info.summary;

/** What the person typed: a slash command is its name and arguments, not the template it became. */
export function messageText(m) {
  const c = m.info?.command;
  if (c) return `/${c.name} ${c.arguments ?? ""}`.trim();
  return (m.parts ?? []).filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\n");
}

export const messageAttachments = (m) => (m?.parts ?? [])
  .filter((p) => p.type === "file")
  .map((p) => ({ kind: String(p.mime ?? "").startsWith("image/") ? "picture" : "file", name: p.filename || "name not recorded" }));

export const capMessage = (text) => ({ text: cut(text, USER_CAP), cut: cut(text, USER_CAP) !== text });
