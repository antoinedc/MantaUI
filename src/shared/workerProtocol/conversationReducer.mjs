// Conversation machine (Appendix B, "Conversation") with prompt/ask delivery bookkeeping.
//
//   open(worker) ↔ busy        open|busy ─worker lost→ detached (readable)
//   detached ─next prompt→ needsRehome; `rehome` re-homes it on a worker with an imported or summarised session
//
// I8: a prompt the coordinator accepted stays `pending` until the worker reports its message
// (a `conv.part` carrying that messageId), and is re-sent, in order after `conv.open`, on every
// `resync` (= after every welcome). The worker side (`reduceWorkerConv`) delivers a messageId to
// opencode at most once. Both sides are pure; frames are drafts.

import { draft } from "./frames.mjs";

const log = (level, msg) => ({ log: { level, msg } });
const attached = (s) => s.status === "open" || s.status === "busy";

/**
 * @param {{convId:string, sessionId:string, projectId:string, workdir:object, agent:string, model:any, ruleset:any, env?:object, workerId:string}} p
 */
export function initialConv({ workerId, ...open }) {
  return { convId: open.convId, status: "open", workerId, open, prompts: [], asks: [], needsRehome: false };
}

function openFrame(s) {
  return { send: draft("conv.open", s.open) };
}
function promptFrame(s, p) {
  return { send: draft("conv.prompt", { convId: s.convId, messageId: p.messageId, parts: p.parts }) };
}
function answerFrame(s, a) {
  return { send: draft("conv.answer", { convId: s.convId, askId: a.askId, answer: a.answer }) };
}

function onCmd(s, fx, ev) {
  switch (ev.name) {
    case "prompt":
      if (s.prompts.some((p) => p.messageId === ev.messageId)) return; // idempotent by messageId
      s.prompts.push({ messageId: ev.messageId, parts: ev.parts, reported: false });
      if (attached(s)) fx.push(promptFrame(s, s.prompts[s.prompts.length - 1]));
      else {
        s.needsRehome = true;
        fx.push(log("info", `conv ${s.convId}: prompt ${ev.messageId} queued, conversation is detached`));
      }
      return;
    case "answer": {
      const a = s.asks.find((x) => x.askId === ev.askId);
      if (!a || a.answered) return;
      a.answered = true;
      a.answer = ev.answer;
      if (attached(s)) fx.push(answerFrame(s, a));
      return;
    }
    case "abort":
      if (attached(s)) fx.push({ send: draft("conv.abort", { convId: s.convId }) });
      return;
    case "resync":
      if (!attached(s)) return;
      fx.push(openFrame(s));
      for (const p of s.prompts) if (!p.reported) fx.push(promptFrame(s, p));
      for (const a of s.asks) if (a.answered) fx.push(answerFrame(s, a));
      return;
    case "workerLost":
      if (attached(s)) s.status = "detached";
      return;
    case "rehome":
      if (s.status !== "detached") return void fx.push(log("warn", `conv ${s.convId}: rehome while ${s.status}`));
      s.status = "open";
      s.workerId = ev.workerId;
      s.needsRehome = false;
      if (ev.sessionId) s.open = { ...s.open, sessionId: ev.sessionId };
      fx.push(openFrame(s));
      for (const p of s.prompts) if (!p.reported) fx.push(promptFrame(s, p));
      for (const a of s.asks) if (a.answered) fx.push(answerFrame(s, a));
      return;
    default:
      fx.push(log("warn", `conv ${s.convId}: unknown cmd ${ev.name}`));
  }
}

function onFrame(s, fx, ev) {
  const f = ev.frame;
  const b = f.body ?? {};
  if (b.convId !== s.convId) return;
  if (s.status === "detached") return; // stale traffic from the lost worker is not applied here
  switch (f.type) {
    case "conv.status":
      if (b.state === "busy" || b.state === "retry") s.status = "busy";
      else {
        s.status = "open";
        if (b.state === "idle") s.asks = s.asks.filter((a) => !a.answered);
      }
      return;
    case "conv.part": {
      const p = s.prompts.find((x) => x.messageId === b.messageId);
      if (p) p.reported = true;
      return;
    }
    case "conv.ask":
      if (!s.asks.some((a) => a.askId === b.askId)) s.asks.push({ askId: b.askId, kind: b.kind, body: b.body, answered: false, answer: null });
      return;
    default:
  }
}

/** Coordinator side. @param {ReturnType<typeof initialConv>} state */
export function reduceConv(state, event) {
  const s = { ...state, prompts: state.prompts.map((p) => ({ ...p })), asks: state.asks.map((a) => ({ ...a })) };
  const fx = [];
  if (event.kind === "cmd") onCmd(s, fx, event);
  else if (event.kind === "frame") onFrame(s, fx, event);
  else if (event.kind !== "timer" && event.kind !== "tick") fx.push(log("warn", `conv ${s.convId}: unknown event kind ${event.kind}`));
  return { state: s, effects: fx };
}

// ---- worker side ----------------------------------------------------------------------------

export function initialWorkerConv({ convId }) {
  return { convId, opened: false, seenPrompts: [], seenAnswers: [] };
}

/**
 * Worker side of one conversation. Effects `{ toOpencode: { op, ... } }` are what the daemon
 * must perform; each messageId / askId produces one at most once, however often it is re-sent.
 */
export function reduceWorkerConv(state, event) {
  const s = { ...state, seenPrompts: [...state.seenPrompts], seenAnswers: [...state.seenAnswers] };
  const fx = [];
  if (event.kind !== "frame") return { state: s, effects: fx };
  const f = event.frame;
  const b = f.body ?? {};
  if (b.convId !== s.convId) return { state: s, effects: fx };
  switch (f.type) {
    case "conv.open":
      if (!s.opened) {
        s.opened = true;
        fx.push({ toOpencode: { op: "open", ...b } });
      }
      break;
    case "conv.prompt":
      if (!s.opened) fx.push(log("warn", `conv ${s.convId}: prompt ${b.messageId} before conv.open, ignored (coordinator re-sends after welcome)`));
      else if (!s.seenPrompts.includes(b.messageId)) {
        s.seenPrompts.push(b.messageId);
        fx.push({ toOpencode: { op: "prompt", convId: s.convId, messageId: b.messageId, parts: b.parts } });
      }
      break;
    case "conv.answer":
      if (s.opened && !s.seenAnswers.includes(b.askId)) {
        s.seenAnswers.push(b.askId);
        fx.push({ toOpencode: { op: "answer", convId: s.convId, askId: b.askId, answer: b.answer } });
      }
      break;
    case "conv.abort":
      if (s.opened) fx.push({ toOpencode: { op: "abort", convId: s.convId } });
      break;
    default:
  }
  return { state: s, effects: fx };
}
