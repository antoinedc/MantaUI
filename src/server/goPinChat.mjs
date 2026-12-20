// goPinChat.mjs — a CONVERSATION on a model the user picked by hand that stopped on OpenCode Go's weekly or monthly limit
// (spec docs/superpowers/specs/2026-12-18-pinned-go-model-at-limit-ask.md US-5 / AC10; item #99). Two halves, both dependency-injected:
//   - `createConversationAsker`: a conversation was just listed as stopped by a plan limit → is it one the user chose the Go model for, and if so ask
//     (the question itself, its card and its answer are goPinAsk.mjs's);
//   - `createChatWork`: is the conversation still stopped, and continue it on the model the user picked ("Keep going" on that model, which then
//     becomes the conversation's model as if picked in the model picker, and the conversation leaves the stopped list).
// "Picked by hand" is read from the box's per-conversation model record (modelPrefs.mjs): the desktop writes it when the user picks a model and clears it
// when the user picks Auto, so a record naming another model was not hand-picked. A conversation with no record that is an agent's own conversation runs on
// the agent's model setting (spec FR-001): hand-picked when that setting is the Go model that stopped. Nothing here switches a model unasked.

import { GO_PROVIDER, episodeOf } from "./goPinAsk.mjs";
import { KEEP_GOING_PROMPT } from "./usageResume.mjs";

const RECHECK_MS = 10 * 60_000; // a decision not to ask is looked at again after this
const MEMO_MAX = 500;

/**
 * @param {object} deps
 * @param {(w: object) => Promise<{asked?: boolean, exists?: boolean, why?: string}>} deps.ask  `goPinAsk.ask`
 * @param {(model: string) => object} deps.limitOfModel  the shared limit fact for "provider/model"
 * @param {(sessionId: string) => Promise<string|null>} deps.pickedModelOf  the "provider/model" the user picked for this conversation (null: none)
 * @param {(agentSlug: string) => Promise<string|null>} [deps.agentModelOf]  the "provider/model" in the agent's own model setting (null: none, i.e. Auto)
 * @param {(sessionId: string) => Promise<{kind: "chat"|"agent-chat"|"subagent", parentSessionID: string, agentSlug?: string, agentName?: string, project?: string|null}>} deps.contextOf  what kind of conversation it is
 * @param {(sessionId: string) => Promise<boolean>} deps.ownsSession  a background task's own session (asked about through the task, not here)
 * @param {() => number} [deps.now]
 * @param {{ warn?: Function }} [deps.log]
 */
export function createConversationAsker({ ask, limitOfModel, pickedModelOf, agentModelOf = async () => null, contextOf, ownsSession, now = () => Date.now(), log = console }) {
  const looked = new Map(); // `${conversation}:${episode}` → when it may be looked at again (Infinity once asked)

  /**
   * A conversation was listed as stopped by a plan limit (`record`: the stopped store's fields). Never throws: a failure is a warning and the
   * conversation stays stopped as it always did.
   * @returns {Promise<{ asked: boolean, exists?: boolean, why?: string }>}
   */
  async function onStopped(record) {
    try {
      if (record?.provider !== GO_PROVIDER || typeof record.model !== "string" || !record.model || typeof record.conversation !== "string" || !record.conversation) return { asked: false, why: "not a Go conversation" };
      const model = `${GO_PROVIDER}/${record.model}`;
      const limit = limitOfModel(model);
      const key = `${record.conversation}:${episodeOf(limit?.resetsAt) ?? "unknown"}`;
      if ((looked.get(key) ?? 0) > now()) return { asked: false, why: "already looked at" };
      for (const [k, until] of looked) if (until <= now()) looked.delete(k);
      if (looked.size >= MEMO_MAX) looked.clear(); // (bounded: a forgotten entry only means one more look)

      let out;
      const picked = await pickedModelOf(record.conversation);
      if (picked !== null && picked !== model) out = { asked: false, why: "the model wasn't picked by hand" };
      else if (await ownsSession(record.conversation)) out = { asked: false, why: "a task's own session" };
      else {
        const ctx = await contextOf(record.conversation);
        // no pick of its own: an agent's own conversation, or a conversation in the lead's home, runs on that agent's model setting, which is a
        // hand-picked model too (FR-001)
        const settingSlug = ctx.kind === "agent-chat" ? ctx.agentSlug : ctx.kind === "chat" ? ctx.leadSlug : null;
        const onAgentsModel = picked === null && !!settingSlug && (await agentModelOf(settingSlug)) === model;
        if (picked === null && !onAgentsModel) out = { asked: false, why: "the model wasn't picked by hand" };
        else if (ctx.kind === "subagent") out = { asked: false, why: "a subagent's session" };
        else {
          out = await ask({
            work: { kind: "chat", id: record.conversation },
            conversation: true,
            model,
            handPicked: true,
            limit,
            who: null,
            agentSlug: ctx.agentSlug ?? null,
            agentName: ctx.agentName,
            taskTitle: ctx.title ?? "",
            project: ctx.project ?? null,
            owner: { kind: ctx.kind, ...(ctx.agentSlug ? { agentSlug: ctx.agentSlug } : {}) },
            parentSessionID: ctx.parentSessionID,
          });
        }
      }
      looked.set(key, out.asked || out.exists ? Infinity : now() + RECHECK_MS);
      return out;
    } catch (e) {
      log.warn?.(`[go-pin-ask] asking about conversation ${record?.conversation} failed (it stays stopped as before): ${e?.message ?? e}`);
      return { asked: false, why: "the question couldn't be written" };
    }
  }

  return { onStopped };
}

