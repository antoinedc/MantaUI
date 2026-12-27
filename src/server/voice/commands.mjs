// The commands of a voice call (spec 2026-12-27-voice-mode-v1.md §3): one entry each, which the chooser is offered and the desk runs.
// A later delivery adds an entry here, not a branch elsewhere.
//
// An entry: `name`, `description` and `input` (what the small model is told), `runs` ("box": the same handler as the button; "window": the
// window acts and answers), `sends` (it sends something of the user's: section 4's negation check), `ack` (what Manta says first: "check"
// → "Let me check.", "doing" → "On it." and the like, null → nothing) and `run(ctx, args)`, which resolves to
// `{ say?, detail?, end? }`: the sentence, what the bar also shows, or the call's end code. A thrown error is "That didn't work.".
//
// `ctx` (built by the desk): `screen`, `projects` [{slug,name}], `callId`, `turn`, `at`, `rpc(channel, arg)`, `window(name, args)` →
// `{ ok: true, data } | { ok: false, code, message } | { timedOut: true }`, `summaryOf(slug)`.

import { needsCountsOf } from "../work/needsCounts.mjs";

const WINDOW_GAVE_NO_ANSWER = "I couldn't open it.";
export const DIDNT_WORK = "That didn't work.";

const object = (properties = {}, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const project = { type: "string", description: "One of the project names, exactly" };

const nameOf = (ctx, slug) => ctx.projects.find((p) => p.slug === slug)?.name ?? null;

/** The project a command is about: the one named, else the one on screen. Returns `{ slug, name }`, or `{ ask }` when neither says. */
export function projectOf(ctx, name) {
  if (name) {
    const found = ctx.projects.find((p) => p.name.toLowerCase() === String(name).trim().toLowerCase());
    return found ? { slug: found.slug, name: found.name } : { ask: "Which project?" };
  }
  const slug = ctx.screen.project;
  const current = slug ? nameOf(ctx, slug) : null;
  return current ? { slug, name: current } : { ask: "Which project?" };
}

/** A window's answer as a sentence: `done` when it says it did it, its own reason when it says it couldn't. Never a success without a `did`. */
export async function inWindow(ctx, name, args, done, { nothing = null, silent = WINDOW_GAVE_NO_ANSWER } = {}) {
  const answer = await ctx.window(name, args);
  if (answer.timedOut) return { say: silent, plain: true };
  if (answer.ok) return { say: typeof done === "function" ? done(answer.data ?? {}) : done };
  if (answer.code === "nothing_there" && nothing) return { say: nothing, plain: true };
  return { say: DIDNT_WORK, detail: answer.message, plain: true };
}

const COUNTS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const count = (n) => COUNTS[n] ?? String(n);

/** The sentence of `whats_new`: who is waiting, how many more, or that nothing is. `needs` / `ready`: { byProject: { slug: n }, total }. */
export function whatsNewSentence(ctx, needs, ready) {
  const total = needs.total + ready.total;
  if (total === 0) return "Nothing needs you.";
  const source = needs.total > 0 ? needs : ready;
  const slug = Object.keys(source.byProject).find((s) => source.byProject[s] > 0 && nameOf(ctx, s));
  const first = slug
    ? `${nameOf(ctx, slug)} ${needs.total > 0 ? "needs an answer" : "has something ready"}`
    : needs.total > 0 ? "Something needs an answer" : "Something is ready";
  const more = total - 1;
  return more === 0 ? `${first}.` : `${first}, and ${count(more)} more ${more === 1 ? "is" : "are"} waiting.`;
}

/** A title as the sentence "The login page is open." wants it. */
function pageOpen(title) {
  const t = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!t) return "The page is open.";
  return /\bpage$/i.test(t) ? `The ${t} is open.` : `The ${t} page is open.`;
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
      return inWindow(ctx, "open_project", { project: p.slug }, `${p.name} is open.`);
    },
  },
  {
    name: "open_home",
    description: "Open Home, the overview of all projects.",
    input: object(),
    runs: "window",
    sends: false,
    ack: "doing",
    run: (ctx) => inWindow(ctx, "open_home", {}, "Home is open."),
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
      if (!row) return { say: `${p.name} has no page yet.` };
      return inWindow(ctx, "open_page", { row }, pageOpen(row.title));
    },
  },
  {
    name: "go_back",
    description: "Go back to the previous screen.",
    input: object(),
    runs: "window",
    sends: false,
    ack: "doing",
    run: (ctx) => inWindow(ctx, "go_back", {}, "Back.", { nothing: "There's nothing to go back to." }),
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
      return opened.ok ? { say } : { say, detail: opened.timedOut ? WINDOW_GAVE_NO_ANSWER : opened.message };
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
      return { say: summary || `There's no summary for ${p.name} yet.` };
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
      if (!chat?.sessionId) return { say: DIDNT_WORK, detail: `${p.name}'s chat isn't ready yet. Say it again.`, plain: true };
      await ctx.rpc("opencode:prompt", {
        sessionId: chat.sessionId,
        text: args.message,
        delivery: "steer",
        spoken: { noteId: `voice-${ctx.callId}-${ctx.turn}`, recordedAt: ctx.at },
      });
      return { say: `Sent to ${p.name}.` };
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
    run: async () => ({ say: "Bye.", end: "bye" }),
  },
];
