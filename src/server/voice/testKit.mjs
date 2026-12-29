// Fakes for the voice desk's tests and for scripts that drive a call without Meta or a window: a clock, a window, a voice service that
// "says" every sentence at once, and the box's RPC answers. Made-up names only.
import { createCall } from "./desk.mjs";
import { COMMANDS } from "./commands.mjs";

export function fakeClock() {
  let now = 1_000_000;
  const timers = new Set();
  const add = (fn, ms, every) => {
    const t = { fn, at: now + ms, every };
    timers.add(t);
    return t;
  };
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    now: () => now,
    setTimeout: (fn, ms) => add(fn, ms, null),
    clearTimeout: (t) => timers.delete(t),
    setInterval: (fn, ms) => add(fn, ms, ms),
    clearInterval: (t) => timers.delete(t),
    /** Runs every timer that falls due within `ms`, in order, letting promises settle between them. */
    async advance(ms) {
      const end = now + ms;
      await flush();
      for (;;) {
        const next = [...timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at;
        if (next.every === null) timers.delete(next);
        else next.at += next.every;
        next.fn();
        await flush();
      }
      now = end;
      await flush();
    },
    flush,
  };
}

export const PROJECTS = [
  { slug: "harbor", name: "Harbor" }, { slug: "lantern", name: "Lantern" }, { slug: "bluebird", name: "Bluebird" }, { slug: "cedar-notes", name: "Cedar Notes" },
];

export const HOME = { view: "home", project: null, page: null };

/**
 * A call with everything faked. `choices`: what the chooser answers, per words (a choice, a function, or a promise). `autoDid`: the window
 * answers each `do` itself. `autoSay`: each sentence is played and finished at once. `rpcs`: channel → answer or function.
 */
export function fakeCall({ choices = {}, rpcs = {}, autoDid = true, autoSay = true, autoPong = true, summaries = {}, commands = COMMANDS, projects = PROJECTS, openService, language, translate, lookup, redactor = async () => ({ redact: async (text) => ({ text, unavailable: false }) }), answers, classify, records, pick } = {}) {
  const clock = fakeClock();
  const sent = [];
  const audioOut = [];
  const calls = { rpc: [], choose: [], service: [], audioIn: [], log: [] };
  let on = null;
  let call = null;
  const window = {
    send(msg) {
      sent.push(msg);
      if (msg.t === "do" && autoDid) queueMicrotask(() => call.text(JSON.stringify({ t: "did", id: msg.id, ok: true })));
    },
    sendAudio: (pcm) => audioOut.push(pcm),
    ping: () => {
      calls.service.push("ping");
      if (autoPong) call.pong();
    },
    close: () => calls.service.push("window_closed"),
    terminate: () => calls.service.push("terminated"),
  };
  const service = {
    audio: (pcm) => calls.audioIn.push(pcm),
    say(id, text) {
      calls.service.push(`say:${text}`);
      if (autoSay) {
        queueMicrotask(() => {
          on.audio(Buffer.alloc(4));
          call.text(JSON.stringify({ t: "played" }));
          on.sayDone({ id, spoken: text, cut: false });
        });
      }
    },
    hush: () => calls.service.push("hush"),
    close: async () => calls.service.push("closed"),
    seconds: () => 12,
  };
  let turn = 0;
  call = createCall({
    callId: "c1",
    socket: window,
    language,
    translate,
    redactor,
    answers,
    classify,
    records,
    openService: openService ?? (async (a) => {
      on = a.on;
      calls.names = a.names;
      return service;
    }),
    choose: async (input) => {
      calls.choose.push(input);
      const entry = choices[input.words];
      if (entry === undefined) throw new Error(`no choice for "${input.words}"`);
      return typeof entry === "function" ? entry() : entry;
    },
    commands,
    rpc: async (channel, arg) => {
      calls.rpc.push([channel, arg]);
      const answer = rpcs[channel];
      if (answer === undefined) throw new Error(`unexpected rpc ${channel}`);
      return typeof answer === "function" ? answer(arg) : answer;
    },
    summaryOf: async (slug) => summaries[slug] ?? null,
    lookup,
    pick,
    projects: async () => (typeof projects === "function" ? projects() : projects),
    log: (entry) => calls.log.push(entry),
    clock,
    onEnd: () => calls.service.push("ended"),
  });
  const api = {
    call, clock, sent, audioOut, calls, service,
    on: () => on,
    window: (msg) => call.text(JSON.stringify(msg)),
    async hello(screen = HOME) {
      api.window({ t: "hello", v: 1, screen });
      await clock.flush();
    },
    /** The user says `words` and stops. */
    async say(words) {
      const n = ++turn;
      on.speechStart();
      on.words({ turn: n, text: words });
      on.speechEnd();
      on.turnEnd({ turn: n });
      await clock.flush();
      await clock.flush();
    },
    said: () => sent.filter((m) => m.t === "said").map((m) => m.text),
    spoken: () => calls.service.filter((s) => s.startsWith("say:")).map((s) => s.slice(4)),
    ends: () => sent.filter((m) => m.t === "ended"),
    dos: () => sent.filter((m) => m.t === "do").map((m) => ({ name: m.name, args: m.args })),
  };
  return api;
}

export const command = (name, args = {}) => ({ kind: "command", name, args });

/**
 * Gives a call a voice that takes time: each sentence's audio starts `firstMs` after it is asked for and plays for `playMs`, and the
 * window says `played` half a second after the last one. Returns what was heard, `{ text, from, to }` on the fake clock.
 */
export function timedVoice(c, { firstMs = 900, playMs = 1000 } = {}) {
  const heard = [];
  let quiet = null;
  let timers = [];
  let current = null;
  c.service.say = (id, text) => {
    current = id;
    c.calls.service.push(`say:${text}`);
    c.clock.clearTimeout(quiet);
    timers = [c.clock.setTimeout(() => {
      c.clock.clearTimeout(quiet);
      const sound = { text, from: c.clock.now(), to: c.clock.now() + playMs };
      heard.push(sound);
      c.on().audio(Buffer.alloc(playMs * 48));
      timers = [c.clock.setTimeout(() => {
        current = null;
        c.on().sayDone({ id, spoken: text, cut: false });
        quiet = c.clock.setTimeout(() => c.window({ t: "played" }), 500);
      }, playMs)];
    }, firstMs)];
  };
  c.service.hush = () => {
    c.calls.service.push("hush");
    for (const t of timers) c.clock.clearTimeout(t);
    c.clock.clearTimeout(quiet);
    const last = heard.at(-1);
    if (last) last.to = Math.min(last.to, c.clock.now());
    const id = current;
    current = null;
    if (id) queueMicrotask(() => c.on().sayDone({ id, spoken: "", cut: true })); // as the service does once its reply is cancelled
  };
  return heard;
}
