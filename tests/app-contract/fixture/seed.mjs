// fixture/seed.mjs — the stateful part of the fixture, built through the server's OWN API (the apps' wire), so the same seed
// works against any server that honours the contract (today's, and the coordinator later) — never by writing its stores.
//
// What it makes (names are the handles cases use to find things again; ids are volatile and never assumed):
//   project "alpha": chat "Chat one" (a text turn, a shell tool call), chat "Chat two" (an open question)
//   project "beta":  chat "Chat one" (Manta tool calls: a work item, a hosted page, a widget), chat "Jobs" (the background-job cases run from here)
//   a schedule (in-chat follow-up), a routine, a webhook, a secret (fake value), a served page, a widget
//   background jobs: one finished, one stopped (paused)
// The model is the scripted mock (lib/model.mjs), so every turn is deterministic and costs nothing.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { callToolPrompt } from "../lib/model.mjs";

export const MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send `text`, then wait until the turn it started has ended: the prompt is in the transcript, the session is idle again and the
 * transcript ends with a completed assistant message.
 */
export async function promptAndWait(c, sessionId, text, { timeoutMs = 60_000 } = {}) {
  const before = (await c.rpc("opencode:messages", sessionId)).body?.result?.length ?? 0;
  await prompt(c, sessionId, text);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = (await c.rpc("sessions:window-status")).body?.result?.[sessionId];
    const msgs = (await c.rpc("opencode:messages", sessionId)).body?.result ?? [];
    const last = msgs.at(-1);
    if (msgs.length > before + 1 && st && !st.busy && !st.running && last?.info?.role === "assistant" && last.info?.time?.completed) return msgs;
    if (Date.now() > deadline) throw new Error(`turn did not end in ${sessionId} within ${timeoutMs}ms (status ${JSON.stringify(st)}, ${msgs.length} messages, last ${JSON.stringify(last?.info)})`);
    await sleep(400);
  }
}

/** Wait until the box holds an open question of the session (it takes the question over, and the turn goes on without the answer). */
export async function waitQuestion(c, sessionId, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const qs = ((await c.rpc("agents:questions")).body?.result ?? []).filter((q) => q.askedBy?.sessionID === sessionId || q.sessionID === sessionId || q.parentSessionID === sessionId);
    if (qs.length) return qs[0];
    if (Date.now() > deadline) throw new Error(`no question appeared for ${sessionId}`);
    await sleep(400);
  }
}

export async function prompt(c, sessionId, text) {
  const r = await c.rpc("opencode:prompt", { sessionId, text, model: MODEL });
  if (r.status !== 200) throw new Error(`prompt failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.result;
}

const must = (r, what) => {
  if (r.status !== 200) throw new Error(`seed: ${what} failed: HTTP ${r.status} ${JSON.stringify(r.body ?? r.text)?.slice(0, 400)}`);
  return r.body?.result ?? r.body;
};

/** The box refuses a model it hasn't listed yet (HTTP 200, `ok:false`), so ask until OpenCode has loaded its list. */
async function setDefaultModel(c, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = must(await c.rpc("models:set-default", { key: `${MODEL.providerID}/${MODEL.modelID}` }), "default model");
    if (answer.ok) return;
    if (Date.now() > deadline) throw new Error(`seed: default model refused: ${answer.message}`);
    await sleep(400);
  }
}

/**
 * @param {ReturnType<import("../lib/client.mjs").createClient>} c
 * @param {{ projects: {alpha:string,beta:string}, uploadsDir: string }} fixture
 */
export async function seedFixture(c, fixture) {
  const A = fixture.projects.alpha;
  const B = fixture.projects.beta;
  const out = { sessions: {}, jobs: {} };

  // a box in use has a default model, and an older app's routine (it names none) runs on it. The server would set one itself
  // only once its model list has settled, two minutes after start: too late for the seed
  await setDefaultModel(c);

  const a1 = must(await c.rpc("tmux:new-session", { name: "alpha", cwd: A, windowName: "Chat one", chatMode: true }), "new-session alpha");
  const a2 = must(await c.rpc("tmux:new-window", { sessionName: "alpha", windowName: "Chat two", cwd: A, chatMode: true }), "new-window alpha");
  const b1 = must(await c.rpc("tmux:new-session", { name: "beta", cwd: B, windowName: "Chat one", chatMode: true }), "new-session beta");
  const b2 = must(await c.rpc("tmux:new-window", { sessionName: "beta", windowName: "Jobs", cwd: B, chatMode: true }), "new-window beta Jobs");
  out.sessions = { "alpha/Chat one": a1.sessionId, "alpha/Chat two": a2.sessionId, "beta/Chat one": b1.sessionId, "beta/Jobs": b2.sessionId };

  // history: a text turn, then a real shell tool call, in alpha/Chat one
  await promptAndWait(c, a1.sessionId, "Reply with exactly: first answer");
  await promptAndWait(c, a1.sessionId, "Run exactly this shell command and nothing else: echo fixture-ok . Then reply with exactly: ran it");

  // an open question in alpha/Chat two
  await promptAndWait(c, a2.sessionId, "Use the question tool to ask which fruit");
  await waitQuestion(c, a2.sessionId);

  // Manta tool calls from beta/Chat one — each reaches the box as in production (tool → plugin → /api/…), carrying the call's own
  // session / message / call ids, which is what the work tracker, hosted pages, widgets and the outbox check
  const pageFile = join(fixture.uploadsDir, "page.html");
  writeFileSync(pageFile, "<!doctype html><title>fixture</title><h1>fixture page</h1>\n");
  await promptAndWait(c, b1.sessionId, callToolPrompt("tracker_file", { title: "Fixture item", why: "filed by the contract fixture" }));
  await promptAndWait(c, b1.sessionId, callToolPrompt("serve_page", { subdomain: "fixture-page", filePath: pageFile, ttlHours: 0 }));
  await promptAndWait(c, b1.sessionId, callToolPrompt("widget_show", { html: "<!doctype html><html><body><p>fixture widget</p></body></html>", title: "Fixture widget", width: 320, height: 120 }));

  // schedule (an in-chat follow-up), routine, webhook, secret, page, widget — each through its own route
  out.schedule = must(
    await c.http("POST", "/api/schedule", { body: { cron: "0 9 * * 1", prompt: "Weekly check", recurring: true, label: "weekly check", sessionID: a1.sessionId, directory: A } }),
    "schedule",
  );
  out.routine = must(await c.rpc("routines:create", { name: "Fixture routine", prompt: "Summarise the repository.", directory: A, cron: "0 8 * * *", icon: "book", enabled: true }), "routine");
  out.webhook = must(
    await c.http("POST", "/api/webhook", { body: { label: "fixture hook", instructions: "Summarise the payload.", unsigned: false, sessionID: a1.sessionId, directory: A } }),
    "webhook",
  );
  out.secret = must(await c.rpc("secrets:set", { key: "FIXTURE_TOKEN", value: "fake-not-a-secret", hint: "fixture", scope: "shared" }), "secret");
  return out;
}
