// Test support for the context-text engine: a real request store (artifactFixture.mjs), a fake model that obeys the runner's contract
// (the budget decides first, then the gate, then the call), and the sources/replies the engine's tests share. Not product code.
import { openFixture } from "./artifactFixture.mjs";
import { createContextText } from "./contextText.mjs";

export const T0 = 1_800_000_000_000;
export const HOUR = 3_600_000;

export const ARTIFACT_REPLY = {
  what: "TestFlight notes for #203", why: "You asked for them on 2026-12-17.",
  request: { quote: "ship the TestFlight notes", messageRef: "msg_1" },
  whatToDo: "Paste it into App Store Connect.", nextWaits: "Nothing else waits on it.",
};
export const QUESTION_REPLY = {
  ledHere: [{ at: "2026-12-17 14:02", text: "#203 started" }],
  options: [{ label: "Use plan A", effect: "Builds with 3 options", recommended: true }, { label: "Use plan B", effect: "Keeps the old build", recommended: false }],
  ifItWaits: "Nothing else waits on it.",
};

/** What a caller's `gather` hands the engine. */
export const bundle = (over = {}) => ({
  blocks: [
    { label: "events", text: "2026-12-17 14:02 #203 work started (dev)\n2026-12-17 15:30 #203 asked: which budget? 3 options" },
    { label: "report", text: "Built the notes in 5 steps." },
  ],
  sources: [{ kind: "item-events", ref: "itm_1", at: T0 }],
  seq: 0,
  options: ["Use plan A", "Use plan B"],
  request: { text: "Please ship the TestFlight notes today", messageRef: "msg_1" },
  agentOwn: "I need you to pick plan A or plan B.",
  ...over,
});

/** A scanner double (the engine takes `scanner.snapshot()`: one read of the secret values per row). */
export const scannerOf = (redact) => { const sc = { redact, scan: async () => ({ clean: true, unavailable: false, hits: [] }), snapshot: () => sc }; return sc; };
export const cleanScanner = scannerOf(async (text) => ({ text, redacted: 0, unavailable: false }));

/**
 * A fake model. `replies`: strings (or functions of the prompt) handed out in order. `refuse`: the budget says no (a reason). Like the real
 * runner it takes the gate only when the budget agreed, and `dispatched` counts the calls that were actually made.
 */
export function fakeModel({ replies = [], refuse = null } = {}) {
  const m = { prompts: [], dispatched: 0, active: 0, maxActive: 0, refuse, replies: [...replies] };
  m.ask = async (prompt, gate) => {
    if (m.refuse) return { ok: false, code: "budget", reason: m.refuse };
    const taken = gate.take();
    if (!taken.ok) return { ok: false, code: "allowance", reason: taken.reason };
    m.dispatched++; m.prompts.push(prompt);
    m.active++; m.maxActive = Math.max(m.maxActive, m.active);
    await new Promise((r) => setImmediate(r));
    m.active--;
    const next = m.replies.shift();
    const text = typeof next === "function" ? next(prompt) : next;
    return { ok: true, text: typeof text === "string" ? text : JSON.stringify(text), model: "fake/nano", tokensIn: 700, tokensOut: 120 };
  };
  return m;
}

/** A store, an item, and an engine on a clock the test moves. */
export function openEngine({ model = fakeModel(), gather = async () => bundle(), scanner = cleanScanner, cap, warnings = [] } = {}) {
  const clock = { t: T0 };
  const fx = openFixture({ now: () => clock.t });
  const published = [];
  const engine = createContextText({ handle: fx.handle, ask: model.ask, gather: (row) => gather(row, clock), scanner, publish: (e) => published.push(e), now: () => clock.t, warn: (...a) => warnings.push(a.join(" ")), ...(cap ? { cap } : {}) });
  const itemId = fx.addItem({ project: "envie" });
  const addEvent = (id = itemId) => fx.handle.run("INSERT INTO item_event (item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", id, "note", "box", "{}", clock.t);
  const row = (key) => fx.handle.get("SELECT * FROM context_text WHERE key=?", key);
  return { fx, engine, model, clock, itemId, published, warnings, addEvent, row, close: () => fx.close() };
}
