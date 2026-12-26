// A made-up handoff store the size of a months-old box's (spec 2026-12-26-handoff-cheap-saves.md): 740 records of about
// 20 KB, 380 confirmed sends that repeat their record's text, 740 links. Used by the size guard and the benchmark.

import { emptyState } from "./state.mjs";

const RECORDS = 740;
const SENT = 380;
const PAIRS = 370; // a replacement is two links, one on each side

const words = (n, seed) => `made-up line ${seed}: the quick brown fox jumps over the lazy dog. `.repeat(Math.ceil(n / 70)).slice(0, n);

/** @param {{ textScale?: number, at?: number }} [o] `textScale` makes every text that many times longer */
export function madeUpState({ textScale = 1, at = 1_000 } = {}) {
  const state = emptyState();
  for (let i = 0; i < RECORDS; i++) {
    const id = `hof_${`made${i}`.padStart(20, "0")}`;
    const text = words(14_000 * textScale, i);
    const sent = i < SENT;
    const successorId = sent ? `ses_after${i}` : undefined;
    state.records[id] = {
      id,
      fromSessionId: `ses_before${i}`,
      kind: "auto",
      trigger: "button",
      state: sent ? "committed" : i % 5 === 0 ? "failed" : "ready",
      text,
      createdAt: at + i,
      updatedAt: at + i,
      ...(sent ? { successorId, messageId: `msg_sent${i}`, how: "clear", disposition: "send" } : {}),
      internal: { plan: null, body: words(5_400 * textScale, `draft ${i}`), baselineRevision: 0 },
    };
    if (!sent) continue;
    state.continuations[successorId] = { recordId: id, send: { messageId: `msg_sent${i}`, text: `${text}\n\nopen cards: none`, attempted: true, confirmed: true } };
    if (i >= PAIRS) continue;
    state.links[`ses_before${i}`] = { branches: [], replacedBy: successorId };
    state.links[successorId] = { branches: [], replaces: `ses_before${i}`, handoffMessageId: `msg_sent${i}` };
    state.successors[successorId] = true;
  }
  return state;
}
