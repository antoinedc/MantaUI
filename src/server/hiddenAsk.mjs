// The `ask` and `ask_line` tools are bookkeeping no chat shows (spec 2026-12-26-asks §2.6): their calls are dropped from what goes to CLIENTS, in the history
// read and the live stream. Internal readers keep them (the box verifies the running call from the transcript). Pure.
import { visibleAssistantParts } from "./transcriptRuns.mjs";

export const isHiddenTool = (name) => name === "ask" || name === "ask_line";
const hidden = (part) => part?.type === "tool" && isHiddenTool(part.tool);

/** `{ messages, ids }`: the messages without the hidden calls, and the ids of those that had one. */
export function withoutHiddenCalls(messages) {
  const ids = new Set();
  const out = messages.map((m) => {
    if (!m?.parts?.some(hidden)) return m;
    ids.add(m.info.id);
    return { ...m, parts: m.parts.filter((p) => !hidden(p)) };
  });
  return { messages: ids.size ? out : messages, ids };
}

/** A turn that drew nothing but hidden calls gets no footer: a lone footer would be an empty bubble. `messages`: annotated. */
export function withoutHiddenTurnFooters(messages, ids) {
  if (!ids.size) return messages;
  let draws = false;
  return messages.map((m) => {
    if (m.info?.role !== "assistant") {
      draws = false;
      return m;
    }
    draws ||= visibleAssistantParts(m).length > 0;
    if (draws || !ids.has(m.info.id) || !m.view?.turn) return m;
    const { turn: _turn, ...view } = m.view;
    return { ...m, view };
  });
}

const KEPT_CALLS = 500;

/** For the raw events the box forwards to clients: true for one that belongs to a hidden call (only the first of them names the tool). */
export function createHiddenEventFilter() {
  const calls = new Set();
  return (event) => {
    if (!event?.type?.startsWith("session.tool.")) return false;
    const { id, name } = event.data ?? {};
    if (isHiddenTool(name)) {
      calls.add(id);
      if (calls.size > KEPT_CALLS) calls.delete(calls.values().next().value);
    }
    return calls.has(id);
  };
}
