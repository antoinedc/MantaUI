// The whole path of a background prompt's label: each sender → the shared delivery engine → oc.sendPrompt (the one chokepoint,
// postPrompt) → the origin store. Every hop is the real one (only opencode's HTTP and the clock are faked), so a hop that drops
// `origin` / `sourceRef` fails here. The handoff admission hop is pinned in handoff/engine.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as oc from "./opencode.mjs";
import { createPromptDelivery } from "./promptDelivery.mjs";
import { createPromptOrigins } from "./promptOrigins.mjs";
import { createScheduler } from "./schedule.mjs";
import { deliverWebhook } from "./webhooks.mjs";
import { notifyCapSession } from "./capNotifier.mjs";
import { sendPeerMessage } from "./peers.mjs";
import { createHmac } from "node:crypto";

let sqliteOk = true;
try {
  await import("node:sqlite");
} catch {
  sqliteOk = false;
}

async function world(fn) {
  const dir = mkdtempSync(join(tmpdir(), "manta-origin-pipeline-"));
  const store = createPromptOrigins({ path: join(dir, "state.sqlite"), warn: () => {} });
  oc.setPromptOrigins(store);
  const posted = [];
  const prev = oc._setOcTransport((url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (init?.method === "POST" && /\/prompt$/.test(url)) posted.push(body);
    return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  });
  const delivery = createPromptDelivery({ sendPrompt: (args) => oc.sendPrompt(args) });
  try {
    return await fn({ store, delivery, posted });
  } finally {
    oc._setOcTransport(prev);
    oc.setPromptOrigins(null);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const recordOf = (store, posted, i) => store.getRecord(posted[i].id);

test("a scheduled prompt, a webhook delivery, a plugin completion and a peer message each record their origin and source reference; none is user-authored", { skip: !sqliteOk }, async () => {
  await world(async ({ store, delivery, posted }) => {
    // schedule: a recurring job due this minute
    let jobs = [{ id: "job_1", cron: "* * * * *", prompt: "check", recurring: true, label: "", sessionID: "ses_sched", directory: "", createdAt: 0, lastFiredMinute: null }];
    await createScheduler({ load: async () => jobs, save: async (j) => { jobs = j; }, sendPrompt: (a) => delivery.deliver(a), now: () => new Date() }).tick();
    // webhook: a signed delivery on the engine path
    const secret = "whsec_x";
    const rawBody = '{"a":1}';
    const hook = { id: "hook_1", token: "a".repeat(32), secret, unsigned: false, label: "ci", instructions: "", sessionID: "ses_hook", deliveries: 0, lastDeliveredAt: null };
    const signatureHeader = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    await deliverWebhook({ token: hook.token, rawBody, signatureHeader }, { load: async () => [hook], save: async () => {}, sendPrompt: (a) => oc.sendPrompt(a), isBusy: () => false, enqueue: (sid, text, source) => delivery.deliver({ sessionId: sid, text, ...source }) });
    // plugin completion
    await notifyCapSession({ sessionID: "ses_cap", text: "built", jobId: "cap_1" }, { deliver: delivery.deliver });
    // peer message
    await sendPeerMessage(
      { sessionID: "ses_from", target: "helper", message: "hello" },
      {
        listProjects: async () => [{ tmuxSession: "w", windows: [{ index: 0, name: "main", opencodeSessionId: "ses_from", paneCurrentPath: "/w" }, { index: 1, name: "helper", opencodeSessionId: "ses_peer", paneCurrentPath: "/w" }] }],
        sendPrompt: delivery.deliver,
      },
    );
    assert.equal(posted.length, 4);
    const got = posted.map((_, i) => recordOf(store, posted, i));
    assert.deepEqual(got.map((r) => [r.sessionID, r.origin, r.sourceRef]), [
      ["ses_sched", "schedule", "job_1"],
      ["ses_hook", "webhook", "hook_1"],
      ["ses_cap", "plugin", "cap_1"],
      ["ses_peer", "peer", "ses_from"],
    ]);
    for (const p of posted) assert.equal(store.isUserAuthored(p.id), false);
    // a person's own message still records `user`
    await oc.sendPrompt({ sessionId: "ses_u", text: "typed", origin: "user" });
    assert.equal(store.getRecord(posted[4].id).origin, "user");
    assert.equal(store.isUserAuthored(posted[4].id), true);
  });
});
