// Eras: a conversation that moves to another machine starts again at position 0 there, and two machines' revisions can't be compared. Each
// stay on a machine is therefore an era, numbered here; history is ordered by (era, messageSeq, ordinal). A follow-up on the same machine in
// the same session goes on in its era. The worker knows nothing of it: worker and session of a frame name the era.
//
// Conversation machine (Appendix B, "Conversation") with prompt/ask delivery bookkeeping.
//
//   open(worker) ↔ busy        open|busy ─worker lost→ detached (readable)
//   detached ─next prompt→ needsRehome; `rehome` re-homes it on a worker with an imported or summarised session
//
// A stop (`abort`) is stored until the turn is reported over, and sent again after every welcome: between the messages sent before it and the
// ones sent after it. Over: the worker says the conversation is idle or failed, reports a message sent after the stop, or is gone.
//
// I8: a prompt the coordinator accepted stays `pending` until the worker reports its message
// (a `conv.part` carrying that messageId), and is re-sent, in order after `conv.open`, on every
// `resync` (= after every welcome).
// `holders` are the workers that ever had the conversation: a former one may still deliver the parts it owes (they are history), but only
// the present one changes its state (R1 D6). A prompt that was with a worker when it was lost may have run there: `rehome` sends it again,
// so the caller tells the new session that its last step's outcome is unknown.
// The worker side (`reduceWorkerConv`) delivers a messageId to
// opencode at most once. Both sides are pure; frames are drafts.

import { draft } from "./frames.mjs";

const KEEP = 50;
const WORKER_KEEP = 500; // far more than a coordinator can have un-reported after a welcome
const log = (level, msg) => ({ log: { level, msg } });
const attached = (s) => s.status === "open" || s.status === "busy";

/**
 * @param {{convId:string, sessionId:string, projectId:string, workdir:object, agent:string, model:any, ruleset:any, env?:object, workerId:string}} p
 */
export function initialConv({ workerId, ...open }) {
  // Without a worker yet (a task still queued) it is `detached`: prompts wait, and the first `rehome` places it.
  return { convId: open.convId, status: workerId ? "open" : "detached", workerId: workerId ?? null, holders: workerId ? [workerId] : [], eras: workerId ? [{ workerId, sessionId: open.sessionId }] : [], open, prompts: [], asks: [], needsRehome: false };
}

/** Which era a worker's part belongs to; -1: not a session this conversation ever had. */
export const eraOf = (s, workerId, sessionId) => s.eras.findLastIndex((e) => e.workerId === workerId && e.sessionId === sessionId);

function openFrame(s) {
  return { send: draft("conv.open", s.open) };
}
function promptFrame(s, p) {
  return { send: draft("conv.prompt", { convId: s.convId, messageId: p.messageId, parts: p.parts, ...(p.attachments ? { attachments: p.attachments } : {}) }) };
}
function answerFrame(s, a) {
  return { send: draft("conv.answer", { convId: s.convId, askId: a.askId, answer: a.answer }) };
}

/** What is still owed to the worker, in the order it was said: messages, the stop, messages sent after it; then answers. */
function sendOwed(s, fx) {
  const owed = s.prompts.filter((p) => !p.reported);
  for (const p of owed) if (!p.afterStop) fx.push(promptFrame(s, p));
  if (s.stop) fx.push({ send: draft("conv.abort", { convId: s.convId }) });
  for (const p of owed) if (p.afterStop) fx.push(promptFrame(s, p));
  for (const a of s.asks) if (a.answered) fx.push(answerFrame(s, a));
}
function stopOver(s) {
  delete s.stop;
  for (const p of s.prompts) delete p.afterStop;
}

function onCmd(s, fx, ev) {
  switch (ev.name) {
    case "prompt":
      if (s.prompts.some((p) => p.messageId === ev.messageId)) return; // idempotent by messageId
      s.prompts.push({ messageId: ev.messageId, parts: ev.parts, ...(ev.attachments ? { attachments: ev.attachments } : {}), reported: false, ...(s.stop ? { afterStop: true } : {}) });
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
      // (detached: nothing is running anywhere)
      if (!attached(s)) return;
      stopOver(s); // every message so far is from before this one
      s.stop = true;
      fx.push({ send: draft("conv.abort", { convId: s.convId }) });
      return;
    case "resync":
      if (!attached(s)) return;
      fx.push(openFrame(s));
      sendOwed(s, fx);
      return;
    case "workerLost":
      stopOver(s); // the turn went with the machine
      if (attached(s)) s.status = "detached";
      return;
    case "rehome":
      if (s.status !== "detached") return void fx.push(log("warn", `conv ${s.convId}: rehome while ${s.status}`));
      s.status = "open";
      s.workerId = ev.workerId;
      if (!s.holders.includes(ev.workerId)) s.holders = [...s.holders, ev.workerId];
      s.needsRehome = false;
      if (ev.sessionId) s.open = { ...s.open, sessionId: ev.sessionId };
      if (s.eras.at(-1)?.workerId !== s.workerId || s.eras.at(-1).sessionId !== s.open.sessionId) s.eras = [...s.eras, { workerId: s.workerId, sessionId: s.open.sessionId }];
      fx.push(openFrame(s));
      sendOwed(s, fx);
      return;
    default:
      fx.push(log("warn", `conv ${s.convId}: unknown cmd ${ev.name}`));
  }
}