const GONE = "That conversation no longer exists.";
const RAN_AGAIN = "This conversation is already running again; nothing was sent.";

/**
 * @param {object} deps
 * @param {(sessionId: string) => Promise<boolean|undefined>} deps.exists  false: definitely gone; anything else: unknown proves nothing
 * @param {(sessionId: string) => Promise<object|null>} deps.stoppedRecord  the conversation's entry on the stopped list, or null
 * @param {(a: {sessionId: string, text: string, model: {providerID: string, modelID: string}}) => Promise<{delivered?: boolean, queued?: boolean, rejected?: boolean, dropped?: boolean}>} deps.deliver  the shared prompt delivery (defers to idle)
 * @param {(sessionId: string) => Promise<unknown>} deps.clearStopped  takes the conversation off the stopped list
 * @param {(sessionId: string, selection: {providerID: string, modelID: string}) => Promise<unknown>} deps.setModel  records the model as the conversation's own
 * @param {{ warn?: Function }} [deps.log]
 */
export function createChatWork({ exists, stoppedRecord, deliver, clearStopped, setModel, log = console }) {
  /** Still stopped while it is on the stopped list; once it left (it ran, or the user took it off) it has moved on. */
  async function workState(id) {
    if ((await exists(id)) === false) return "gone";
    return (await stoppedRecord(id)) ? "stopped" : "moved-on";
  }

  async function switchTo(id, model) {
    const cut = typeof model === "string" ? model.indexOf("/") : -1;
    if (cut <= 0 || cut === model.length - 1) return { ok: false, error: "That isn't a model the conversation can continue on." };
    const selection = { providerID: model.slice(0, cut), modelID: model.slice(cut + 1) };
    const state = await workState(id);
    if (state === "gone") return { ok: false, error: GONE };
    if (state === "moved-on") return { ok: false, error: RAN_AGAIN };
    const res = await deliver({ sessionId: id, text: KEEP_GOING_PROMPT, model: selection });
    if (!res?.delivered && !res?.queued) return { ok: false, error: "The conversation couldn't take the message right now; try again in a moment." };
    await clearStopped(id);
    try {
      await setModel(id, selection);
    } catch (e) {
      log.warn?.(`[go-pin-ask] sent "Keep going" on ${model} to ${id} but couldn't record it as the conversation's model: ${e?.message ?? e}`);
      return { ok: false, error: `Sent “Keep going” on ${model}, but couldn't switch the conversation's model; pick it in the model picker.` };
    }
    return { ok: true };
  }

  return { workState, switch: switchTo };
}
