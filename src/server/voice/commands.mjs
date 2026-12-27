// The commands of a voice call (spec 2026-12-27-voice-mode-v1.md §3): one entry each, which the chooser is offered and the desk runs.
// A later delivery adds an entry here, not a branch elsewhere.
//
// An entry: `name`, `description` and `input` (what the small model is told), `runs` ("box": the same handler as the button; "window": the
// window acts and answers), `sends` (it sends something of the user's: section 4's negation check), `ack` (what Manta says first: "check"
// → "Let me check.", "doing" → "On it." and the like, null → nothing) and `run(ctx, args)`, which resolves to
// `{ say?, detail?, end? }`: the sentence, what the bar also shows, or the call's end code. A thrown error is "That didn't work.".
//
// `ctx` (built by the desk): `t` (the sentences, text.mjs), `translate(text)` (only in a French call), `log(entry)`, `screen`, `projects` [{slug,name}], `callId`, `turn`, `at`, `rpc(channel, arg)`, `window(name, args)` →
// `{ ok: true, data } | { ok: false, code, message } | { timedOut: true }`, `summaryOf(slug)`.

import { needsCountsOf } from "../work/needsCounts.mjs";
import { projectByName } from "./names.mjs";
import { whichOf } from "./text.mjs";

const object = (properties = {}, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const project = { type: "string", description: "One of the project names, exactly" };

const nameOf = (ctx, slug) => ctx.projects.find((p) => p.slug === slug)?.name ?? null;

/** The project a command is about: the one named, else the one on screen. Returns `{ slug, name }`, or `{ ask }` when neither says. */
export function projectOf(ctx, name) {
  if (name) {
    const { project: found, closest } = projectByName(ctx.projects, name);
    return found ? { slug: found.slug, name: found.name } : { ask: whichOf(ctx.t, closest) };
  }
  const slug = ctx.screen.project;
  const current = slug ? nameOf(ctx, slug) : null;
  return current ? { slug, name: current } : { ask: ctx.t.whichProject };
}

/** A window's answer as a sentence: `done` when it says it did it, its own reason when it says it couldn't. Never a success without a `did`. */
export async function inWindow(ctx, name, args, done, { nothing = null, silent = ctx.t.couldntOpen } = {}) {
  const answer = await ctx.window(name, args);
  if (answer.timedOut) return { say: silent, plain: true };
  if (answer.ok) return { say: typeof done === "function" ? done(answer.data ?? {}) : done };
  if (answer.code === "nothing_there" && nothing) return { say: nothing, plain: true };
  return { say: ctx.t.didntWork, detail: answer.message, plain: true };
}

/** The sentence of `whats_new`: who is waiting, how many more, or that nothing is. `needs` / `ready`: { byProject: { slug: n }, total }. */
export function whatsNewSentence(ctx, needs, ready) {
  const total = needs.total + ready.total;
  if (total === 0) return ctx.t.nothingNeeds;
  const source = needs.total > 0 ? needs : ready;
  const slug = Object.keys(source.byProject).find((s) => source.byProject[s] > 0 && nameOf(ctx, s));
  return ctx.t.whatsNew({ name: slug ? nameOf(ctx, slug) : null, answer: needs.total > 0, more: total - 1 });
}

export const COMMANDS = [
  {
    name: "open_project",
    description: "Open a project's page.",
    input: object({ project }),
    runs: "window",
    sends: false,
    ack: "doing",
    async run(ctx, args) {
      const p = projectOf(ctx, args.project);
      if (p.ask) return { say: p.ask, plain: true };
      return inWindow(ctx, "open_project", { project: p.slug }, ctx.t.isOpen(p.name));
    },
  },
  {
    name: "open_home",
    description: "Open Home, the overview of all projects.",
    input: object(),
    runs: "window",
    sends: false,
    ack: "doing",
    run: (ctx) => inWindow(ctx, "open_home", {}, ctx.t.homeOpen),
  },
  {
    name: "open_page",
    description: "Open the newest page (a mockup or document) of the named project, or of the current one.",
    input: object({ project }, []),
    runs: "window",
    sends: false,
    ack: "doing",
    async run(ctx, args) {
      const p = projectOf(ctx, args.project);
      if (p.ask) return { say: p.ask, plain: true };
      const { rows } = await ctx.rpc("artifacts:all", { projects: [p.slug], kinds: ["page"], limit: 1 });
      const row = rows?.[0];
      if (!row) return { say: ctx.t.noPage(p.name) };
      return inWindow(ctx, "open_page", { row }, ctx.t.pageOpen(row.title));
    },
  },
  {
    name: "go_back",
    description: "Go back to the previous screen.",
    input: object(),
    runs: "window",
    sends: false,
    ack: "doing",
    run: (ctx) => inWindow(ctx, "go_back", {}, ctx.t.back, { nothing: ctx.t.nothingBack }),
  },
  {
    name: "whats_new",
    description: "Say what is new and what waits for the user, across all projects.",
    input: object(),
    runs: "box",
    sends: false,
    ack: "check",
    async run(ctx) {
      const [needs, ready] = await Promise.all([ctx.rpc("agents:needs-you"), ctx.rpc("artifacts:ready", {})]);
      const say = whatsNewSentence(ctx, needsCountsOf(needs), ready.counts);
      const opened = await ctx.window("open_home", {});
      return opened.ok ? { say } : { say, detail: opened.timedOut ? ctx.t.couldntOpen : opened.message };
    },
  },
  {
    name: "project_status",
    description: "Say how a project is doing: its short summary. Without a project, the current one.",
    input: object({ project }, []),
    runs: "box",
    sends: false,
    ack: "check",
    async run(ctx, args) {
      const p = projectOf(ctx, args.project);
      if (p.ask) return { say: p.ask, plain: true };
      const summary = await ctx.summaryOf(p.slug);
      if (!summary) return { say: ctx.t.noSummary(p.name) };
      if (!ctx.translate) return { say: summary };
      // stored in English: it is said in French or not at all
      try {
        return { say: await ctx.translate(summary) };
      } catch (e) {
        ctx.log({ event: "translation_failed", turn: ctx.turn, error: e?.name === "TimeoutError" ? "timeout" : e?.status ? `status ${e.status}` : "error" });
        return { say: ctx.t.summaryNotTranslated(p.name), plain: true };
      }
    },
  },
  {
    name: "tell_project",
    description: "Pass a message to a project's chat. ONLY when he says to tell, ask or send the project something; a bare order about a project (\"deploy X\", \"archive X\") is not a message. `message` is what he wants said, in his words.",
    input: object({ project, message: { type: "string", description: "The message, in the user's own words" } }),
    runs: "box",
    sends: true,
    ack: "doing",
    async run(ctx, args) {
      const p = projectOf(ctx, args.project);
      if (p.ask) return { say: p.ask, plain: true };
      const chat = await ctx.rpc("agents:open-project-chat", { project: p.slug });
      if (!chat?.sessionId) return { say: ctx.t.didntWork, detail: ctx.t.chatNotReady(p.name), plain: true };
      await ctx.rpc("opencode:prompt", {
        sessionId: chat.sessionId,
        text: args.message,
        delivery: "steer",
        spoken: { noteId: `voice-${ctx.callId}-${ctx.turn}`, recordedAt: ctx.at },
      });
      return { say: ctx.t.sentTo(p.name) };
    },
  },
  {
    name: "stop_talking",
    description: "Stop talking. Work already asked for goes on.",
    input: object(),
    runs: "box",
    sends: false,
    ack: null,
    run: async (ctx) => {
      ctx.hush();
      return {};
    },
  },
  {
    name: "end_call",
    description: "End the call: the user says bye or is done talking.",
    input: object(),
    runs: "box",
    sends: false,
    ack: null,
    run: async (ctx) => ({ say: ctx.t.bye, end: "bye" }),
  },
];