function onFrame(s, fx, ev) {
  const f = ev.frame;
  const b = f.body ?? {};
  if (b.convId !== s.convId) return;
  if (!s.holders.includes(ev.workerId)) return void fx.push(log("error", `conv ${s.convId}: ${f.type} from ${ev.workerId}, which never held it`));
  if (s.status === "detached" || ev.workerId !== s.workerId) return; // a former holder's traffic: stored by the caller, no longer news
  switch (f.type) {
    case "conv.status":
      if (b.state === "busy" || b.state === "retry") s.status = "busy";
      else {
        s.status = "open";
        stopOver(s);
        if (b.state === "idle") s.asks = s.asks.filter((a) => !a.answered);
      }
      return;
    case "conv.part": {
      const p = s.prompts.find((x) => x.messageId === b.messageId);
      if (p) p.reported = true;
      if (p?.afterStop) stopOver(s); // frames arrive in order: the worker had the stop before this message
      // what is reported is in the store for good; the list only has to outlive a client that sends the same prompt twice
      while (s.prompts.length > KEEP && s.prompts[0].reported) s.prompts.shift();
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
  return { convId, open: null, prompts: [], answers: [] };
}

/**
 * Worker side of one conversation. Effects `{ toOpencode: { op, … } }` are what the daemon must perform.
 *
 * Exactly once (I8), also through a crash: the state (`sent: false`) is stored before the effect is performed, `delivered` marks it
 * after the engine took it, and `recover` performs again whatever was stored but not marked. The engine drops a message id it already
 * has, so performing twice delivers once; a crash can't lose it because it was stored first.
 */
export function reduceWorkerConv(state, event) {
  const s = { ...state, prompts: state.prompts.map((p) => ({ ...p })), answers: state.answers.map((a) => ({ ...a })) };
  const fx = [];
  const out = { state: s, effects: fx };
  const prompt = (p) => fx.push({ toOpencode: { op: "prompt", convId: s.convId, messageId: p.messageId, parts: p.parts, ...(p.attachments ? { attachments: p.attachments } : {}) } });
  const answer = (a) => fx.push({ toOpencode: { op: "answer", convId: s.convId, askId: a.askId, answer: a.answer } });
  const trim = (list) => {
    while (list.length > WORKER_KEEP && list[0].sent) list.shift();
  };
  if (event.kind === "cmd") {
    if (event.name === "delivered") {
      const p = s.prompts.find((x) => x.messageId === event.messageId) ?? s.answers.find((x) => x.askId === event.askId);
      if (p) {
        p.sent = true;
        delete p.parts;
        delete p.attachments;
        delete p.answer;
      }
    } else if (event.name === "recover") {
      if (s.open) fx.push({ toOpencode: { op: "open", ...s.open } });
      s.prompts.filter((p) => !p.sent).forEach(prompt);
      s.answers.filter((a) => !a.sent).forEach(answer);
    } else fx.push(log("warn", `conv ${s.convId}: unknown cmd ${event.name}`));
    return out;
  }
  if (event.kind !== "frame") return out;
  const f = event.frame;
  const b = f.body ?? {};
  if (b.convId !== s.convId) return out;
  switch (f.type) {
    case "conv.open":
      if (!s.open) {
        s.open = b;
        fx.push({ toOpencode: { op: "open", ...b } });
      }
      break;
    case "conv.prompt":
      if (!s.open) fx.push(log("warn", `conv ${s.convId}: prompt ${b.messageId} before conv.open, ignored (coordinator re-sends after welcome)`));
      else if (!s.prompts.some((p) => p.messageId === b.messageId)) {
        s.prompts.push({ messageId: b.messageId, parts: b.parts, ...(b.attachments ? { attachments: b.attachments } : {}), sent: false });
        prompt(s.prompts.at(-1));
        trim(s.prompts);
      }
      break;
    case "conv.answer":
      if (s.open && !s.answers.some((a) => a.askId === b.askId)) {
        s.answers.push({ askId: b.askId, answer: b.answer, sent: false });
        answer(s.answers.at(-1));
        trim(s.answers);
      }
      break;
    case "conv.abort":
      if (s.open) fx.push({ toOpencode: { op: "abort", convId: s.convId } });
      break;
    case "conv.resync":
      if (s.open) fx.push({ toOpencode: { op: "resync", convId: s.convId } });
      break;
    default:
  }
  return out;
}
