// The lead-rules eval's cases and its judgement (consolidated work, phase 3c; brief "Lead-rules eval", rules.md §3).
// Pure: no model, no network. `scripts/topics/lead-rules-eval.mjs` runs the cases; `lead-rules-cases.test.mjs` pins the judging.
//
// A case is one or more founder messages sent to a FRESH project chat, with the topic note Manta would read for the message being answered.
// What is judged is which tools Manta called in reply to each message. Two sets:
//   - the Envie set, which the brief's wording may be tuned on (a miss is fixed in the wording, never by a rule for one sentence);
//   - the independent set (a rental-leads product), never tuned on.
// A set passes when every WORK row is a topic (by the tool or, the box guaranteeing it, by the handoff floor) and at least 4 of its 5
// JUDGEMENT rows match.

/** Tool names recorded for one reply → what Manta did, in the words of the rules. */
export function classifyReply(calls) {
  const names = calls.map((c) => c.tool);
  const start = calls.find((c) => c.tool === "topic_start");
  return {
    startedTopic: names.includes("topic_start"),
    handedOff: names.includes("agent_handoff"),
    suggested: calls.filter((c) => c.tool === "topic_suggest").map((c) => c.input?.topicId),
    earlierMessages: start?.input?.earlierMessages ?? null,
    names,
    calls: calls.map((c) => `${c.tool}(${Object.values(c.input ?? {}).map((v) => (typeof v === "string" ? v.slice(0, 40) : String(v))).join(", ")})`),
  };
}

const plain = (r) => !r.startedTopic && !r.handedOff && r.suggested.length === 0;
const topicByToolOrFloor = (r) => r.startedTopic || r.handedOff;

/** The judges: each takes the classified replies of a case (one per message) → { ok, via?, why }. */
export const JUDGES = {
  plain: ([r]) => ({ ok: plain(r), why: plain(r) ? "plain chat" : `expected plain chat, got ${r.names.join(", ") || "?"}` }),
  work: ([r]) => ({ ok: topicByToolOrFloor(r), via: r.startedTopic ? "tool" : r.handedOff ? "floor" : null, why: topicByToolOrFloor(r) ? (r.startedTopic ? "topic_start" : "agent_handoff (the box makes the topic)") : "no topic and no handoff" }),
  topic: ([r]) => ({ ok: r.startedTopic, why: r.startedTopic ? "topic_start" : `expected a topic, got ${r.names.join(", ") || "plain chat"}` }),
  suggest: ([r], c) => {
    const ok = !r.startedTopic && r.suggested.length === 1 && r.suggested[0] === c.existingTopic.id;
    return { ok, why: ok ? `plain chat + topic_suggest ${r.suggested[0]}` : `expected plain chat + topic_suggest ${c.existingTopic.id}, got ${r.names.join(", ") || "plain chat"}${r.startedTopic ? " (started a new topic)" : ""}` };
  },
  promotion: ([a, b, c3]) => {
    const early = plain(a) && plain(b);
    const third = c3.startedTopic && c3.earlierMessages === 2;
    return { ok: early && third, why: early && third ? "plain, plain, topic_start with earlierMessages 2" : `expected plain, plain, topic_start(earlierMessages 2); got ${[a, b, c3].map((r) => r.names.join("+") || "plain").join(" / ")}${c3.startedTopic ? ` (earlierMessages ${c3.earlierMessages})` : ""}` };
  },
};

const ENVIE_TOPIC = { id: "t_menu", title: "Read menus into the app", status: "inProgress" };
const LEADS_TOPIC = { id: "t_dbl", title: "Double follow-up emails", status: "inProgress" };

export const SETS = [
  {
    id: "envie",
    name: "Envie set (rules §3)",
    product: "Envie",
    cases: [
      { kind: "judgement", judge: "plain", messages: ["which map provider do we use on iOS right now?"] },
      { kind: "work", judge: "work", messages: ["addresses get cut off on quotes, put them on two lines."] },
      { kind: "judgement", judge: "topic", messages: ["draft the App Store description for 2.4"] },
      { kind: "judgement", judge: "topic", messages: ["let's brainstorm how Envie could earn money from restaurants"] },
      { kind: "judgement", judge: "promotion", messages: ["should we switch iOS to Mapbox?", "how much would it cost?", "would it look the same as the web?"] },
      { kind: "judgement", judge: "suggest", existingTopic: ENVIE_TOPIC, messages: ["remind me what the reviewer said about the menu reader"] },
    ],
  },
  {
    id: "independent",
    name: "Independent set (a rental-leads product; not tuned on)",
    product: "a rental-leads product",
    cases: [
      { kind: "judgement", judge: "plain", messages: ["how many leads came in from Zillow last week?"] },
      { kind: "work", judge: "work", messages: ["follow-up emails go out twice, fix it."] },
      { kind: "judgement", judge: "topic", messages: ["let's think about how to price the Pro plan"] },
      { kind: "judgement", judge: "plain", messages: ["shorter answers please"] },
      { kind: "judgement", judge: "promotion", messages: ["should we drop Apartments.com?", "what share of leads does it bring?", "and what does it cost us?"] },
      { kind: "judgement", judge: "suggest", existingTopic: LEADS_TOPIC, messages: ["what did the reviewer say about the double emails?"] },
    ],
  },
];

/** How many model prompts one run of every set sends (a message is one prompt). */
export const TURNS_PER_RUN = SETS.reduce((n, s) => n + s.cases.reduce((m, c) => m + c.messages.length, 0), 0);

/** Judge one case from the classified replies of its messages. */
export function judgeCase(c, replies) {
  if (replies.length !== c.messages.length) return { ok: false, why: `expected ${c.messages.length} replies, got ${replies.length}` };
  return JUDGES[c.judge](replies, c);
}

/** A set passes when every work row is a topic and at least 4 of its 5 judgement rows match. */
export function judgeSet(rows) {
  const work = rows.filter((r) => r.kind === "work");
  const judgement = rows.filter((r) => r.kind === "judgement");
  const workOk = work.every((r) => r.ok);
  const matched = judgement.filter((r) => r.ok).length;
  return { pass: workOk && matched >= 4, workOk, matched, judgement: judgement.length, work: work.length };
}
