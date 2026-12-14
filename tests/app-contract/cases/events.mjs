// Area: the /events socket itself and the small frames around it: liveness, the kinds filter the apps set, settings frames.
// (The frames a chat turn produces are recorded by the chat cases.)

import { fixture, sleep } from "./_kit.mjs";

export const cases = [
  {
    id: "events-socket",
    area: "events",
    title: "/events: first frame, heartbeat, the ?kinds= filter and the runtime kinds / focus messages, refusal without a token",
    surfaces: ["event:ws /events", "event:heartbeat", "event:runningSet"],
    slow: true,
    async run(ctx) {
      await fixture(ctx);
      const refused = await ctx.client.refusedUpgrade("/events", {}, { useToken: false });
      ctx.expect(refused.refused === true && refused.status === 401, `/events without a token is refused 401, got ${JSON.stringify(refused)}`);
      const all = ctx.client.events({});
      await all.opened();
      const narrow = ctx.client.events({ kinds: ["status"] });
      await narrow.opened();
      await narrow.waitFor((f) => f.kind === "runningSet" || f.kind === "status", { what: "a first frame on the narrowed socket" });
      // the iOS app widens / narrows at runtime and declares which chats it is looking at
      narrow.send({ type: "kinds", kinds: ["sync", "status"] });
      narrow.send({ type: "focus", sessions: [ctx.session("alpha/Chat one").id] });
      const hb = await all.waitFor((f) => f.kind === "heartbeat", { what: "a heartbeat frame (every 15 s)", timeoutMs: 40_000 });
      ctx.expect(typeof hb.frame.ts === "number", "a heartbeat carries ts");
      await sleep(500);
      const kindsSeenNarrow = new Set(narrow.frames.map((f) => f.kind));
      ctx.expect(![...kindsSeenNarrow].some((k) => !["runningSet", "status", "sync", "heartbeat"].includes(k)), `a narrowed socket only receives its kinds (+ heartbeat + the first runningSet), got ${[...kindsSeenNarrow]}`);
      ctx.observeEvents("the first frames and a heartbeat on a full /events socket", ["event:ws /events", "event:heartbeat", "event:runningSet"], all.frames, { chain: ["runningSet"], only: (k) => k === "runningSet" || k === "heartbeat" });
      all.close();
      narrow.close();
    },
  },
  {
    id: "events-settings",
    area: "events",
    title: "frames the settings screens listen for: model prefs, the models table, usage-stopped list",
    surfaces: ["event:model-prefs.updated", "event:models.updated", "event:usage-stopped.updated"],
    async run(ctx) {
      await fixture(ctx);
      const sid = ctx.session("alpha/Chat one").id;
      const ev = ctx.client.events({ kinds: ["model-prefs.updated", "models.updated", "usage-stopped.updated"] });
      await ev.opened();
      await ctx.rpc("model-prefs:set", [{ sessionId: sid, selection: { providerID: "anthropic", modelID: "claude-haiku-4-5" } }], { name: "choose a model for a chat", mode: "schema" });
      const table = (await ctx.client.rpc("models:table")).body.result;
      const key = table.defaultKey ?? "anthropic/claude-haiku-4-5";
      await ctx.rpc("models:set-default", [{ key }], { name: "set the default model (to what it already is)", mode: "status" });
      await ctx.rpc("usage-stopped:arm", [sid], { name: "arm a conversation for resume-after-limit", mode: "status" });
      await ctx.rpc("usage-stopped:disarm", [sid], { name: "disarm it", mode: "status" });
      await sleep(1500);
      ctx.observeEvents("settings frames", ["event:model-prefs.updated", "event:models.updated", "event:usage-stopped.updated"], ev.frames, {
        chain: [],
        only: (k) => ["model-prefs.updated", "models.updated", "usage-stopped.updated"].includes(k),
      });
      ev.close();
    },
  },
];
