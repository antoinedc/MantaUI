// _kit.mjs — helpers the cases share. Nothing here talks to the server except through `ctx` (so every call is the app's own wire).

import { callToolPrompt } from "../lib/model.mjs";
export { callToolPrompt };

export const MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
/** MODEL as the agents' tools take it: a launch and a routine made by a tool have to name one. */
export const MODEL_NAME = `${MODEL.providerID}/${MODEL.modelID}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const ids = (v) => (Array.isArray(v) ? v : []);

/** Poll (unrecorded) until the chat is idle again AND its transcript grew by a finished assistant message. */
export async function waitTurnEnd(ctx, sessionId, before, { timeoutMs = 90_000 } = {}) {
  await ctx.until(
    async () => {
      const st = (await ctx.client.rpc("sessions:window-status")).body?.result?.[sessionId];
      const msgs = (await ctx.client.rpc("opencode:messages", sessionId)).body?.result ?? [];
      const last = msgs.at(-1);
      const idle = st ? !st.busy && !st.running : true; // a hidden (window-less) session has no status entry
      return msgs.length > before + 1 && idle && last?.info?.role === "assistant" && last.info?.time?.completed && last.info?.finish !== "tool-calls" ? msgs : null;
    },
    { timeoutMs, what: `the turn in ${sessionId} to end` },
  );
}

export async function messageCount(ctx, sessionId) {
  return ((await ctx.client.rpc("opencode:messages", sessionId)).body?.result ?? []).length;
}

/**
 * Send a prompt as the apps do (opencode:prompt) with an /events socket open, wait for the turn to end, return the frames.
 * `wait:false` returns right after the prompt was accepted (the caller ends the turn itself: answer a question, abort, …).
 */
export async function turn(ctx, chat, text, { wait = true, step = "opencode:prompt", extra = {}, settleMs = 1200 } = {}) {
  if (!ctx._loaded) {
    await ctx.loadEntities();
    ctx._loaded = true;
  }
  const s = typeof chat === "string" ? ctx.session(chat) : chat;
  const ev = ctx.client.events({});
  await ev.opened();
  await ev.waitFor((f) => f.kind === "runningSet", { what: "the first runningSet frame" });
  const before = await messageCount(ctx, s.id);
  const r = await ctx.rpc("opencode:prompt", [{ sessionId: s.id, text, model: MODEL, ...extra }], { name: step });
  ctx.expect(r.status === 200, `opencode:prompt answered ${r.status} ${JSON.stringify(r.body)}`);
  if (wait) {
    await waitTurnEnd(ctx, s.id, before);
    await sleep(settleMs);
  }
  return { session: s, ev, frames: ev.frames, before, response: r };
}

export const framesFor = (frames, sessionId) => frames.filter((f) => f.sessionId === undefined || f.sessionId === sessionId || f.kind === "runningSet");

/** Table-driven calls: [channel, args, opts]. Default mode "schema" (shape + required keys); `{exact:true}` pins the value. */
export async function sweep(ctx, rows, { mode = "schema" } = {}) {
  const out = {};
  for (const [channel, args = [], opts = {}] of rows) {
    const { exact, ...rest } = opts;
    out[channel] = await ctx.rpc(channel, args, { mode: exact ? "exact" : mode, name: opts.name ?? channel, ...rest });
  }
  return out;
}

/** Text of a transcript part list, for semantic checks. */
export const partsOf = (m) => m?.parts ?? [];
export const textOf = (m) => partsOf(m).filter((p) => p.type === "text").map((p) => p.text).join("");
export const toolParts = (msgs, name) => msgs.flatMap((m) => partsOf(m)).filter((p) => p.type === "tool" && (!name || p.tool === name));

/** A short description of the last transcript messages, for failure messages. */
export function describeMsgs(msgs, n = 3) {
  return msgs
    .slice(-n)
    .map((m) => `${m.info?.role}[${(m.parts ?? []).map((p) => (p.type === "tool" ? `tool ${p.tool}:${p.state?.status}${p.state?.status === "error" ? ` ${JSON.stringify(p.state.error)?.slice(0, 120)}` : ` ${JSON.stringify(p.state?.output ?? "")?.slice(0, 120)}`}` : `${p.type}:${JSON.stringify(p.text ?? "")?.slice(0, 700)}`)).join(" | ")}]`)
    .join("  ");
}

/** A throwaway chat (a new window in `project`), recorded as the app would: tmux:new-window. Returns its fixture entry. */
export async function scratchChat(ctx, project, name) {
  const made = await ctx.rpc("tmux:new-window", [{ sessionName: project, windowName: name, cwd: ctx.fixture.projects[project], chatMode: true }], { name: `new chat "${name}"`, volatile: ["body.result.projects"] });
  ctx.expect(made.status === 200 && /^ses_/.test(made.result?.sessionId), `tmux:new-window answered ${made.status} ${JSON.stringify(made.body)?.slice(0, 200)}`);
  await ctx.loadEntities();
  ctx._loaded = true;
  return ctx.session(`${project}/${name}`);
}

export async function readMessages(ctx, sessionId) {
  return (await ctx.client.rpc("opencode:messages", sessionId)).body?.result ?? [];
}

/** Add the number of the first `n` fixture chats' ids as aliases (called by cases that list chats). */
export async function fixture(ctx) {
  if (!ctx._loaded) {
    await ctx.loadEntities();
    ctx._loaded = true;
  }
}

const LOCALE_TIME = /\d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2}:\d{2}\s?[AP]M/g;

/**
 * Make the scripted model call ONE Manta tool from `chat` — tool → plugin → the box's /api route, exactly as an agent does — and
 * record what the tool said. The surfaces it exercises are declared by the case. Returns the tool part and its (parsed) output.
 */
export async function toolCall(ctx, chat, tool, args, surfaces, { mask = [], expectStatus = "completed", record = true, parse = false } = {}) {
  const t = await turn(ctx, chat, callToolPrompt(tool, args), { step: `opencode:prompt (the model calls ${tool})` });
  t.ev.close();
  const msgs = await readMessages(ctx, t.session.id);
  const part = toolParts(msgs, tool).at(-1);
  ctx.expect(part, `the transcript has a ${tool} tool part; the end of the transcript: ${describeMsgs(msgs)}`);
  ctx.expect(part.state?.status === expectStatus, `${tool} ended ${part.state?.status}, expected ${expectStatus}: ${JSON.stringify(part.state?.output ?? part.state?.error)?.slice(0, 300)} (input ${JSON.stringify(part.state?.input)})`);
  let output = String(part.state?.output ?? part.state?.error ?? "");
  let value = output;
  if (parse) {
    try {
      value = JSON.parse(output);
    } catch {
      /* text */
    }
  }
  if (typeof value === "string") {
    value = value.replace(LOCALE_TIME, "<time>");
    for (const m of mask) value = value.replace(m, "<masked>");
  }
  if (record) ctx.observe(`the ${tool} tool's answer`, surfaces, { status: part.state.status, output: value });
  else for (const s of surfaces) ctx.exercised.add(s);
  return { part, output, value, session: t.session };
}

/** A window-less (hidden) chat in `project`'s folder, prompted directly: the box does not track it as a project conversation. */
export async function hiddenChat(ctx, project, title) {
  const made = await ctx.rpc("opencode:create-ephemeral-session", [{ directory: ctx.fixture.projects[project], title }], { name: `a hidden chat "${title}"` });
  ctx.expect(made.result?.ok === true, `create-ephemeral-session answered ${JSON.stringify(made.body)}`);
  ctx.alias("ses", made.result.sessionId, `hidden/${title}`);
  return { id: made.result.sessionId, cwd: ctx.fixture.projects[project], name: `hidden/${title}` };
}
