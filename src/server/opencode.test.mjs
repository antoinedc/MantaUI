import { applyPreamble } from "./handoff/engine.mjs";
import { handoffMessageRule } from "./handoff/thread.mjs";
import { mapTimeline } from "../shared/opencodeV2.mjs";
import { inboxItemFromV2 } from "./streamInterp.mjs";
import { createServer } from "node:http";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { restartOpencode } from "./opencodeAdmin.mjs";
import {
  apiUrl,
  _setApiBase,
  opencodeAuthHeader,
  parseSseFrame,
  createSseFramer,
  createSession,
  quietChildSession,
  sendPrompt,
  setPromptOrigins,
  setRequestObserver,
  setTopicSendHook,
  getAndClearSessionRefusal,
  getSessionAgent,
  getSessionDirectory,
  readSession,
  listMessages,
  listMessagesSince,
  RUN_LOOKBACK,
  listMessagesForRebuild,
  REBUILD_WINDOW,
  getMessage,
  readMessageStrict,
  slimTranscript,
  stripDuplicateToolOutput,
  runCommand,
  forkSession,
  compactSession,
  abortSession,
  boxAbortedAt,
  deleteSessionRaw,
  getSessionStatus,
  listSessionStatuses,
  listActiveSessionIds,
  readShellOutput,
  listRunningShells,
  knownSessionDirectories,
  cachedSessionDirectory,
  listSessions,
  sessionExists,
  listPermissions,
  listQuestions,
  replyPermission,
  replyQuestion,
  rejectQuestion,
  subscribeEvents,
  interruptSession,
  listInbox,
  cancelInboxItem,
  setInboxDelivery,
  getCommandCorrelator,
  setCommandCorrelator,
  _resetSessionDirectoryCache,
  _setOcTransport,
  _setEventStreamTransport,
  createStallMonitor,
  _getOcAgent,
  listReferences,
  findFiles,
  listCommands,
  listChildSessions,
  listRawTimeline,
  readFirstTurnEndSince,
  postSynthetic,
  moveSession,
  listAgents,
  _pooledOcRequest,
  _reuseResetStats,
  discardBody,
  getProviders,
  invalidateProvidersCache,
  _resetProvidersCacheForTests,
  PROVIDERS_CACHE_TTL_MS,
  PROVIDERS_EMPTY_TTL_MS,
  PROVIDERS_RESTART_GRACE_MS,
  modelListSettlesInMs,
  getUserSetUpProviderIds,
  whenModelListSettled,
  getDefaultModel,
  generateSessionTitle,
  generateText,
  generateTextStrict,
  lastUsedModel,
  runThrowawayAgent,
  estimateMessageListTokens,
  listModels,
  listRoutableModels,
  _normalizeProviderModel,
  claudeCliStatus,
  readProviderApiKey,
  readProviderApiKeyOrThrow,
  readProviderOAuthToken,
  readAuthedProviderIds,
  setProviderApiKey,
  removeProviderAuth,
  listProviderAuthMethods,
  startProviderOauth,
  completeProviderOauth,
  readLiveCodexEntry,
  codexEntryFromCredential,
} from "./opencode.mjs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestsEngine } from "./requests/engine.mjs";
import { createRequestStore } from "./requests/store.mjs";
import { createScopeResolver } from "./requests/scope.mjs";
import { createPromptOrigins } from "./promptOrigins.mjs";
import { buildHandlers, providerAuthStart } from "./rpc.mjs";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { json, makeWithV2 } from "./fixtures/opencodeV2Router.mjs";
import { createExaKeySync } from "./exaKeySync.mjs";

// ---------------------------------------------------------------------------
// A tiny V2 router: `routes` maps "METHOD /path" (exact pathname) to a handler
// `({url, query, body}) => body | Response`. Everything not listed is a 599, so
// an unexpected request fails the test loudly. Every request is recorded.
// ---------------------------------------------------------------------------

import { opencodeGoAdapter } from "./usageAdapters/opencodeGo.mjs";
import { kimiAdapter } from "./usageAdapters/kimi.mjs";
import { readerFromDescriptor } from "./accountReaders.mjs";

const withV2 = makeWithV2({ setTransport: _setOcTransport, resetSessionDirectoryCache: _resetSessionDirectoryCache });
const withMockFetch = (handler, fn) => {
  _setOcTransport(handler);
  return fn().finally(() => _setOcTransport(null));
};
const only = (calls, method, path) => calls.filter((c) => c.method === method && c.path === path);

const SESSION = (extra = {}) => ({
  id: "ses_a",
  projectID: "p",
  model: { providerID: "anthropic", id: "claude-haiku-4-5", variant: "default" },
  location: { directory: "/work/proj" },
  ...extra,
});

afterEach(() => {
  _setApiBase(null);
  delete process.env.MANTA_OPENCODE_PASSWORD;
});

// ---------------------------------------------------------------------------
// K1: endpoint + authentication
// ---------------------------------------------------------------------------

test("apiUrl targets local opencode port 4096 (V2 /api/* routes)", () => {
  assert.equal(apiUrl("/api/session"), "http://127.0.0.1:4096/api/session");
});

test("opencodeAuthHeader: MANTA_OPENCODE_PASSWORD overrides; Basic base64('opencode:'+password)", async () => {
  process.env.MANTA_OPENCODE_PASSWORD = "s3cret";
  assert.equal(await opencodeAuthHeader(), `Basic ${Buffer.from("opencode:s3cret").toString("base64")}`);
});

test("opencodeAuthHeader re-reads ~/.manta/opencode-password on EVERY call (file may appear after boot; nothing is cached)", async () => {
  const file = statePath("opencode-password");
  rmSync(file, { force: true });
  try {
    assert.equal(await opencodeAuthHeader(), undefined, "no file yet → no header, no throw");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "filepw\n", { mode: 0o600 });
    assert.equal(await opencodeAuthHeader(), `Basic ${Buffer.from("opencode:filepw").toString("base64")}`);
    writeFileSync(file, "changed\n");
    assert.equal(await opencodeAuthHeader(), `Basic ${Buffer.from("opencode:changed").toString("base64")}`, "a rotated password is picked up by the next call");
  } finally {
    rmSync(file, { force: true });
  }
});

test("every request carries the Authorization header; an explicit one is not overridden", async () => {
  process.env.MANTA_OPENCODE_PASSWORD = "pw";
  const want = `Basic ${Buffer.from("opencode:pw").toString("base64")}`;
  const calls = await withV2({ "GET /api/session/active": { data: {} } }, async () => {
    await listActiveSessionIds();
  });
  assert.equal(calls[0].headers.authorization, want);
});

test("the SSE request carries the Authorization header too", async () => {
  process.env.MANTA_OPENCODE_PASSWORD = "pw";
  let seen;
  _setEventStreamTransport(async (url, init) => {
    seen = { url: String(url), headers: init.headers };
    return { ok: false, status: 503, statusText: "x" };
  });
  const stop = subscribeEvents(() => {}, { reconnectMs: 60_000 });
  await new Promise((r) => setTimeout(r, 30));
  stop();
  _setEventStreamTransport(null);
  assert.equal(seen.url, "http://127.0.0.1:4096/api/event");
  assert.equal(seen.headers.authorization, `Basic ${Buffer.from("opencode:pw").toString("base64")}`);
});

test("_setApiBase points the client at another opencode (the sandbox smoke)", () => {
  _setApiBase("http://127.0.0.1:5555/");
  assert.equal(apiUrl("/api/info"), "http://127.0.0.1:5555/api/info");
});

test("parseSseFrame extracts JSON from data: lines; comments/heartbeats are null", () => {
  assert.equal(parseSseFrame('data: {"type":"x","a":1}').type, "x");
  assert.equal(parseSseFrame(": heartbeat"), null);
});

// ---------------------------------------------------------------------------
// auth-store readers (credentials live behind GET /api/credential now)
// ---------------------------------------------------------------------------

const creds = (list) => async () => list;

test("readProviderApiKey returns the ACTIVE key credential, else the first; '' when none / wrong type / unreadable", async () => {
  const list = [
    { id: "c1", integrationID: "kimi", active: false, value: { type: "key", key: "k-old" } },
    { id: "c2", integrationID: "kimi", active: true, value: { type: "key", key: "k-live" } },
    { id: "c3", integrationID: "openai", active: true, value: { type: "oauth", access: "a", refresh: "r", expires: 1 } },
  ];
  assert.equal(await readProviderApiKey("kimi", { listCredentials: creds(list) }), "k-live");
  assert.equal(await readProviderApiKey("openai", { listCredentials: creds(list) }), "", "an oauth credential never supplies a key");
  assert.equal(await readProviderApiKey("nobody", { listCredentials: creds(list) }), "");
  assert.equal(await readProviderApiKey("kimi", { listCredentials: async () => { throw new Error("down"); } }), "");
});

// #96: "no key stored" and "the store could not be read" are different answers.
// The first is a provider that is not connected; the second must reach the
// usage poller as a failed poll, or the reading it holds is deleted.
test("readProviderApiKeyOrThrow: the key, or '' when none is stored; a credential store that cannot be read throws", async () => {
  const list = [{ id: "c1", integrationID: "kimi", active: true, value: { type: "key", key: "k-live" } }];
  assert.equal(await readProviderApiKeyOrThrow("kimi", { listCredentials: creds(list) }), "k-live");
  assert.equal(await readProviderApiKeyOrThrow("nobody", { listCredentials: creds(list) }), "");
  await assert.rejects(
    readProviderApiKeyOrThrow("kimi", { listCredentials: async () => { throw new Error("down"); } }),
    /down/,
  );
});

test("opencode-go usage adapter: a failed credential read throws (a failed poll), no stored key is simply not connected", async () => {
  await withV2({ "GET /api/credential": () => new Response("boom", { status: 500 }) }, async () => {
    await assert.rejects(opencodeGoAdapter.detect(), "an unreadable credential store is not 'not connected'");
  });
  await withV2({ "GET /api/credential": { data: [] } }, async () => {
    assert.equal(await opencodeGoAdapter.detect(), false);
  });
  await withV2({ "GET /api/credential": { data: [{ id: "c1", integrationID: "opencode-go", active: true, value: { type: "key", key: "k" } }] } }, async () => {
    assert.equal(await opencodeGoAdapter.detect(), true);
  });
});

// #102: the same rule for Kimi and the descriptor-backed readers.
test("kimi usage adapter: a failed credential read throws (a failed poll), no stored key is simply not connected", async () => {
  await withV2({ "GET /api/credential": () => new Response("boom", { status: 500 }) }, async () => {
    await assert.rejects(kimiAdapter.detect(), "an unreadable credential store is not 'not connected'");
    await assert.rejects(kimiAdapter.fetch(), "a failed credential read must not become 'no key'");
    // Not a poll: its callers do not all catch, so it answers null instead of rejecting.
    assert.equal(await kimiAdapter.connectedProviderID(), null);
  });
  await withV2({ "GET /api/credential": { data: [] } }, async () => {
    assert.equal(await kimiAdapter.detect(), false);
  });
  for (const region of ["kimi-code-plan-global", "kimi-code-plan-cn"]) {
    await withV2({ "GET /api/credential": { data: [{ id: "c1", integrationID: region, active: true, value: { type: "key", key: "k" } }] } }, async () => {
      assert.equal(await kimiAdapter.detect(), true);
    });
  }
});

test("descriptor-backed usage reader: a failed credential read throws (a failed poll), no stored key is simply not connected", async () => {
  const reader = readerFromDescriptor({
    id: "samplecredits",
    providerIDs: ["samplecredits"],
    url: "https://example.com/credits",
    auth: "bearer",
    balance: { path: "account.balance", units: "dollars", sign: "positive-is-credit" },
  });
  await withV2({ "GET /api/credential": () => new Response("boom", { status: 500 }) }, async () => {
    await assert.rejects(reader.detect(), "an unreadable credential store is not 'not connected'");
    await assert.rejects(reader.fetch(), "a failed credential read must not become 'no key'");
  });
  await withV2({ "GET /api/credential": { data: [] } }, async () => {
    assert.equal(await reader.detect(), false);
  });
  await withV2({ "GET /api/credential": { data: [{ id: "c1", integrationID: "samplecredits", active: true, value: { type: "key", key: "k" } }] } }, async () => {
    assert.equal(await reader.detect(), true);
  });
});

test("readProviderOAuthToken returns the access token of an oauth credential only", async () => {
  const list = [
    { id: "c1", integrationID: "openai", active: true, value: { type: "oauth", access: "tok", refresh: "r", expires: 1 } },
    { id: "c2", integrationID: "kimi", active: true, value: { type: "key", key: "k" } },
  ];
  assert.equal(await readProviderOAuthToken("openai", { listCredentials: creds(list) }), "tok");
  assert.equal(await readProviderOAuthToken("kimi", { listCredentials: creds(list) }), "");
  assert.equal(await readProviderOAuthToken("openai", { listCredentials: async () => { throw new Error("x"); } }), "");
});

test("readAuthedProviderIds lists the distinct integrations holding a credential; [] when unreadable", async () => {
  const list = [{ integrationID: "a" }, { integrationID: "b" }, { integrationID: "a" }];
  assert.deepEqual(await readAuthedProviderIds({ listCredentials: creds(list) }), ["a", "b"]);
  assert.deepEqual(await readAuthedProviderIds({ listCredentials: async () => { throw new Error("x"); } }), []);
});

test("the credential readers go through GET /api/credential by default", async () => {
  const calls = await withV2(
    { "GET /api/credential": { data: [{ id: "c", integrationID: "kimi", active: true, value: { type: "key", key: "KK" } }] } },
    async () => {
      assert.equal(await readProviderApiKey("kimi"), "KK");
    },
  );
  assert.equal(calls.length, 1);
});

// ---- the LIVE Codex login lives in V2's credential store, not in V1's auth.json -----------------

const cred = (over = {}) => ({ id: "cred_1", integrationID: "openai", label: "default", active: true, value: { type: "oauth", methodID: "chatgpt-token-sharing", refresh: "R", access: "A", expires: 123, metadata: { accountID: "acct-1" } }, ...over });

test("codexEntryFromCredential: V2 credential → the V1-shaped entry (metadata.accountID → accountId, enterpriseUrl kept)", () => {
  assert.deepEqual(codexEntryFromCredential(cred()), { type: "oauth", access: "A", refresh: "R", expires: 123, accountId: "acct-1" });
  assert.deepEqual(
    codexEntryFromCredential(cred({ value: { type: "oauth", methodID: "m", refresh: "R", access: "A", expires: 1, metadata: { enterpriseUrl: "https://e.example", accountID: "" } } })),
    { type: "oauth", access: "A", refresh: "R", expires: 1, enterpriseUrl: "https://e.example" },
    "an empty account id is not an id",
  );
  assert.deepEqual(codexEntryFromCredential(cred({ value: { type: "oauth", methodID: "m", refresh: "R", access: "A", expires: 1 } })), { type: "oauth", access: "A", refresh: "R", expires: 1 });
  // not a usable ChatGPT login
  for (const bad of [null, undefined, {}, cred({ value: { type: "key", key: "sk" } }), cred({ value: { type: "external", methodID: "x" } }), cred({ value: { type: "oauth", refresh: "R", access: "", expires: 1 } })]) {
    assert.equal(codexEntryFromCredential(bad), null);
  }
});

test("readLiveCodexEntry: the ACTIVE openai credential wins over stale (rotated-out) rows, whatever the order", async () => {
  const stale = (n) => cred({ id: `cred_old${n}`, active: false, value: { type: "oauth", methodID: "m", refresh: `OLD-R${n}`, access: `OLD-A${n}`, expires: 1, metadata: { accountID: "acct-1" } } });
  const live = cred({ id: "cred_live", value: { type: "oauth", methodID: "m", refresh: "LIVE-R", access: "LIVE-A", expires: 9, metadata: { accountID: "acct-1" } } });
  const other = cred({ id: "cred_x", integrationID: "anthropic", value: { type: "oauth", methodID: "m", refresh: "X", access: "X", expires: 1 } });
  for (const rows of [[stale(1), live, stale(2), other], [other, stale(1), stale(2), live], [live, stale(1)]]) {
    const e = await readLiveCodexEntry({ listCredentials: async () => rows });
    assert.equal(e.access, "LIVE-A");
    assert.equal(e.refresh, "LIVE-R");
  }
});

test("readLiveCodexEntry: no active openai oauth → null (none, only stale rows, an active API key, other providers); a failing store → null, never a throw", async () => {
  const none = (rows) => readLiveCodexEntry({ listCredentials: async () => rows });
  assert.equal(await none([]), null);
  assert.equal(await none([cred({ active: false })]), null, "inactive rows hold burned tokens");
  assert.equal(await none([cred({ value: { type: "key", key: "sk-1" } })]), null, "an API key is not a ChatGPT login");
  assert.equal(await none([cred({ integrationID: "anthropic" })]), null);
  assert.equal(await readLiveCodexEntry({ listCredentials: async () => { throw new Error("down"); } }), null);
});

test("readLiveCodexEntry reads GET /api/credential (the default source) and nothing else", async () => {
  const calls = await withV2({ "GET /api/credential": { data: [cred({ active: false }), cred({ id: "cred_2", value: { type: "oauth", methodID: "m", refresh: "R2", access: "A2", expires: 2 } })] } }, async () => {
    assert.equal((await readLiveCodexEntry()).access, "A2");
  });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["GET /api/credential"]);
});

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

test("createSession POSTs /api/session with the location, returns the V1-shaped record and primes the directory cache", async () => {
  const calls = await withV2({ "POST /api/session": () => ({ data: SESSION({ title: "t" }) }) }, async () => {
    const s = await createSession({ directory: "/work/proj", title: "t" });
    assert.equal(s.id, "ses_a");
    assert.equal(s.directory, "/work/proj");
    assert.equal(s.title, "t");
    assert.equal(cachedSessionDirectory("ses_a"), "/work/proj");
    assert.deepEqual(knownSessionDirectories(), ["/work/proj"]);
  });
  assert.deepEqual(calls[0].body, { location: { directory: "/work/proj" }, title: "t" });
});

test("createSession omits an empty title (V2 titles the session itself)", async () => {
  const calls = await withV2({ "POST /api/session": { data: SESSION() } }, async () => {
    await createSession({ directory: "/work/proj" });
  });
  assert.equal("title" in calls[0].body, false);
});

test("createSession expands a leading ~ before POSTing (no /home/$USER/~ corruption)", async () => {
  const calls = await withV2({ "POST /api/session": () => ({ data: SESSION({ location: { directory: join(homedir(), "projects/x") } }) }) }, async () => {
    await createSession({ directory: "~/projects/x" });
  });
  assert.equal(calls[0].body.location.directory, join(homedir(), "projects/x"));
  const bare = await withV2({ "POST /api/session": { data: SESSION() } }, async () => {
    await createSession({ directory: "~" });
  });
  assert.equal(bare[0].body.location.directory, homedir());
});

test("createSession leaves an already-absolute directory untouched", async () => {
  const calls = await withV2({ "POST /api/session": { data: SESSION() } }, async () => {
    await createSession({ directory: "/srv/app" });
  });
  assert.equal(calls[0].body.location.directory, "/srv/app");
});

test("createSession forwards the metadata marker and rejects a non-object one", async () => {
  const calls = await withV2({ "POST /api/session": { data: SESSION({ metadata: { role: "probe" } }) } }, async () => {
    const s = await createSession({ directory: "/w", metadata: { role: "probe" } });
    assert.deepEqual(s.metadata, { role: "probe" });
    await assert.rejects(createSession({ directory: "/w", metadata: [1] }), /plain object/);
  });
  assert.deepEqual(calls[0].body.metadata, { role: "probe" });
});

test("createSession translates the Manta permission ruleset to V2 rules (catch-all deny FIRST, bash→shell)", async () => {
  const calls = await withV2({ "POST /api/session": { data: SESSION() } }, async () => {
    await createSession({
      directory: "/w",
      permission: [
        { permission: "*", pattern: "**", action: "deny" },
        { permission: "bash", pattern: "**", action: "allow" },
        { permission: "edit", pattern: "src/*", action: "allow" },
      ],
    });
  });
  assert.deepEqual(calls[0].body.permissions, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "shell", resource: "*", effect: "allow" },
    { action: "edit", resource: "src/*", effect: "allow" },
  ]);
});

test("createSession non-2xx carries err.status (4xx = definitive rejection)", async () => {
  await withV2({ "POST /api/session": () => new Response("bad", { status: 400 }) }, async () => {
    await assert.rejects(createSession({ directory: "/w" }), (e) => e.status === 400 && /createSession 400/.test(e.message));
  });
});

test("readSession: 200 found (mapped), 404 missing, anything else unknown", async () => {
  for (const [status, state] of [[404, "missing"], [500, "unknown"]]) {
    await withV2({ "GET /api/session/ses_a": () => new Response("x", { status }) }, async () => {
      assert.equal((await readSession("ses_a")).state, state);
    });
  }
  await withV2({ "GET /api/session/ses_a": { data: SESSION({ metadata: { m: 1 } }) } }, async () => {
    const r = await readSession("ses_a");
    assert.equal(r.state, "found");
    assert.equal(r.session.directory, "/work/proj");
    assert.deepEqual(r.session.metadata, { m: 1 });
  });
  assert.equal((await readSession("")).state, "missing");
});

test("readSession: an id that cannot be an opencode session (no `ses` prefix) is missing with no request; a ses_<uuid> id is still asked", async () => {
  await withV2({}, async (calls) => {
    for (const id of ["internal-error", "partial-complete", "7c9e6679-7425-40de-944b-e07fc1f90ae7", 42, null]) {
      assert.equal((await readSession(id)).state, "missing", String(id));
    }
    assert.equal(calls.length, 0, "no request for an id opencode would refuse as malformed");
  });
  const id = "ses_7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const calls = await withV2({ [`GET /api/session/${id}`]: () => new Response("x", { status: 404 }) }, async () => {
    assert.equal((await readSession(id)).state, "missing");
  });
  assert.equal(calls.length, 1);
});

test("sessionExists: direct lookup — 200 alive, 404 gone, 5xx/network assume alive; empty id → false with no request", async () => {
  await withV2({ "GET /api/session/ses_a": { data: SESSION() } }, async () => assert.equal(await sessionExists("ses_a"), true));
  await withV2({ "GET /api/session/ses_a": () => new Response("x", { status: 404 }) }, async () => assert.equal(await sessionExists("ses_a"), false));
  await withV2({ "GET /api/session/ses_a": () => new Response("x", { status: 503 }) }, async () => assert.equal(await sessionExists("ses_a"), true));
  _setOcTransport(async () => { throw new Error("ECONNRESET"); });
  assert.equal(await sessionExists("ses_a"), true);
  _setOcTransport(async () => { throw new Error("must not be called"); });
  assert.equal(await sessionExists(""), false);
  _setOcTransport(null);
});

test("getSessionAgent / getSessionDirectory read the session record (null on miss)", async () => {
  await withV2({ "GET /api/session/ses_a": { data: SESSION({ agent: "plan" }) } }, async () => {
    assert.equal(await getSessionAgent("ses_a"), "plan");
    assert.equal(await getSessionDirectory("ses_a"), "/work/proj");
  });
  await withV2({ "GET /api/session/ses_a": { data: SESSION() } }, async () => assert.equal(await getSessionAgent("ses_a"), null));
  await withV2({ "GET /api/session/ses_a": () => new Response("x", { status: 404 }) }, async () => {
    assert.equal(await getSessionAgent("ses_a"), null);
    assert.equal(await getSessionDirectory("ses_a"), null);
  });
});

test("listSessions maps records, passes the directory filter, follows pages and primes the cache", async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => SESSION({ id: `ses_${i}` }));
  const calls = await withV2(
    {
      "GET /api/session": ({ query }) =>
        query.cursor ? { data: [SESSION({ id: "ses_last" })], cursor: { next: null } } : { data: page1, cursor: { next: "CUR" } },
    },
    async () => {
      const out = await listSessions("/work/proj");
      assert.equal(out.length, 101);
      assert.equal(out[0].directory, "/work/proj");
      assert.equal(cachedSessionDirectory("ses_last"), "/work/proj");
    },
  );
  assert.equal(calls[0].query.directory, "/work/proj");
  assert.equal(calls[1].query.cursor, "CUR");
});

test("forkSession posts {before} and returns the NEW session (read from the fork response)", async () => {
  const calls = await withV2(
    { "POST /api/session/ses_a/fork": { data: SESSION({ id: "ses_child", fork: { sessionID: "ses_a" } }) } },
    async () => {
      const s = await forkSession({ sessionId: "ses_a", messageID: "msg_9" });
      assert.equal(s.id, "ses_child");
      assert.equal(cachedSessionDirectory("ses_child"), "/work/proj");
    },
  );
  assert.deepEqual(calls[0].body, { before: "msg_9" });
});

test("compactSession / deleteSessionRaw / abortSession hit the V2 routes", async () => {
  const calls = await withV2(
    {
      "POST /api/session/ses_a/compact": null,
      "DELETE /api/session/ses_a": null,
      "POST /api/session/ses_a/interrupt": { interrupted: true },
    },
    async () => {
      await compactSession("ses_a");
      await abortSession("ses_a");
      await deleteSessionRaw("ses_a");
    },
  );
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["POST /api/session/ses_a/compact", "POST /api/session/ses_a/interrupt", "DELETE /api/session/ses_a"]);
  assert.equal(calls[1].query.resume, "false");
});

test("boxAbortedAt: the box's own aborts are remembered (opencode reports them as asked for, like a Stop); the user's Stop is not one", async () => {
  await withV2({ "POST /api/session/ses_own/interrupt": { interrupted: true }, "POST /api/session/ses_stop/interrupt": { interrupted: true } }, async () => {
    const before = Date.now();
    await abortSession("ses_own");
    await interruptSession("ses_stop", { resume: true });
    assert.ok(boxAbortedAt("ses_own") >= before);
    assert.equal(boxAbortedAt("ses_stop"), undefined);
  });
});

test("abortSession carries a caller's bounded signal and throws on non-2xx", async () => {
  const ac = new AbortController();
  const calls = await withV2({ "POST /api/session/ses_a/interrupt": { interrupted: false } }, async () => {
    await abortSession("ses_a", { signal: ac.signal });
  });
  assert.equal(calls[0].signal, ac.signal);
  await withV2({ "POST /api/session/ses_a/interrupt": () => new Response("no", { status: 500 }) }, async () => {
    await assert.rejects(abortSession("ses_a"), /abortSession 500/);
  });
});

test("interruptSession passes resume through; abortSession is the resume=false wrapper", async () => {
  const calls = await withV2({ "POST /api/session/ses_a/interrupt": { data: { interrupted: true } } }, async () => {
    await interruptSession("ses_a", { resume: true });
    await interruptSession("ses_a");
    await abortSession("ses_a");
  });
  assert.deepEqual(calls.map((c) => c.query.resume), ["true", "false", "false"]);
});

test("listInbox / cancelInboxItem hit the V2 inbox routes", async () => {
  const items = [{ id: "msg_1", type: "user", payload: { text: "hi" }, delivery: "steer", time: { created: 5 } }];
  const calls = await withV2(
    { "GET /api/session/ses_a/inbox": { data: items }, "DELETE /api/session/ses_a/inbox/msg_1": null },
    async () => {
      assert.deepEqual(await listInbox("ses_a"), items);
      await cancelInboxItem("ses_a", "msg_1");
    },
  );
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["GET /api/session/ses_a/inbox", "DELETE /api/session/ses_a/inbox/msg_1"]);
  await withV2({ "GET /api/session/ses_a/inbox": () => new Response("no", { status: 500 }) }, async () => {
    await assert.rejects(listInbox("ses_a"), /listInbox 500/);
  });
});

test("setInboxDelivery PATCHes the inbox item with {delivery}; a refusal throws with its status", async () => {
  const calls = await withV2({ "PATCH /api/session/ses_a/inbox/msg_1": null }, async () => {
    await setInboxDelivery("ses_a", "msg_1", "steer");
    await setInboxDelivery("ses_a", "msg_1", "queue");
  });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["PATCH /api/session/ses_a/inbox/msg_1", "PATCH /api/session/ses_a/inbox/msg_1"]);
  assert.deepEqual(calls.map((c) => c.body), [{ delivery: "steer" }, { delivery: "queue" }]);
  await withV2({ "PATCH /api/session/ses_a/inbox/msg_2": () => new Response("{}", { status: 409 }) }, async () => {
    await assert.rejects(setInboxDelivery("ses_a", "msg_2", "queue"), (e) => e.status === 409 && /setInboxDelivery 409/.test(e.message));
  });
});

test("subscribeEvents calls onDisconnect when an established stream drops", async () => {
  const events = [];
  let n = 0;
  _setEventStreamTransport(async () => {
    n++;
    if (n === 1) {
      const enc = new TextEncoder();
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("data: {\"type\":\"x\"}\n\n")); c.close(); } }), { status: 200 });
    }
    return new Promise(() => {}); // the reconnect hangs
  });
  const stop = subscribeEvents(() => events.push("event"), { reconnectMs: 5, onConnect: () => events.push("connect"), onDisconnect: () => events.push("disconnect") });
  try {
    await new Promise((r) => setTimeout(r, 120));
  } finally {
    stop();
    _setEventStreamTransport(null);
  }
  assert.deepEqual(events.slice(0, 3), ["connect", "event", "disconnect"]);
});

test("createStallMonitor: unarmed until a heartbeat is seen; threshold = max(90 s, 3 x longest heartbeat gap)", () => {
  let t = 1_000;
  const m = createStallMonitor({ now: () => t });
  t += 10 * 60_000;
  assert.equal(m.stalled(), false, "no heartbeat seen: an opencode that is silent while idle never stalls");
  m.onText(": heartbeat\n\n");
  assert.equal(m.armed(), true);
  assert.equal(m.thresholdMs(), 90_000);
  t += 15_000;
  m.onText(": heartbeat\n\n");
  t += 89_000;
  assert.equal(m.stalled(), false);
  t += 2_000;
  assert.equal(m.stalled(), true, "91 s of silence after a heartbeat");
  m.onText('data: {"type":"x"}\n\n');
  assert.equal(m.stalled(), false, "any byte resets the clock");
  // A slower heartbeat raises the limit: 40 s gaps -> 120 s.
  const slow = createStallMonitor({ now: () => t });
  slow.onText(": heartbeat\n\n");
  t += 40_000;
  slow.onText(": heartbeat\n\n");
  assert.equal(slow.thresholdMs(), 120_000);
  t += 119_000;
  assert.equal(slow.stalled(), false);
  t += 2_000;
  assert.equal(slow.stalled(), true);
});

test("subscribeEvents aborts a stream that goes silent after a heartbeat and reconnects (resync path)", async () => {
  const enc = new TextEncoder();
  const log = [];
  let n = 0;
  _setEventStreamTransport(async (_url, init) => {
    n++;
    if (n === 1) {
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(": heartbeat\n\n"));
            init.signal.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch { /* closed */ } });
          },
        }),
        { status: 200 },
      );
    }
    return new Promise(() => {});
  });
  const stop = subscribeEvents(() => {}, {
    reconnectMs: 5,
    stall: { minMs: 40, checkMs: 10 },
    onConnect: ({ reconnect }) => log.push(`connect:${reconnect}`),
    onDisconnect: () => log.push("disconnect"),
  });
  try {
    await new Promise((r) => setTimeout(r, 400));
  } finally {
    stop();
    _setEventStreamTransport(null);
  }
  assert.deepEqual(log, ["connect:false", "disconnect"]);
  assert.ok(n >= 2, "a second connection was attempted");
});

test("subscribeEvents leaves a quiet stream alone when no heartbeat was ever seen", async () => {
  const log = [];
  _setEventStreamTransport(async () => new Response(new ReadableStream({ start() {} }), { status: 200 }));
  const stop = subscribeEvents(() => {}, { reconnectMs: 5, stall: { minMs: 20, checkMs: 5 }, onDisconnect: () => log.push("disconnect") });
  try {
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    stop();
    _setEventStreamTransport(null);
  }
  assert.deepEqual(log, []);
});

// ---------------------------------------------------------------------------
// prompts
// ---------------------------------------------------------------------------

test("sendPrompt POSTs {text} to /api/session/{id}/prompt; no model/agent → no model/agent request", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/prompt": { data: {} } },
    async () => {
      await sendPrompt({ sessionId: "ses_a", text: "hi" });
    },
  );
  const body = only(calls, "POST", "/api/session/ses_a/prompt")[0].body;
  assert.match(body.id, /^msg_./, "a prompt always carries a message id (minted when the caller gave none)");
  assert.deepEqual({ ...body, id: undefined }, { text: "hi", id: undefined });
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
});

test("sendPrompt with a delivery skips the model/agent sync entirely (a steered message never switches the session)", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a": { data: SESSION({ agent: "plan" }) }, "POST /api/session/ses_a/prompt": { data: {} } },
    async () => {
      await sendPrompt({ sessionId: "ses_a", text: "steer", delivery: "steer", model: { providerID: "anthropic", modelID: "claude-opus-4-8" }, agent: "build" });
    },
  );
  assert.equal(calls.filter((c) => c.method === "GET").length, 0, "the session is not even read");
  assert.equal(calls.filter((c) => c.path.endsWith("/model") || c.path.endsWith("/agent")).length, 0);
  assert.equal(only(calls, "POST", "/api/session/ses_a/prompt")[0].body.delivery, "steer");
});

test("sendPrompt registers its id as ours BEFORE the POST; a definitive 4xx drops it, a 5xx keeps it", async () => {
  const c = getCommandCorrelator();
  const seen = [];
  await withV2(
    {
      "GET /api/session/ses_a": { data: SESSION() },
      "POST /api/session/ses_a/prompt": (call) => {
        seen.push(c.isOurPromptId("ses_a", call.body.id));
        return call.body.id === "msg_bad" ? new Response("no", { status: 400 }) : call.body.id === "msg_5xx" ? new Response("boom", { status: 503 }) : { data: {} };
      },
    },
    async () => {
      await sendPrompt({ sessionId: "ses_a", text: "ok", messageID: "msg_ok" });
      await assert.rejects(sendPrompt({ sessionId: "ses_a", text: "x", messageID: "msg_bad" }), (e) => e.status === 400);
      await assert.rejects(sendPrompt({ sessionId: "ses_a", text: "x", messageID: "msg_5xx" }), (e) => e.status === 503);
    },
  );
  assert.deepEqual(seen, [true, true, true], "registered before each POST went out");
  assert.equal(c.isOurPromptId("ses_a", "msg_ok"), true, "stays until its enqueue is observed");
  assert.equal(c.isOurPromptId("ses_a", "msg_bad"), false, "a definitive refusal never reached the inbox");
  assert.equal(c.isOurPromptId("ses_a", "msg_5xx"), true, "a 5xx might have been accepted");
});

test("sendPrompt: a retry after a connection reset that DID reach opencode re-posts the same id, so opencode keeps ONE message", async () => {
  // opencode answers a repeated prompt id with the original message (docs/opencode-v2/spikes/round1-b.md B2).
  const stored = new Map();
  let posts = 0;
  await withV2(
    {
      "GET /api/session/ses_a": { data: SESSION() },
      "POST /api/session/ses_a/prompt": (call) => {
        posts += 1;
        if (!stored.has(call.body.id)) stored.set(call.body.id, call.body.text);
        if (posts === 1) throw new Error("read ECONNRESET"); // accepted, but the answer never came back
        return { data: {} };
      },
    },
    async () => {
      await assert.rejects(sendPrompt({ sessionId: "ses_a", text: "hello", messageID: "msg_client" }), /ECONNRESET/);
      await sendPrompt({ sessionId: "ses_a", text: "hello", messageID: "msg_client" });
    },
  );
  assert.equal(posts, 2);
  assert.deepEqual([...stored], [["msg_client", "hello"]]);
});

test("sendPrompt: what the model is told about a spoken message travels inside the message, and no screen shows it", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/prompt": { data: {} } },
    async () => {
      await sendPrompt({ sessionId: "ses_a", text: "yes, ship it", delivery: "queue", spoken: { noteId: "n1", recordedAt: Date.UTC(2026, 11, 23, 9, 30) } });
    },
  );
  const { files } = calls.find((c) => c.path.endsWith("/prompt")).body;
  assert.equal(files.length, 1);
  const data = files[0].uri.replace("data:text/plain;base64,", "");
  assert.match(Buffer.from(data, "base64").toString(), /yes, ship it.*spoken.*2026-12-23T09:30:00\.000Z/s);

  // as opencode stores it (measured on 2.6.7): the words are all a screen gets
  const stored = [{ name: files[0].name, mime: "text/plain", data, source: { type: "inline" } }];
  const [drawn] = mapTimeline([{ type: "user", id: "msg_1", text: "yes, ship it", files: stored, time: { created: 1 } }], { sessionID: "ses_a" });
  assert.deepEqual(drawn.parts.map((p) => [p.type, p.text]), [["text", "yes, ship it"]]);
  assert.equal(inboxItemFromV2({ type: "user", id: "msg_1", payload: { text: "yes, ship it", files: stored } }).attachmentCount, 0);
});

test("sendPrompt: a spoken message that carries a handoff's text is still quoted as the words said", async () => {
  const spoken = { noteId: "n1", recordedAt: 5 };
  const carried = applyPreamble("prompt", { text: "yes, ship it", spoken }, "HANDOFF TEXT");
  const calls = await withV2(
    { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/prompt": { data: {} } },
    async () => {
      await sendPrompt({ sessionId: "ses_a", ...carried, delivery: "steer" });
    },
  );
  const { body } = calls.find((c) => c.path.endsWith("/prompt"));
  assert.match(body.text, /^HANDOFF TEXT/);
  const note = Buffer.from(body.files[0].uri.replace("data:text/plain;base64,", ""), "base64").toString();
  assert.match(note, /“yes, ship it” was spoken/);
  assert.deepEqual(body.metadata, { spoken });
});

test("sendPrompt passes a message's metadata on, beside a spoken note's", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/prompt": { data: {} } },
    async () => {
      await sendPrompt({ sessionId: "ses_a", text: "hi", delivery: "steer", metadata: { askFrom: { sessionId: "ses_m", messageId: "msg_1" } }, spoken: { noteId: "n1", recordedAt: 5 } });
    },
  );
  assert.deepEqual(calls.find((c) => c.path.endsWith("/prompt")).body.metadata, { askFrom: { sessionId: "ses_m", messageId: "msg_1" }, spoken: { noteId: "n1", recordedAt: 5 } });
});

test("sendPrompt: attachments → files, mentions → agents, messageID → id, delivery passed through", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/prompt": { data: {} } },
    async () => {
      await sendPrompt({
        sessionId: "ses_a",
        text: "look @explore",
        attachments: [{ remotePath: "/up/a.png", mime: "image/png", filename: "a.png" }],
        mentions: [{ name: "explore", source: { value: "@explore", start: 5, end: 13 } }],
        messageID: "msg_x",
        delivery: "queue",
      });
    },
  );
  assert.deepEqual(only(calls, "POST", "/api/session/ses_a/prompt")[0].body, {
    text: "look @explore",
    files: [{ uri: "file:///up/a.png", name: "a.png" }],
    agents: [{ name: "explore", mention: { start: 5, end: 13, text: "@explore" } }],
    id: "msg_x",
    delivery: "queue",
  });
});

test("sendPrompt sets the session MODEL only when it differs (V2 keeps the model on the session)", async () => {
  const model = { providerID: "anthropic", modelID: "claude-opus-5-5", variant: "high" };
  const calls = await withV2(
    { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/model": null, "POST /api/session/ses_a/prompt": { data: {} } },
    async () => {
      await sendPrompt({ sessionId: "ses_a", text: "x", model });
      await sendPrompt({ sessionId: "ses_a", text: "y", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" } });
    },
  );
  const sets = only(calls, "POST", "/api/session/ses_a/model");
  assert.equal(sets.length, 1, "the second prompt names the model the session already has");
  assert.deepEqual(sets[0].body, { model: { providerID: "anthropic", id: "claude-opus-5-5", variant: "high" } });
  assert.equal("model" in only(calls, "POST", "/api/session/ses_a/prompt")[0].body, false, "the prompt body never carries a model");
});

test("sendPrompt agent: an explicit agent is set when different; omitting it after plan mode returns to build", async () => {
  const state = { agent: undefined };
  const calls = await withV2(
    {
      "GET /api/session/ses_a": () => ({ data: SESSION({ agent: state.agent }) }),
      "POST /api/session/ses_a/agent": ({ body }) => { state.agent = body.agent; return null; },
      "POST /api/session/ses_a/prompt": { data: {} },
    },
    async () => {
      await sendPrompt({ sessionId: "ses_a", text: "plan it", agent: "plan" });
      await sendPrompt({ sessionId: "ses_a", text: "again", agent: "plan" });
      await sendPrompt({ sessionId: "ses_a", text: "now build" });
      await sendPrompt({ sessionId: "ses_a", text: "and again" });
    },
  );
  assert.deepEqual(only(calls, "POST", "/api/session/ses_a/agent").map((c) => c.body.agent), ["plan", "build"]);
});

test("sendPrompt non-2xx carries status + Retry-After (BET-1230) and records the transport refusal (BET-1270 6c)", async () => {
  await withV2(
    {
      "GET /api/session/ses_a": { data: SESSION() },
      "POST /api/session/ses_a/prompt": () => new Response("limit", { status: 429, headers: { "retry-after": "7" } }),
    },
    async () => {
      await assert.rejects(sendPrompt({ sessionId: "ses_a", text: "x" }), (e) => e.status === 429 && e.retryAfterMs === 7000);
      assert.deepEqual(getAndClearSessionRefusal("ses_a"), { httpStatus: 429, retryAfterMs: 7000 });
      assert.equal(getAndClearSessionRefusal("ses_a"), undefined, "read-and-clear");
    },
  );
});

test("sendPrompt on an unknown session fails with the 404 (nothing is posted)", async () => {
  const calls = await withV2({ "GET /api/session/ses_gone": () => new Response("nf", { status: 404 }) }, async () => {
    await assert.rejects(sendPrompt({ sessionId: "ses_gone", text: "x" }), (e) => e.status === 404);
  });
  assert.equal(calls.length, 1);
});

test("runCommand POSTs {name, text} to the command route", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/command": null },
    async () => {
      await runCommand({ sessionId: "ses_a", command: "init", arguments: "now" });
    },
  );
  assert.deepEqual(only(calls, "POST", "/api/session/ses_a/command")[0].body, { name: "init", text: "now" });
});

test("runCommand with a delivery forwards it and skips the model/agent sync", async () => {
  const calls = await withV2({ "POST /api/session/ses_a/command": null }, async () => {
    await runCommand({ sessionId: "ses_a", command: "review", arguments: "HEAD~1", delivery: "steer", agent: "build" });
  });
  assert.deepEqual(only(calls, "POST", "/api/session/ses_a/command")[0].body, { name: "review", text: "HEAD~1", delivery: "steer" });
  // The only read is the skill lookup (is `review` a skill?) — no session read for a model/agent sync.
  assert.equal(calls.filter((c) => c.method === "GET" && c.path !== "/api/skill").length, 0);
});

test("runCommand opens a correlation window around the POST and finishes it on success AND on failure", async () => {
  const log = [];
  const prev = getCommandCorrelator();
  setCommandCorrelator({
    openWindow: (sid, a) => {
      log.push(["open", sid, a.name, a.arguments]);
      return { finish: (r) => log.push(["finish", r.ok, r.status]) };
    },
    originOf: () => null,
  });
  try {
    await withV2({ "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/command": null }, async () => {
      await runCommand({ sessionId: "ses_a", command: "init", arguments: "now" });
    });
    await withV2({ "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/command": () => new Response("bad", { status: 404 }) }, async () => {
      await assert.rejects(runCommand({ sessionId: "ses_a", command: "nope", arguments: "" }));
    });
    await withV2({ "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/command": () => { throw new Error("socket hang up"); } }, async () => {
      await assert.rejects(runCommand({ sessionId: "ses_a", command: "net", arguments: "" }));
    });
  } finally {
    setCommandCorrelator(prev);
  }
  assert.deepEqual(log, [
    ["open", "ses_a", "init", "now"], ["finish", true, undefined],
    ["open", "ses_a", "nope", ""], ["finish", false, 404],
    ["open", "ses_a", "net", ""], ["finish", false, undefined],
  ]);
});

test("listMessages / getMessage stamp info.command on user messages with a recorded origin", async () => {
  const prev = getCommandCorrelator();
  setCommandCorrelator({ ...prev, originOf: (id) => (id === "msg_u" ? { name: "review", arguments: "HEAD~1" } : null) });
  try {
    const record = { id: "msg_u", type: "user", text: "expanded template", time: { created: 1 } };
    const timeline = { "GET /api/session/ses_a": { data: SESSION() }, "GET /api/session/ses_a/message": { data: [record] }, "GET /api/session/ses_a/message/msg_u": { data: record } };
    await withV2(timeline, async () => {
      const list = await listMessages("ses_a");
      assert.deepEqual(list[0].info.command, { name: "review", arguments: "HEAD~1" });
      const one = await getMessage("ses_a", "msg_u");
      assert.deepEqual(one.info.command, { name: "review", arguments: "HEAD~1" });
    });
  } finally {
    setCommandCorrelator(prev);
  }
});

test("listMessages / getMessage stamp info.origin on user messages whose sender the box recorded (background kinds only)", async () => {
  const asked = [];
  setPromptOrigins({
    record: () => true,
    getRecords: (ids) => (asked.push(ids), new Map([["msg_sched", { origin: "schedule", sourceRef: "job_1" }], ["msg_me", { origin: "user", sourceRef: null }]])),
  });
  try {
    const sched = { id: "msg_sched", type: "user", text: "check the review", time: { created: 1 } };
    const me = { id: "msg_me", type: "user", text: "hello", time: { created: 2 } };
    const old = { id: "msg_old", type: "user", text: "from before recording", time: { created: 0 } };
    const timeline = {
      "GET /api/session/ses_a": { data: SESSION() },
      "GET /api/session/ses_a/message": { data: [old, sched, me] },
      "GET /api/session/ses_a/message/msg_sched": { data: sched },
    };
    await withV2(timeline, async () => {
      const list = await listMessages("ses_a");
      assert.deepEqual(list.map((m) => m.info.origin), [undefined, { kind: "schedule", ref: "job_1" }, undefined], "a person's message and an unrecorded one carry none");
      const one = await getMessage("ses_a", "msg_sched");
      assert.deepEqual(one.info.origin, { kind: "schedule", ref: "job_1" });
    });
    assert.ok(asked.length >= 2 && asked.every((ids) => ids.every((i) => i.startsWith("msg_"))));
  } finally {
    setPromptOrigins(null);
  }
});

test("listMessages without an origin store (or an older store with no getRecords) sends no info.origin", async () => {
  const record = { id: "msg_sched", type: "user", text: "x", time: { created: 1 } };
  const timeline = { "GET /api/session/ses_a": { data: SESSION() }, "GET /api/session/ses_a/message": { data: [record] } };
  for (const store of [null, { record: () => true }]) {
    setPromptOrigins(store);
    try {
      await withV2(timeline, async () => {
        assert.equal((await listMessages("ses_a"))[0].info.origin, undefined);
      });
    } finally {
      setPromptOrigins(null);
    }
  }
});

test("runCommand non-2xx carries err.status (admission: definitive 4xx vs unknown)", async () => {
  await withV2(
    { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/command": () => new Response("bad", { status: 400 }) },
    async () => {
      await assert.rejects(runCommand({ sessionId: "ses_a", command: "nope", arguments: "" }), (e) => e.status === 400);
    },
  );
});

test("runCommand on a skill sends `/<skill> <args>` as a prompt with the skill attached, not to the command route", async () => {
  const calls = await withV2(
    {
      "GET /api/skill": { data: [{ id: "impeccable", name: "impeccable", path: "/s", content: "c" }] },
      "GET /api/session/ses_a": { data: SESSION() },
      "POST /api/session/ses_a/prompt": null,
      "POST /api/session/ses_a/command": null,
    },
    async () => {
      await runCommand({ sessionId: "ses_a", command: "impeccable", arguments: "init" });
    },
  );
  assert.equal(only(calls, "POST", "/api/session/ses_a/command").length, 0);
  const { id: skillPromptId, ...skillPromptBody } = only(calls, "POST", "/api/session/ses_a/prompt")[0].body;
  assert.match(skillPromptId, /^msg_/);
  assert.deepEqual(skillPromptBody, {
    text: "/impeccable init",
    skills: [{ id: "impeccable", mention: { start: 0, end: 11, text: "/impeccable" } }],
  });
});

// ---- prompt origins (shared-knowledge §9.2): recorded at the one chokepoint ----

function originRecorder() {
  const rows = [];
  return { rows, record: (r) => { rows.push(r); return true; } };
}

test("ordinary chat RPC through the real V2 sender and canonical timeline tracks its first ask and retains an answer without any job", async () => {
  const dir = mkdtempSync(join(tmpdir(), "requests-v2-")), timeline = [];
  const origins = createPromptOrigins({ path: join(dir, "origins.sqlite") });
  const store = createRequestStore({ path: join(dir, "requests", "state.sqlite"), now: () => 1000 });
  const ask = "Tell me the category with the most rows", finding = "Alpha has two rows, more than Beta.";
  const engine = createRequestsEngine({ store, origins, oc: { listMessagesSince, getMessage }, resolveScope: async () => ({ tracked: true, projectSlug: "pilot-0123456789" }), classifySession: async () => "led", resolveWriter: async () => ({ providerID: "fixture", modelID: "scripted" }), now: () => 1000,
    generate: async ({ instruction }) => {
      const p = JSON.parse(instruction.split("PACKET=")[1]);
      return JSON.stringify(p.source.userMessageId ? { v: 1, intents: [{ kind: "new", span: { start: 0, end: ask.length, quote: ask }, requestId: null, title: "Category finding", reason: "Synthetic expected attribution", resolvesIntakeId: null }] } : { v: 1, answers: [{ request: p.requests[0].request, requestRevision: 1, findings: [{ partId: p.source.parts[0].partId, start: 0, end: finding.length, quote: finding }], receiptIds: [], coverage: "answer" }], unassignedReceiptIds: [] });
    },
  });
  setPromptOrigins(origins); setRequestObserver(engine);
  const handlers = buildHandlers(stubRpcDeps({ oc: { sendPrompt }, requests: engine }));
  try {
    await withV2({
      "GET /api/session/ses_a": { data: SESSION() },
      "GET /api/session/ses_a/message/msg_real": new Response("missing", { status: 404 }),
      "GET /api/session/ses_a/message/msg_fault": new Response("missing", { status: 404 }),
      "GET /api/session/ses_a/message": () => ({ data: [...timeline].reverse(), cursor: { next: null } }),
      "POST /api/session/ses_a/prompt": ({ body }) => { assert.ok(["msg_real", "msg_fault"].includes(body.id)); timeline.push({ id: body.id, type: "user", text: body.text, time: { created: body.id === "msg_real" ? 1100 : 1500 } }); return { data: {} }; },
    }, async (calls) => {
      await handlers["opencode:prompt"]({ sessionId: "ses_a", text: ask, messageID: "msg_real", delivery: "steer" });
      await engine.observeRaw({ type: "session.inbox.delivered", data: { sessionID: "ses_a", inboxID: "msg_real" } });
      timeline.push({ id: "msg_report", type: "assistant", agent: "build", time: { created: 1200, completed: 1300 }, content: [{ type: "text", id: "part_report", text: finding }] });
      timeline.push({ id: "idle_real", type: "idle", outcome: "succeeded", time: { created: 1400 } });
      await engine.observeRaw({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });
      const view = await handlers["requests:conversation"]({ sessionId: "ses_a" });
      assert.equal(view.tracking.state, "current");
      assert.equal(view.requests.length, 1);
      assert.equal(view.requests[0].source.span.quote, ask);
      assert.equal(view.requests[0].currentAnswer.finding, finding);
      assert.equal(view.requests[0].attempts.count, 0);
      assert.equal(calls.filter((c) => c.method === "POST").length, 1, "bookkeeping launches no child or extra prompt");
      const reserve = store.reserveHuman, tracking = store.setTracking;
      try {
        store.reserveHuman = () => { throw new Error("SQLITE_FULL /private/path"); };
        store.setTracking = () => { throw new Error("SQLITE_FULL /private/path"); };
        await handlers["opencode:prompt"]({ sessionId: "ses_a", text: "A second ordinary ask", messageID: "msg_fault" });
        assert.equal(calls.filter((c) => c.method === "POST").length, 2, "metadata disk failure must not block chat acceptance");
        const stale = await handlers["requests:conversation"]({ sessionId: "ses_a" });
        assert.equal(stale.tracking.state, "error", "a failed tracking write must not leave the old current label");
        assert.equal(stale.tracking.message, "Couldn't refresh — showing the last report");
        assert.equal(stale.requests[0].currentAnswer.finding, finding);
      } finally { store.reserveHuman = reserve; store.setTracking = tracking; }
    });
  } finally { await engine.idle(); engine.stop(); setRequestObserver(null); setPromptOrigins(null); store.close(); origins.close(); rmSync(dir, { recursive: true, force: true }); }
});

// ---- automatic request tracking through the real ingress: rpc `opencode:prompt` → the real V2 sender → the
// real prompt-origin store → the real timeline reader → the real `requests:*` handlers. Only opencode's HTTP wire is scripted. ----

const SLUGS = { "/work/proj": "proj-0123456789", "/agents/dev/home": "box-0123456789" };
function trackingIngress(sessions) {
  const dir = mkdtempSync(join(tmpdir(), "requests-ingress-"));
  const w = { dir, clock: 1000, calls: 0, identifyFails: false, timeline: {}, kinds: {}, directories: {} };
  for (const [sid, [kind, directory]] of Object.entries(sessions)) { w.kinds[sid] = kind; w.directories[sid] = directory; w.timeline[sid] = []; }
  w.origins = createPromptOrigins({ path: join(dir, "origins.sqlite") });
  w.routes = {};
  for (const sid of Object.keys(sessions)) {
    w.routes[`GET /api/session/${sid}`] = { data: SESSION({ id: sid }) };
    w.routes[`GET /api/session/${sid}/message`] = () => ({ data: [...w.timeline[sid]].reverse(), cursor: { next: null } });
    w.routes[`POST /api/session/${sid}/prompt`] = ({ body }) => { w.timeline[sid].push({ id: body.id, type: "user", text: body.text, time: { created: w.clock + 100 } }); return { data: {} }; };
  }
  w.expect = (sid, id) => { w.routes[`GET /api/session/${sid}/message/${id}`] = new Response("missing", { status: 404 }); };
  w.open = () => {
    w.store = createRequestStore({ path: join(dir, "requests", "state.sqlite"), now: () => w.clock });
    w.engine = createRequestsEngine({ store: w.store, origins: w.origins, oc: { listMessagesSince, getMessage }, now: () => w.clock,
      resolveScope: createScopeResolver({ conversationKind: async (sid) => w.kinds[sid] ?? "machine", readSession: async (sid) => ({ state: "found", session: { directory: w.directories[sid] } }),
        identify: async (d) => { if (w.identifyFails) throw new Error("registry unavailable /private/path"); return SLUGS[d] ? { slug: SLUGS[d] } : null; }, warn: () => {} }),
      classifySession: async (sid) => (w.kinds[sid] === "human" ? "led" : "not-led"), resolveWriter: async () => ({ providerID: "fixture", modelID: "scripted" }),
      generate: async ({ instruction }) => { w.calls++; const p = JSON.parse(instruction.split("PACKET=")[1]); return JSON.stringify(p.source.userMessageId ? { v: 1, intents: [{ kind: "new", span: { start: 0, end: p.source.text.length, quote: p.source.text }, requestId: null, title: p.source.text, reason: "Synthetic expected attribution", resolvesIntakeId: null }] } : { v: 1, answers: [], unassignedReceiptIds: [] }); } });
    setRequestObserver(w.engine);
    w.handlers = buildHandlers(stubRpcDeps({ oc: { sendPrompt }, requests: w.engine }));
  };
  w.restart = async () => { await w.engine.idle(); w.engine.stop(); w.store.close(); w.open(); };
  w.read = (sid) => w.handlers["requests:conversation"]({ sessionId: sid });
  w.close = async () => { await w.engine.idle(); w.engine.stop(); setRequestObserver(null); setPromptOrigins(null); w.store.close(); w.origins.close(); rmSync(dir, { recursive: true, force: true }); };
  setPromptOrigins(w.origins); w.open();
  return w;
}

test("real ingress: a person's ask is tracked in an agent's own conversation and a lead chat, each in its own scope; machine events and delegated work are not requests", async () => {
  const w = trackingIngress({ ses_lead: ["human", "/work/proj"], ses_dev: ["human", "/agents/dev/home"], ses_job: ["machine", "/work/proj"] });
  try {
    const asks = { ses_lead: "Add dark mode to the settings page", ses_dev: "Dev, please review the pricing copy", ses_job: "Typed into a live background task" };
    for (const sid of Object.keys(asks)) w.expect(sid, `msg_${sid}`);
    w.expect("ses_dev", "msg_machine");
    await withV2(w.routes, async (calls) => {
      // The desktop's send (the one `opencode:prompt` stamps `user`) into a lead chat, an agent's own conversation and a live job's session.
      for (const sid of ["ses_lead", "ses_dev", "ses_job"]) await w.handlers["opencode:prompt"]({ sessionId: sid, text: asks[sid], messageID: `msg_${sid}`, delivery: "steer" });
      // Machine-generated: a delegated task's result landing in the agent's conversation.
      await sendPrompt({ sessionId: "ses_dev", text: "Task finished: the review is done", messageID: "msg_machine", delivery: "steer" });
      for (const sid of Object.keys(asks)) await w.engine.observeRaw({ type: "session.inbox.delivered", data: { sessionID: sid, inboxID: `msg_${sid}` } });
      await w.engine.reconnect(); await w.engine.idle();
      assert.equal(calls.filter((c) => c.method === "POST").length, 4, "every message was sent; tracking never held or changed a send");
    });
    const slug = async (sid) => (await w.read(sid)).requests.map((r) => [r.request.projectSlug, r.source.span.quote]);
    assert.deepEqual(await slug("ses_lead"), [[SLUGS["/work/proj"], asks.ses_lead]]);
    assert.deepEqual(await slug("ses_dev"), [[SLUGS["/agents/dev/home"], asks.ses_dev]], "the specialist's conversation is personal scope, and only the person's ask is a request");
    assert.equal(w.store.enrollment("ses_job"), null, "a live background task's session is never tracked");
    assert.deepEqual(w.store.pendingScopes(), [], "nothing is left waiting: a machine session is settled as not tracked");
    assert.equal(w.calls, 2, "one attribution per human ask; none for machine messages");
    assert.equal((await w.handlers["requests:list"]({ projectSlug: null })).requests.length, 2);
    assert.equal((await w.handlers["requests:list"]({ projectSlug: SLUGS["/work/proj"] })).requests.length, 1);
  } finally { await w.close(); }
});

test("real ingress: an ask sent while the project can't be resolved is recovered once it can, exactly once, across restart, without another ask or old history", async () => {
  const w = trackingIngress({ ses_a: ["human", "/work/proj"] });
  try {
    // A human message from before tracking existed: its origin is on record, but it is history and must stay history.
    w.timeline.ses_a.push({ id: "msg_old", type: "user", text: "An ask from long before", time: { created: 500 } });
    w.origins.record({ messageID: "msg_old", sessionID: "ses_a", origin: "user" });
    w.expect("ses_a", "msg_first"); w.identifyFails = true;
    await withV2(w.routes, async (calls) => {
      await w.handlers["opencode:prompt"]({ sessionId: "ses_a", text: "Make the pricing page", messageID: "msg_first", delivery: "steer" });
      await w.engine.observeRaw({ type: "session.inbox.delivered", data: { sessionID: "ses_a", inboxID: "msg_first" } }); await w.engine.idle();
      assert.equal(calls.filter((c) => c.method === "POST").length, 1, "the ask was sent; chat was never blocked");
      assert.equal(w.store.enrollment("ses_a"), null, "no guessed project");
      assert.equal((await w.read("ses_a")).tracking.state, "error");
      assert.equal(w.store.pendingScopes().length, 1);
      // Still failing, including across a restart: still pending, nothing invented.
      w.clock = 5000; await w.engine.reconnect(); await w.restart(); await w.engine.reconnect(); await w.engine.idle();
      assert.equal(w.store.enrollment("ses_a"), null); assert.equal(w.store.pendingScopes().length, 1);
      assert.equal((await w.read("ses_a")).tracking.state, "error", "the failure is shown again after a restart");
      assert.equal(w.calls, 0);
      // The project resolves. The sweep alone recovers the ask: nobody sends anything else.
      w.identifyFails = false; await w.engine.reconnect(); await w.engine.idle();
      const view = await w.read("ses_a");
      assert.equal(w.store.enrollment("ses_a").project_slug, SLUGS["/work/proj"]);
      assert.equal(w.store.enrollment("ses_a").since_at, 1000, "the boundary is the ask itself, not the moment the lookup recovered");
      assert.deepEqual(view.requests.map((r) => r.source.span.quote), ["Make the pricing page"], "the earlier history was not imported");
      assert.equal(view.tracking.state, "current");
      assert.equal(w.store.pendingScopes().length, 0);
      assert.equal(calls.filter((c) => c.method === "POST").length, 1, "recovery sent nothing");
      // Exactly once: more sweeps and another restart add no request, scope or attribution.
      const before = w.calls;
      await w.engine.reconnect(); await w.restart(); await w.engine.reconnect(); await w.engine.reconnect(); await w.engine.idle();
      assert.deepEqual((await w.read("ses_a")).requests.map((r) => r.source.span.quote), ["Make the pricing page"]);
      assert.equal(w.store.sessions({ enabledOnly: false }).length, 1);
      assert.equal(w.calls, before);
    });
  } finally { await w.close(); }
});

test("real ingress: a later ask after the lookup recovers keeps the first ask's boundary, so neither is lost", async () => {
  const w = trackingIngress({ ses_a: ["human", "/work/proj"] });
  try {
    w.expect("ses_a", "msg_first"); w.expect("ses_a", "msg_second"); w.identifyFails = true;
    await withV2(w.routes, async () => {
      await w.handlers["opencode:prompt"]({ sessionId: "ses_a", text: "Make the pricing page", messageID: "msg_first", delivery: "steer" });
      w.clock = 2000; w.identifyFails = false;
      await w.handlers["opencode:prompt"]({ sessionId: "ses_a", text: "Also the contact page", messageID: "msg_second", delivery: "steer" });
      await w.engine.idle();
      for (const id of ["msg_first", "msg_second"]) await w.engine.observeRaw({ type: "session.inbox.delivered", data: { sessionID: "ses_a", inboxID: id } });
      await w.engine.idle();
      assert.deepEqual((await w.read("ses_a")).requests.map((r) => r.source.span.quote).sort(), ["Also the contact page", "Make the pricing page"]);
      assert.equal(w.store.enrollment("ses_a").since_at, 1000);
    });
  } finally { await w.close(); }
});

test("the live V2 prompt chokepoint reserves request proof before POST and distinguishes accepted, refused and unknown", async () => {
  const facts = [];
  setPromptOrigins(originRecorder());
  setRequestObserver({ beforePrompt: (f) => facts.push(["before", f]), afterPrompt: (f) => facts.push(["after", f]) });
  try {
    for (const [status, outcome] of [[200, "accepted"], [400, "refused"], [503, "unknown"]]) {
      facts.length = 0;
      await withV2({
        "GET /api/session/ses_a": { data: SESSION() },
        "GET /api/session/ses_a/message/msg_request": new Response("missing", { status: 404 }),
        "POST /api/session/ses_a/prompt": () => {
          assert.equal(facts[0]?.[0], "before");
          assert.equal(facts[0][1].messageId, "msg_request");
          assert.equal(facts[0][1].mayRecord, true);
          return new Response("{}", { status });
        },
      }, async () => {
        const send = sendPrompt({ sessionId: "ses_a", text: "ordinary ask", messageID: "msg_request", origin: "user", delivery: "steer" });
        if (status === 200) await send; else await assert.rejects(send);
      });
      assert.equal(facts.at(-1)[1].outcome, outcome);
      assert.equal(facts.at(-1)[1].text, "ordinary ask");
    }
  } finally { setRequestObserver(null); setPromptOrigins(null); }
});

test("topics: the topic hook records a person's message BEFORE the post, and a failing record for a named topic means nothing is posted", async () => {
  const order = [];
  setTopicSendHook(async (f) => { order.push(["record", f]); });
  try {
    await withV2({
      "GET /api/session/ses_a": { data: SESSION() },
      "POST /api/session/ses_a/prompt": () => { order.push(["post"]); return new Response("{}", { status: 200 }); },
    }, async () => {
      await sendPrompt({ sessionId: "ses_a", text: "into a topic", messageID: "msg_t1", origin: "user", delivery: "steer", topicId: "top_1" });
      await sendPrompt({ sessionId: "ses_a", text: "plain", messageID: "msg_t2", origin: "user", delivery: "steer" });
      await sendPrompt({ sessionId: "ses_a", text: "background", messageID: "msg_t3", origin: "unknown", delivery: "steer", topicId: "top_1" });
    });
    assert.deepEqual(order.map((o) => o[0]), ["record", "post", "record", "post", "post"], "recorded first; a background message is not recorded");
    assert.deepEqual(order[0][1], { sessionId: "ses_a", messageId: "msg_t1", topicId: "top_1", origin: "user" });
    assert.equal(order[2][1].topicId, null);

    // an answer to a question card says so: the project chat doesn't move for it
    order.length = 0;
    await withV2({ "POST /api/session/ses_a/prompt": () => new Response("{}", { status: 200 }), "GET /api/session/ses_a": { data: SESSION() } }, async () => {
      await sendPrompt({ sessionId: "ses_a", text: "Yes", messageID: "msg_a1", origin: "user", delivery: "steer", cardAnswer: true });
    });
    assert.equal(order[0][1].cardAnswer, true);

    order.length = 0;
    setTopicSendHook(async () => { throw new Error("That topic isn't in this chat any more"); });
    const calls = await withV2({
      "GET /api/session/ses_a": { data: SESSION() },
      "POST /api/session/ses_a/prompt": () => { order.push(["post"]); return new Response("{}", { status: 200 }); },
    }, async () => {
      await assert.rejects(sendPrompt({ sessionId: "ses_a", text: "x", messageID: "msg_t4", origin: "user", delivery: "steer", topicId: "top_bad" }), /isn't in this chat/);
      // without a topic the same failure is only bookkeeping: the message still goes
      await sendPrompt({ sessionId: "ses_a", text: "y", messageID: "msg_t5", origin: "user", delivery: "steer" });
    });
    assert.deepEqual(order, [["post"]], "only the message with no topic was posted");
    assert.equal(only(calls, "POST", "/api/session/ses_a/prompt").length, 1);
  } finally { setTopicSendHook(null); }
});

test("sendPrompt records the origin only AFTER opencode accepted the message; the default is unknown", async () => {
  const store = originRecorder();
  setPromptOrigins(store);
  try {
    let rowsDuringPost = null;
    const calls = await withV2(
      {
        "GET /api/session/ses_a": { data: SESSION() },
        "GET /api/session/ses_a/message/msg_mine": new Response("nope", { status: 404 }),
        "POST /api/session/ses_a/prompt": () => {
          rowsDuringPost ??= store.rows.length;
          return { data: {} };
        },
      },
      async () => {
        await sendPrompt({ sessionId: "ses_a", text: "hi", origin: "user", messageID: "msg_mine" });
        await sendPrompt({ sessionId: "ses_a", text: "bg" });
      },
    );
    assert.equal(rowsDuringPost, 0, "nothing is written before the request is answered");
    const bodies = only(calls, "POST", "/api/session/ses_a/prompt").map((c) => c.body);
    assert.deepEqual(store.rows[0], { messageID: "msg_mine", sessionID: "ses_a", origin: "user" });
    assert.equal(store.rows[1].messageID, bodies[1].id, "a minted id is what gets recorded");
    assert.equal(store.rows[1].origin, "unknown");
    assert.equal(only(calls, "GET", "/api/session/ses_a/message/msg_mine").length, 1, "a caller-chosen id is checked before the send");
    assert.equal(calls.filter((c) => c.method === "GET" && c.path.includes("/message/")).length, 1, "a minted id is not looked up");
  } finally {
    setPromptOrigins(null);
  }
});

test("FR-004 a user prompt records whether its session was running when it was sent: a steer / queue delivery is busy, an idle send takes the store's own read made BEFORE the request, other origins carry nothing", async () => {
  const store = originRecorder();
  const running = new Map();
  store.isBusy = (sid) => running.get(sid) ?? null;
  setPromptOrigins(store);
  try {
    await withV2(
      {
        "GET /api/session/ses_a": { data: SESSION() },
        "POST /api/session/ses_a/prompt": () => {
          running.set("ses_a", true); // the send itself makes the session run: it must not be what is read
          return { data: {} };
        },
      },
      async () => {
        await sendPrompt({ sessionId: "ses_a", text: "steer", origin: "user", delivery: "steer" });
        await sendPrompt({ sessionId: "ses_a", text: "later", origin: "user", delivery: "queue" });
        running.delete("ses_a");
        await sendPrompt({ sessionId: "ses_a", text: "unknown state", origin: "user" });
        await sendPrompt({ sessionId: "ses_a", text: "bg", origin: "schedule" });
      },
    );
    const busyOf = (i) => store.rows[i].busy;
    assert.equal(store.rows.length, 4, JSON.stringify(store.rows));
    assert.equal(busyOf(0), true, "delivery steer → the session was running");
    assert.equal(busyOf(1), true, "delivery queue → the session was running");
    assert.equal(busyOf(2), null, "no state known → unknown");
    assert.equal("busy" in store.rows[3], false, "a schedule prompt carries no busy");
  } finally {
    setPromptOrigins(null);
  }
});

test("a user prompt is recorded as the one that began a chat only when this box created the chat and nothing was sent into it before (positive evidence, never inferred)", async () => {
  const store = originRecorder();
  setPromptOrigins(store);
  try {
    await withV2(
      {
        "POST /api/session": () => ({ data: SESSION({ id: "ses_new" }) }),
        "GET /api/session/ses_new": { data: SESSION({ id: "ses_new" }) },
        "GET /api/session/ses_old": { data: SESSION({ id: "ses_old" }) },
        "POST /api/session/ses_new/prompt": { data: {} },
        "POST /api/session/ses_old/prompt": { data: {} },
      },
      async () => {
        await createSession({ directory: "/work/proj" });
        await sendPrompt({ sessionId: "ses_new", text: "start", origin: "user" });
        await sendPrompt({ sessionId: "ses_new", text: "second", origin: "user" });
        // a chat the box did not create (it predates this process, or was resumed after its history was pruned)
        await sendPrompt({ sessionId: "ses_old", text: "resumed", origin: "user" });
      },
    );
    assert.equal(store.rows.length, 3);
    assert.equal(store.rows[0].fresh, true, "the first message into a chat this box created");
    assert.equal("fresh" in store.rows[1], false, "the second message into it");
    assert.equal("fresh" in store.rows[2], false, "a chat nobody saw created");
  } finally {
    setPromptOrigins(null);
  }
});

test("anything sent into a fresh chat first — an automation's prompt, a slash command — uses up the evidence, so the owner's later message is not 'a new chat'", async () => {
  const store = originRecorder();
  setPromptOrigins(store);
  try {
    await withV2(
      {
        "POST /api/session": () => ({ data: SESSION({ id: "ses_sch" }) }),
        "GET /api/session/ses_sch": { data: SESSION({ id: "ses_sch" }) },
        "POST /api/session/ses_sch/prompt": { data: {} },
        "POST /api/session/ses_sch/command": null,
      },
      async () => {
        await createSession({ directory: "/work/proj" });
        await sendPrompt({ sessionId: "ses_sch", text: "scheduled", origin: "schedule" });
        await sendPrompt({ sessionId: "ses_sch", text: "owner", origin: "user" });
        await createSession({ directory: "/work/proj" }); // the same fake answers again: the chat is fresh once more, then a command goes in first
        await runCommand({ sessionId: "ses_sch", command: "init", arguments: "" });
        await sendPrompt({ sessionId: "ses_sch", text: "after the command", origin: "user" });
      },
    );
    assert.deepEqual(store.rows.map((r) => [r.origin, "fresh" in r]), [["schedule", false], ["user", false], ["user", false]]);
  } finally {
    setPromptOrigins(null);
  }
});

test("a refused (4xx) first prompt leaves the chat fresh for the next one; an answer that may have been accepted does not (never claim a start without evidence)", async () => {
  const store = originRecorder();
  setPromptOrigins(store);
  try {
    let status = 400;
    await withV2(
      {
        "POST /api/session": () => ({ data: SESSION({ id: "ses_r" }) }),
        "GET /api/session/ses_r": { data: SESSION({ id: "ses_r" }) },
        "POST /api/session/ses_r/prompt": () => new Response("no", { status }),
      },
      async () => {
        await createSession({ directory: "/work/proj" });
        await sendPrompt({ sessionId: "ses_r", text: "refused", origin: "user" }).catch(() => {}); // 400: definitely not accepted
        status = 200;
        await sendPrompt({ sessionId: "ses_r", text: "again", origin: "user" });
        status = 503; // fresh again after a new chat; this one may or may not have been accepted
        await createSession({ directory: "/work/proj" });
        await sendPrompt({ sessionId: "ses_r", text: "maybe", origin: "user" }).catch(() => {});
        status = 200;
        await sendPrompt({ sessionId: "ses_r", text: "later", origin: "user" });
      },
    );
    assert.deepEqual(store.rows.map((r) => [r.fresh === true]), [[true], [false]], "the refused one is not recorded; the next one began the chat; after the uncertain one nothing claims a start");
  } finally {
    setPromptOrigins(null);
  }
});

test("FR-004 an idle user send records busy=false from the state read before the request", async () => {
  const store = originRecorder();
  store.isBusy = () => false;
  setPromptOrigins(store);
  try {
    await withV2({ "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/prompt": { data: {} } }, async () => {
      await sendPrompt({ sessionId: "ses_a", text: "hi", origin: "user" });
    });
    assert.equal(store.rows[0].busy, false);
  } finally {
    setPromptOrigins(null);
  }
});

test("the id check runs only for a user origin, and alongside the session-controls sync rather than after it", async () => {
  const store = originRecorder();
  setPromptOrigins(store);
  try {
    const events = [];
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    await withV2(
      {
        "GET /api/session/ses_a": async () => { events.push("session:start"); await sleepMs(40); events.push("session:end"); return { data: SESSION() }; },
        "GET /api/session/ses_a/message/msg_mine": () => { events.push("check"); return new Response("nope", { status: 404 }); },
        "POST /api/session/ses_a/prompt": () => { events.push("post"); return { data: {} }; },
      },
      async () => {
        await sendPrompt({ sessionId: "ses_a", text: "hi", origin: "user", messageID: "msg_mine" });
      },
    );
    assert.ok(events.indexOf("check") < events.indexOf("session:end"), `the check started before the sync finished: ${events}`);
    assert.ok(events.indexOf("check") < events.indexOf("post"));
    assert.equal(store.rows.length, 1);

    // a non-user origin with a caller-chosen id: no lookup at all
    const calls = await withV2(
      { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/prompt": { data: {} } },
      async () => {
        await sendPrompt({ sessionId: "ses_a", text: "bg", origin: "schedule", messageID: "msg_sched" });
      },
    );
    assert.equal(calls.filter((c) => c.path.includes("/message/")).length, 0);
    assert.equal(store.rows.at(-1).messageID, "msg_sched");
  } finally {
    setPromptOrigins(null);
  }
});

test("a message id that already exists in the session never gets an origin (re-posting an assistant id cannot make it user-authored)", async () => {
  const store = originRecorder();
  setPromptOrigins(store);
  try {
    for (const lookup of [{ data: { id: "msg_asst", type: "assistant" } }, new Response("busy", { status: 500 })]) {
      const calls = await withV2(
        {
          "GET /api/session/ses_a": { data: SESSION() },
          "GET /api/session/ses_a/message/msg_asst": lookup,
          "POST /api/session/ses_a/prompt": { data: {} },
        },
        async () => {
          await sendPrompt({ sessionId: "ses_a", text: "forged", origin: "user", messageID: "msg_asst" });
        },
      );
      assert.equal(only(calls, "POST", "/api/session/ses_a/prompt").length, 1, "the message itself is still sent");
    }
    assert.deepEqual(store.rows, [], "existing id (or one that could not be checked) → no origin recorded");
  } finally {
    setPromptOrigins(null);
  }
});

test("a refused prompt (4xx) leaves no origin row", async () => {
  const store = originRecorder();
  setPromptOrigins(store);
  try {
    await withV2(
      {
        "GET /api/session/ses_a": { data: SESSION() },
        "GET /api/session/ses_a/message/msg_x": new Response("nope", { status: 404 }),
        "POST /api/session/ses_a/prompt": new Response("bad", { status: 400 }),
      },
      async () => {
        await assert.rejects(sendPrompt({ sessionId: "ses_a", text: "hi", origin: "user", messageID: "msg_x" }));
        await assert.rejects(sendPrompt({ sessionId: "ses_a", text: "hi", origin: "user" }));
      },
    );
    assert.deepEqual(store.rows, []);
  } finally {
    setPromptOrigins(null);
  }
});

test("a slash command that runs as a skill prompt is not user-authored", async () => {
  const store = originRecorder();
  setPromptOrigins(store);
  try {
    await withV2(
      {
        "GET /api/skill": { data: [{ id: "impeccable", name: "impeccable", path: "/s", content: "c" }] },
        "GET /api/session/ses_a": { data: SESSION() },
        "POST /api/session/ses_a/prompt": null,
      },
      async () => {
        await runCommand({ sessionId: "ses_a", command: "impeccable", arguments: "init", origin: "user" });
      },
    );
    assert.equal(store.rows.length, 1);
    assert.equal(store.rows[0].origin, "unknown");
  } finally {
    setPromptOrigins(null);
  }
});

test("a failing origin store never stops a prompt from being sent", async () => {
  setPromptOrigins({ record: () => { throw new Error("disk full"); } });
  try {
    const calls = await withV2(
      { "GET /api/session/ses_a": { data: SESSION() }, "POST /api/session/ses_a/prompt": { data: {} } },
      async () => {
        await sendPrompt({ sessionId: "ses_a", text: "hi", origin: "user" });
      },
    );
    assert.equal(only(calls, "POST", "/api/session/ses_a/prompt").length, 1);
  } finally {
    setPromptOrigins(null);
  }
});

test("listCommands appends skills, and a skill hides a same-named command wrapper", async () => {
  await withV2(
    {
      "GET /api/command": { data: [{ name: "init", description: "setup" }, { name: "impeccable", description: "wrapper" }] },
      "GET /api/skill": { data: [{ id: "impeccable", name: "impeccable", description: "design", path: "/s", content: "c" }] },
    },
    async () => {
      assert.deepEqual(
        (await listCommands()).map((c) => [c.name, c.description, c.source]),
        [["init", "setup", undefined], ["impeccable", "design", "skill"]],
      );
    },
  );
});

// ---------------------------------------------------------------------------
// running state
// ---------------------------------------------------------------------------

test("getSessionStatus / listActiveSessionIds / listSessionStatuses read GET /api/session/active", async () => {
  await withV2({ "GET /api/session/active": { data: { ses_a: { type: "running" }, ses_b: { type: "running" } } } }, async () => {
    _resetSessionDirectoryCache();
    assert.equal(await getSessionStatus("ses_a"), "busy");
    assert.equal(await getSessionStatus("ses_zzz"), "idle");
    assert.deepEqual((await listActiveSessionIds()).sort(), ["ses_a", "ses_b"]);
    assert.deepEqual(Object.keys(await listSessionStatuses("/work/proj")).sort(), ["ses_a", "ses_b"], "unknown directories are not filtered out");
  });
});

test("listActiveSessionIds: a caller that can afford to wait (a backstop sweep) sets how long the read may take, the 8 s default stays for everyone else", async () => {
  const slow = (ms) => (url, init) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve(json({ data: { ses_a: { type: "running" } } })), ms);
      init.signal.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      });
    });
  try {
    _setOcTransport(slow(150));
    await assert.rejects(listActiveSessionIds({ timeoutMs: 30 }), /abort/i);
    assert.deepEqual(await listActiveSessionIds({ timeoutMs: 3000 }), ["ses_a"]);
    assert.deepEqual(await listActiveSessionIds(), ["ses_a"], "no option: the read still works with the default bound");
  } finally {
    _setOcTransport(null);
  }
});

test("listSessionStatuses narrows to sessions known to live in the directory; a directory is required; non-2xx throws", async () => {
  await withV2(
    { "POST /api/session": () => ({ data: SESSION({ id: "ses_a" }) }), "GET /api/session/active": { data: { ses_a: {}, ses_other: {} } } },
    async () => {
      await createSession({ directory: "/work/proj" });
      _setOcTransport(async () => json({ data: { ses_a: {}, ses_other: {} } }));
      assert.deepEqual(Object.keys(await listSessionStatuses("/work/proj")), ["ses_a", "ses_other"]);
      assert.deepEqual(Object.keys(await listSessionStatuses("/elsewhere")), ["ses_other"]);
    },
  );
  await assert.rejects(listSessionStatuses(""), /directory required/);
  await withV2({ "GET /api/session/active": () => new Response("x", { status: 500 }) }, async () => {
    await assert.rejects(getSessionStatus("ses_a"), /session\/active 500/);
  });
});

test("readShellOutput reads from a cursor; null once the shell is gone", async () => {
  const calls = await withV2(
    {
      "GET /api/shell/sh_1/output": ({ query }) => query["location[directory]"] === "/w" ? { data: { output: query.cursor === "0" ? "tick1\n" : "", cursor: 6, size: 6, truncated: false } } : new Response("nf", { status: 404 }),
      "GET /api/shell/sh_gone/output": () => new Response("nf", { status: 404 }),
    },
    async () => {
      assert.deepEqual(await readShellOutput({ shellID: "sh_1", cursor: 0, directory: "/w" }), { output: "tick1\n", cursor: 6, truncated: false });
      assert.equal((await readShellOutput({ shellID: "sh_1", cursor: 6, directory: "/w" })).output, "");
      assert.equal(await readShellOutput({ shellID: "sh_1", cursor: 0 }), null, "location-scoped: no directory → the shell is not found");
      assert.equal(await readShellOutput({ shellID: "sh_gone" }), null);
    },
  );
  assert.equal(calls[0].query.cursor, "0");
});

test("listRunningShells lists a folder's running commands with the session that started each; a failure or a non-list answer throws", async () => {
  const entry = (over) => ({ status: "running", cwd: "/w", shell: "/usr/bin/bash", file: "/o/x.out", metadata: {}, time: { started: 1 }, ...over });
  const calls = await withV2(
    {
      "GET /api/shell": ({ query }) =>
        query["location[directory]"] === "/w"
          ? { location: { directory: "/w" }, data: [entry({ id: "sh_1", command: "sleep 360", metadata: { sessionID: "ses_a" }, time: { started: 1234 } }), entry({ id: "sh_2", command: "orphan" })] }
          : query["location[directory]"] === "/broken" ? new Response("no", { status: 500 }) : { location: { directory: "/odd" }, data: "not a list" },
    },
    async () => {
      assert.deepEqual(await listRunningShells({ directory: "/w" }), [
        { id: "sh_1", status: "running", command: "sleep 360", sessionID: "ses_a", startedAt: 1234 },
        { id: "sh_2", status: "running", command: "orphan", sessionID: null, startedAt: 1 },
      ]);
      await assert.rejects(listRunningShells({ directory: "/broken" }), /listRunningShells 500/);
      await assert.rejects(listRunningShells({ directory: "/odd" }), Error);
      await assert.rejects(listRunningShells({ directory: "" }), /directory required/);
    },
  );
  assert.equal(calls[0].query["location[directory]"], "/w");
});

// ---------------------------------------------------------------------------
// transcript
// ---------------------------------------------------------------------------

const U = (id, text) => ({ id, type: "user", text, time: { created: 1 } });
const A = (id, content, extra = {}) => ({ id, type: "assistant", agent: "build", model: { id: "m", providerID: "p" }, time: { created: 2, completed: 3 }, content, ...extra });
const IDLE = (id) => ({ id, type: "idle", outcome: "succeeded", time: { created: 4 } });

test("listMessages maps the V2 timeline (newest-first pages) to chronological {info, parts}", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a/message": () => ({ data: [IDLE("msg_4"), A("msg_3", [{ type: "text", text: "hello" }], { finish: "stop", tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 4 } } }), U("msg_1", "hi")], cursor: { next: null } }) },
    async () => {
      const msgs = await listMessages("ses_a");
      assert.deepEqual(msgs.map((m) => m.info.role), ["user", "assistant"]);
      assert.equal(msgs[1].info.modelID, "m");
      assert.equal(msgs[1].info.providerID, "p");
      assert.equal(msgs[1].info.parentID, "msg_1");
      assert.equal(msgs[1].info.time.completed, 3);
      assert.deepEqual(msgs[1].info.tokens, { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 4 } });
      assert.equal(msgs[1].parts.find((p) => p.type === "text").text, "hello");
      assert.equal(msgs[1].parts.at(-1).type, "step-finish");
    },
  );
  assert.equal(calls[0].query.order, "desc");
});

test("listMessages {limit}: stops reading pages once enough conversation records are seen, returns the TAIL", async () => {
  let page = 0;
  const calls = await withV2(
    {
      "GET /api/session/ses_a/message": ({ query }) => {
        page++;
        if (!query.cursor) return { data: [IDLE("i3"), A("a3", [{ type: "text", text: "3" }]), U("u3", "3")], cursor: { next: "C1" } };
        return { data: [A("a2", [{ type: "text", text: "2" }]), U("u2", "2")], cursor: { next: null } };
      },
    },
    async () => {
      const two = await listMessages("ses_a", { limit: 2 });
      assert.deepEqual(two.map((m) => m.info.id), ["u3", "a3"]);
      assert.equal(page, 1, "the first page already held 2 conversation records");
      page = 0;
      const four = await listMessages("ses_a", { limit: 4 });
      assert.deepEqual(four.map((m) => m.info.id), ["u2", "a2", "u3", "a3"]);
      assert.equal(page, 2);
    },
  );
  assert.equal(calls.filter((c) => c.query.cursor).length, 1);
});

const UT = (id, text, created) => ({ id, type: "user", text, time: { created } });
const AT = (id, text, created) => ({ id, type: "assistant", agent: "build", model: { id: "m", providerID: "p" }, time: { created, completed: created }, content: [{ type: "text", text }] });
// A 6-record session, newest first in two pages: u1 a1 u2 a2 | u3 a3 (created 1..6).
const SINCE_PAGES = {
  first: [AT("a3", "3", 6), UT("u3", "3", 5), { id: "i1", type: "idle", outcome: "succeeded", time: { created: 5 } }],
  second: [AT("a2", "2", 4), UT("u2", "2", 3), AT("a1", "1", 2), UT("u1", "1", 1)],
};
const sincePages = ({ query }) => (query.cursor ? { data: SINCE_PAGES.second, cursor: { next: null } } : { data: SINCE_PAGES.first, cursor: { next: "C1" } });

test("listMessagesSince stops at the bookmark: only messages after it, oldest first", async () => {
  let pages = 0;
  await withV2({ "GET /api/session/ses_a/message": (r) => (pages++, sincePages(r)) }, async () => {
    const out = await listMessagesSince("ses_a", { after: { at: 3, id: "u2" } });
    assert.deepEqual(out.messages.map((m) => m.info.id), ["a2", "u3", "a3"]);
    assert.deepEqual([out.hasMore, out.olderNotRead], [false, false]);
    assert.equal(pages, 2);
  });
});

test("request catch-up can opt into canonical user/assistant/idle boundaries without trusting mapped parent IDs", async () => {
  await withV2({ "GET /api/session/ses_a/message": sincePages }, async () => {
    const out = await listMessagesSince("ses_a", { after: { at: 3, id: "u2" }, includeRecords: true });
    assert.deepEqual(out.records, [
      { id: "a2", type: "assistant", createdAt: 4, toolCallIds: [] },
      { id: "i1", type: "idle", createdAt: 5, toolCallIds: [] },
      { id: "u3", type: "user", createdAt: 5, toolCallIds: [] },
      { id: "a3", type: "assistant", createdAt: 6, toolCallIds: [] },
    ]);
    assert.equal(Object.hasOwn(await listMessagesSince("ses_a", { after: { at: 6, id: "a3" } }), "records"), false, "ordinary readers retain their original contract");
  });
});

test("listMessagesSince: the bookmark inside the first page reads one page and never the older ones", async () => {
  let pages = 0;
  await withV2({ "GET /api/session/ses_a/message": (r) => (pages++, sincePages(r)) }, async () => {
    const out = await listMessagesSince("ses_a", { after: { at: 5, id: "u3" } });
    assert.deepEqual(out.messages.map((m) => m.info.id), ["a3"]);
    assert.equal(pages, 1);
  });
});

test("listMessagesSince keeps the OLDEST max messages after the bookmark (the newer ones are left for a later window)", async () => {
  await withV2({ "GET /api/session/ses_a/message": sincePages }, async () => {
    const out = await listMessagesSince("ses_a", { after: { at: 1, id: "u1" }, max: 3 });
    assert.deepEqual(out.messages.map((m) => m.info.id), ["a1", "u2", "a2"]);
    assert.deepEqual([out.hasMore, out.olderNotRead], [true, false]);
    const none = await listMessagesSince("ses_a", { after: null, max: 2 });
    assert.deepEqual(none.messages.map((m) => m.info.id), ["u1", "a1"]);
    assert.equal(none.hasMore, true);
  });
});

test("listMessagesSince: an id tie at the bookmark's time is ordered by id; a bookmark at the newest message returns nothing", async () => {
  await withV2({ "GET /api/session/ses_a/message": sincePages }, async () => {
    assert.deepEqual((await listMessagesSince("ses_a", { after: { at: 6, id: "a3" } })).messages, []);
    assert.deepEqual((await listMessagesSince("ses_a", { after: { at: 5, id: "u2" } })).messages.map((m) => m.info.id), ["u3", "a3"], "same time, later id counts as after");
  });
});

test("listMessagesSince reports olderNotRead only when the record ceiling is hit before the bookmark", async () => {
  let n = 0;
  await withV2(
    {
      "GET /api/session/ses_a/message": () => {
        const base = 1_000_000 - n * 200;
        n++;
        return { data: Array.from({ length: 200 }, (_, i) => AT(`a${base - i}`, "x", base - i)), cursor: { next: `C${n}` } };
      },
    },
    async () => {
      const out = await listMessagesSince("ses_a", { after: { at: 1, id: "u0" }, max: 100 });
      assert.equal(n, 50, "never more than the 10,000-record ceiling (50 pages)");
      assert.deepEqual([out.olderNotRead, out.hasMore, out.messages.length], [true, true, 100]);
    },
  );
});

test("listMessagesSince non-2xx throws", async () => {
  await withV2({ "GET /api/session/ses_a/message": () => new Response("x", { status: 500 }) }, async () => {
    await assert.rejects(listMessagesSince("ses_a", { after: { at: 1, id: "u" } }), /listMessagesSince 500/);
  });
});

test("listMessages non-2xx throws", async () => {
  await withV2({ "GET /api/session/ses_a/message": () => new Response("x", { status: 500 }) }, async () => {
    await assert.rejects(listMessages("ses_a"), /listMessages 500/);
  });
});

test("tool blocks map to V1 tool parts: names, input spellings, output, metadata, subagent child id", async () => {
  const timeline = [
    A("a1", [
      { type: "tool", id: "toolu_1", name: "shell", state: { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: "a\nb\n" }], metadata: { exit: 0 } }, time: { created: 1, ran: 2, completed: 3 } },
      { type: "tool", id: "toolu_2", name: "edit", state: { status: "completed", input: { path: "n.txt" }, content: [{ type: "text", text: "Edited" }], metadata: { files: [{ file: "n.txt", patch: "@@ P", additions: 1, deletions: 0 }] } }, time: { created: 1 } },
      { type: "tool", id: "toolu_3", name: "subagent", state: { status: "completed", input: { agent: "explore", description: "d" }, content: [{ type: "text", text: '<subagent sessionID="ses_c" state="completed">\nanswer\n</subagent>' }], metadata: { sessionID: "ses_c", status: "completed" } }, time: { created: 1 } },
      { type: "tool", id: "toolu_4", name: "shell", state: { status: "error", input: { command: "x" }, error: { type: "aborted", message: "Tool execution interrupted" } }, time: { created: 1 } },
      { type: "tool", id: "toolu_5", name: "read", state: { status: "streaming", input: '{"pa' }, time: { created: 1 } },
    ]),
  ];
  await withV2({ "GET /api/session/ses_a/message": { data: timeline.slice().reverse(), cursor: { next: null } } }, async () => {
    const parts = (await listMessages("ses_a"))[0].parts.filter((p) => p.type === "tool");
    const [sh, ed, sub, err, pending] = parts;
    assert.equal(sh.tool, "bash");
    assert.equal(sh.callID, "toolu_1");
    assert.equal(sh.state.status, "completed");
    assert.equal(sh.state.output, "a\nb\n");
    assert.equal(ed.state.input.filePath, "n.txt", "the V1 spelling the renderer reads");
    assert.equal(ed.state.metadata.diff, "@@ P");
    assert.equal(ed.state.metadata.filediff.additions, 1);
    assert.equal(sub.tool, "task");
    assert.equal(sub.state.metadata.sessionId, "ses_c");
    assert.equal(sub.state.input.subagent_type, "explore");
    assert.equal(sub.state.output, "answer", "the <subagent> wrapper is unwrapped");
    assert.equal(err.state.status, "error");
    assert.equal(err.state.error, "Tool execution interrupted");
    assert.equal(pending.state.status, "pending");
  });
});

test("reasoning blocks map to reasoning parts; ids are stable per message+ordinal", async () => {
  await withV2({ "GET /api/session/ses_a/message": { data: [A("a1", [{ type: "reasoning", text: "think" }, { type: "text", text: "ans" }, { type: "text", text: "more" }])], cursor: { next: null } } }, async () => {
    const parts = (await listMessages("ses_a"))[0].parts;
    assert.deepEqual(parts.map((p) => [p.id, p.type]), [["a1:reasoning:0", "reasoning"], ["a1:text:0", "text"], ["a1:text:1", "text"]]);
  });
});

test("a RUNNING shell tool's live output is hydrated from GET /api/shell/{id}/output (a refetch keeps the tail)", async () => {
  const timeline = [A("a1", [{ type: "tool", id: "toolu_1", name: "shell", state: { status: "running", input: { command: "loop" }, metadata: { shellID: "sh_1" } }, time: { created: 1 } }], { time: { created: 2 } })];
  await withV2(
    { "GET /api/session/ses_a/message": { data: timeline, cursor: { next: null } }, "GET /api/session/ses_a": { data: SESSION() }, "GET /api/shell/sh_1/output": ({ query }) => query["location[directory]"] === "/work/proj" ? { data: { output: "tick1\ntick2\n", cursor: 12, size: 12, truncated: false } } : new Response("nf", { status: 404 }) },
    async () => {
      const part = (await listMessages("ses_a"))[0].parts[0];
      assert.equal(part.state.status, "running");
      assert.equal(part.state.metadata.output, "tick1\ntick2\n");
    },
  );
});

test("a completed compaction becomes a summary message", async () => {
  await withV2({ "GET /api/session/ses_a/message": { data: [{ id: "c1", type: "compaction", status: "completed", reason: "manual", summary: "## Objective", time: { created: 5 } }, U("u1", "x")], cursor: { next: null } } }, async () => {
    const msgs = await listMessages("ses_a");
    assert.equal(msgs[1].info.summary, true);
    assert.equal(msgs[1].parts[0].text, "## Objective");
  });
});

test("listMessages ALWAYS strips a byte-identical tool stdout duplicate (no slim needed)", async () => {
  const timeline = [A("a1", [{ type: "tool", id: "t", name: "shell", state: { status: "completed", input: {}, content: [{ type: "text", text: "OUT" }], metadata: { output: "OUT", exit: 0 } } }])];
  await withV2({ "GET /api/session/ses_a/message": { data: timeline, cursor: { next: null } } }, async () => {
    const st = (await listMessages("ses_a"))[0].parts[0].state;
    assert.equal(st.output, "OUT");
    assert.equal("output" in st.metadata, false);
    assert.equal(st.metadata.exit, 0);
  });
});

test("listMessages {slim:true} drops the part types the iOS client never renders", async () => {
  await withV2({ "GET /api/session/ses_a/message": { data: [A("a1", [{ type: "reasoning", text: "r" }, { type: "text", text: "t" }], { tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })], cursor: { next: null } } }, async () => {
    // step-finish survives slim: it carries the raw finish reason the iOS turn footer classifies.
    assert.deepEqual((await listMessages("ses_a", { slim: true }))[0].parts.map((p) => p.type), ["text", "step-finish"]);
    assert.deepEqual((await listMessages("ses_a"))[0].parts.map((p) => p.type), ["reasoning", "text", "step-finish"]);
  });
});

// ---- WS11 D11: runs on a `view` fetch (window edges, byte-identity without `view`, slim keeps segment ids) ----

const T = (id, file) => ({ type: "tool", id, name: "read", state: { status: "completed", input: { path: `/w/${file}` }, content: [{ type: "text", text: "x" }] } });
/** A session of `n` tool-only assistant steps after one user message; records are served newest-first. */
const stepsTimeline = (n, { firstText = false } = {}) => {
  const asc = [U("u1", "go")];
  for (let i = 1; i <= n; i++) asc.push(A(`a${i}`, [...(firstText && i === 1 ? [{ type: "text", text: "start" }] : []), T(`T${i}`, `f${i}.ts`)]));
  return [...asc].reverse();
};
const runsOf = (msgs) => msgs.flatMap((m) => (m.view?.runs ?? []).map((r) => ({ msg: m.info.id, ...r })));

test("listMessages {view} vs without: stripping `view` gives the same bytes (an old desktop is unaffected)", async () => {
  await withV2({ "GET /api/session/ses_a/message": { data: stepsTimeline(3), cursor: { next: null } } }, async () => {
    const plain = await listMessages("ses_a");
    const viewed = await listMessages("ses_a", { view: true });
    const strip = (ms) => JSON.parse(JSON.stringify(ms, (k, v) => (k === "view" ? undefined : v)));
    assert.deepEqual(strip(viewed), strip(plain));
    assert.equal(plain.some((m) => m.view || m.parts.some((p) => p.view)), false);
    assert.ok(viewed.some((m) => m.view?.runs?.length));
  });
});

test("window edges: a run that began 5 records before a tail window keeps its TRUE id and owner; the widened window agrees", async () => {
  await withV2({ "GET /api/session/ses_a/message": { data: stepsTimeline(8), cursor: { next: null } } }, async () => {
    const tail = await listMessages("ses_a", { limit: 3, view: true }); // a6..a8
    assert.deepEqual(tail.map((m) => m.info.id), ["a6", "a7", "a8"]);
    const full = runsOf(tail).find((r) => !r.ref);
    assert.equal(full.msg, "a6", "drawn at the first in-window message that has a part of it");
    assert.equal(full.ownerMessageId, "a1", "…but the owner is the message the run began in, outside the window");
    const [wide] = runsOf(await listMessages("ses_a", { limit: 9, view: true })).filter((r) => !r.ref);
    assert.equal(wide.id, full.id, "widening the window keeps the id");
    assert.equal(wide.ownerMessageId, "a1");
    // Every other in-window message carries only a reference.
    assert.deepEqual(runsOf(tail).filter((r) => r.ref).map((r) => r.msg), ["a7", "a8"]);
  });
});

test("window edges: a run that began MORE than RUN_LOOKBACK records before the window is anchored at the window", async () => {
  const n = RUN_LOOKBACK + 10;
  const origWarn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    // Serve the history in two pages so the read stops before the oldest records: an OPEN edge.
    let page = 0;
    await withV2(
      {
        "GET /api/session/ses_a/message": ({ query }) => {
          page++;
          const desc = stepsTimeline(n); // newest first: a(n) … a1, u1
          if (!query.cursor) return { data: desc.slice(0, RUN_LOOKBACK + 2), cursor: { next: "C1" } };
          return { data: desc.slice(RUN_LOOKBACK + 2), cursor: { next: null } };
        },
      },
      async () => {
        const out = await listMessages("ses_a", { limit: 2, view: true });
        assert.deepEqual(out.map((m) => m.info.id), [`a${n - 1}`, `a${n}`]);
        const run = runsOf(out).find((r) => !r.ref);
        assert.equal(run.id, `T${n - 1}`, "id = the first IN-WINDOW part (the run's true start is past the lookback)");
        assert.equal(run.ownerMessageId, `a${n - 1}`);
        assert.equal(page, 1, "no more than the lookback was read");
      },
    );
  } finally {
    console.warn = origWarn;
  }
  assert.ok(warned.some((w) => /lookback/.test(w)), "logged");
});

test("a window whose context merely STARTS inside an old run that ended before the window does not log the lookback warning", async () => {
  // u1, a1..a20 tools (run 1), a21 text, a22..a43 tools (run 2): a 2-message tail reads 42 records, starting inside run 1.
  const asc = [U("u1", "go")];
  for (let i = 1; i <= 43; i++) asc.push(A(`a${i}`, i === 21 ? [{ type: "text", text: "done with that" }] : [T(`T${i}`, `f${i}.ts`)]));
  const desc = [...asc].reverse();
  const origWarn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    await withV2(
      { "GET /api/session/ses_a/message": ({ query }) => (!query.cursor ? { data: desc.slice(0, RUN_LOOKBACK + 2), cursor: { next: "C1" } } : { data: desc.slice(RUN_LOOKBACK + 2), cursor: { next: null } }) },
      async () => {
        const out = await listMessages("ses_a", { limit: 2, view: true });
        assert.deepEqual(out.map((m) => m.info.id), ["a42", "a43"]);
        const run = runsOf(out).find((r) => !r.ref);
        assert.equal(run.id, "T22", "the in-window run keeps its true id");
        assert.equal(run.ownerMessageId, "a22");
      },
    );
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(warned.filter((w) => /lookback/.test(w)), [], "not logged: the old run is never drawn in this window");
});

test("the ledger's rebuild read covers the 100-message tail PLUS the lookback: a 120-step turn keeps its first run's true id", async () => {
  assert.equal(REBUILD_WINDOW, 100 + RUN_LOOKBACK);
  await withV2({ "GET /api/session/ses_a/message": { data: stepsTimeline(120), cursor: { next: null } } }, async () => {
    const msgs = await listMessagesForRebuild("ses_a");
    assert.equal(msgs.length, 121, "the whole turn, from its drawing user message");
    assert.equal(msgs[0].info.id, "u1");
    const narrow = await listMessages("ses_a", { limit: 100 });
    assert.equal(narrow[0].info.id, "a21", "a plain 100-tail starts mid-run (what the rebuild used to read)");
  });
});

test("a run that began inside the read context keeps its true id even when older records exist", async () => {
  // a1 starts with TEXT, so the run begins at a1's tool; a window of 2 over 6 steps reads limit+40 records (all of them).
  await withV2({ "GET /api/session/ses_a/message": { data: stepsTimeline(6, { firstText: true }), cursor: { next: null } } }, async () => {
    const out = await listMessages("ses_a", { limit: 2, view: true });
    const run = runsOf(out).find((r) => !r.ref);
    assert.equal(run.ownerMessageId, "a1");
  });
});

test("slim keeps part.view (run ids, segment ids) while dropping reasoning parts", async () => {
  const content = [T("T1", "a.ts"), { type: "reasoning", text: "hmm" }, T("T2", "b.ts")];
  await withV2({ "GET /api/session/ses_a/message": { data: [A("a1", content), U("u1", "go")], cursor: { next: null } } }, async () => {
    const out = await listMessages("ses_a", { view: true, slim: true });
    const a = out.find((m) => m.info.id === "a1");
    assert.equal(a.parts.some((p) => p.type === "reasoning"), false);
    const tools = a.parts.filter((p) => p.type === "tool");
    assert.equal(tools.length, 2);
    assert.ok(tools[0].view.runId);
    assert.equal(tools[0].view.runId, tools[1].view.runId, "one run");
    assert.notEqual(tools[0].view.segmentId, tools[1].view.segmentId, "reasoning split it into two segments");
    assert.equal(a.view.runs[0].segments.length, 2);
  });
});

test("getMessage maps ONE record (the splice / receipt path); null on a miss or error", async () => {
  await withV2({ "GET /api/session/ses_a/message/msg_1": { data: U("msg_1", "hi") }, "GET /api/session/ses_a/message/msg_nope": () => new Response("nf", { status: 404 }) }, async () => {
    const m = await getMessage("ses_a", "msg_1");
    assert.equal(m.info.id, "msg_1");
    assert.equal(m.info.role, "user");
    assert.equal(m.parts[0].text, "hi");
    assert.equal(await getMessage("ses_a", "msg_nope"), null);
  });
  _setOcTransport(async () => { throw new Error("down"); });
  assert.equal(await getMessage("ses_a", "msg_1"), null);
  _setOcTransport(null);
});

test("readMessageStrict tells a 404 from every failure: found / missing / unknown (getMessage answers null for all of them)", async () => {
  await withV2(
    {
      "GET /api/session/ses_a/message/msg_1": { data: U("msg_1", "hi") },
      "GET /api/session/ses_a/message/msg_nope": () => new Response("nf", { status: 404 }),
      "GET /api/session/ses_a/message/msg_500": () => new Response("boom", { status: 500 }),
    },
    async () => {
      assert.deepEqual(await readMessageStrict("ses_a", "msg_1"), { state: "found" });
      assert.deepEqual(await readMessageStrict("ses_a", "msg_nope"), { state: "missing" });
      assert.deepEqual(await readMessageStrict("ses_a", "msg_500"), { state: "unknown" });
      assert.equal(await getMessage("ses_a", "msg_500"), null, "the lenient read can't tell");
    },
  );
  _setOcTransport(async () => { throw new Error("down"); });
  assert.deepEqual(await readMessageStrict("ses_a", "msg_1"), { state: "unknown" });
  _setOcTransport(null);
  assert.deepEqual(await readMessageStrict("", "msg_1"), { state: "unknown" });
});

// ---------------------------------------------------------------------------
// permissions + questions (forms)
// ---------------------------------------------------------------------------

const PERM = (id, sid = "ses_a") => ({ id, sessionID: sid, action: "shell", resources: ["echo hi"], save: ["echo *"], source: { type: "tool", messageID: "msg_1", id: "toolu_1" } });
const FORM = (id, kind = "question") => ({
  id,
  sessionID: "ses_a",
  title: "Questions",
  metadata: { kind, tool: { messageID: "msg_1", id: "toolu_q" } },
  fields: [
    { key: "q0", title: "Colour", description: "Which colour?", type: "string", options: [{ value: "Red", label: "Red", description: "warm" }, { value: "Blue", label: "Blue" }], custom: true },
    { key: "q1", title: "Sizes", description: "Pick sizes", type: "multiselect", options: [{ value: "S", label: "S" }, { value: "L", label: "L" }] },
  ],
});

test("listPermissions: per-session route, mapped to the PermissionCard shape; without a session → the global list", async () => {
  await withV2({ "GET /api/session/ses_a/permission": { data: [PERM("per_1")] }, "GET /api/permission/request": { data: [PERM("per_1"), PERM("per_2", "ses_b")] } }, async () => {
    const [p] = await listPermissions("ses_a");
    assert.equal(p.id, "per_1");
    assert.equal(p.permission, "bash");
    assert.deepEqual(p.patterns, ["echo hi"]);
    assert.deepEqual(p.always, ["echo *"]);
    assert.equal(p.metadata.command, "echo hi");
    assert.deepEqual(p.tool, { messageID: "msg_1", callID: "toolu_1" });
    assert.equal((await listPermissions()).length, 2);
  });
});

test("listPermissions / listQuestions return [] on a non-OK and do not throw", async () => {
  const bad = () => new Response("bad", { status: 400 });
  await withV2({ "GET /api/session/ses_a/permission": bad, "GET /api/session/ses_a/form": bad }, async () => {
    assert.deepEqual(await listPermissions("ses_a"), []);
    assert.deepEqual(await listQuestions("ses_a"), []);
  });
});

test("replyPermission POSTs {decision} on the session route; a trust-mode reply with no session looks it up", async () => {
  const calls = await withV2(
    { "POST /api/session/ses_a/permission/per_1/reply": null, "GET /api/permission/request": { data: [PERM("per_1")] } },
    async () => {
      await replyPermission({ requestId: "per_1", reply: "always", sessionId: "ses_a" });
      await replyPermission({ requestId: "per_1", reply: "once" });
    },
  );
  const posts = only(calls, "POST", "/api/session/ses_a/permission/per_1/reply");
  assert.deepEqual(posts.map((c) => c.body), [{ decision: "always" }, { decision: "once" }]);
});

test("replyPermission throws on a non-OK reply and when the request is unknown", async () => {
  await withV2({ "POST /api/session/ses_a/permission/per_1/reply": () => new Response("no", { status: 404 }) }, async () => {
    await assert.rejects(replyPermission({ requestId: "per_1", reply: "once", sessionId: "ses_a" }), /replyPermission 404/);
  });
  await withV2({ "GET /api/permission/request": { data: [] } }, async () => {
    await assert.rejects(replyPermission({ requestId: "per_x", reply: "once" }), /no pending permission/);
  });
});

test("listQuestions: only `question` forms, mapped to the QuestionRequest shape (form id = request id)", async () => {
  await withV2({ "GET /api/session/ses_a/form": { data: [FORM("frm_1"), FORM("frm_2", "oauth")] } }, async () => {
    const qs = await listQuestions("ses_a");
    assert.equal(qs.length, 1);
    assert.equal(qs[0].id, "frm_1");
    assert.deepEqual(qs[0].tool, { messageID: "msg_1", callID: "toolu_q" });
    assert.equal(qs[0].questions[0].question, "Which colour?");
    assert.equal(qs[0].questions[0].header, "Colour");
    assert.deepEqual(qs[0].questions[0].options, [{ label: "Red", description: "warm" }, { label: "Blue" }]);
    assert.equal(qs[0].questions[1].multiple, true);
  });
});

test("replyQuestion maps answers[][] onto the form's field keys: {answer:{q0:'Red', q1:['S','L']}}", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a/form/frm_1": { data: FORM("frm_1") }, "POST /api/session/ses_a/form/frm_1/reply": null },
    async () => {
      await replyQuestion({ requestId: "frm_1", sessionId: "ses_a", answers: [["Red"], ["S", "L"]] });
    },
  );
  assert.deepEqual(only(calls, "POST", "/api/session/ses_a/form/frm_1/reply")[0].body, { answer: { q0: "Red", q1: ["S", "L"] } });
});

test("replyQuestion: a picked option AND a typed clarification both reach the model; unanswered fields are ''", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a/form/frm_1": { data: FORM("frm_1") }, "POST /api/session/ses_a/form/frm_1/reply": null },
    async () => {
      await replyQuestion({ requestId: "frm_1", sessionId: "ses_a", answers: [["Red", "but darker"]] });
    },
  );
  assert.deepEqual(only(calls, "POST", "/api/session/ses_a/form/frm_1/reply")[0].body.answer, { q0: "Red, but darker", q1: [] });
});

test("replyQuestion without a session finds the form in the global list; rejectQuestion DELETEs it", async () => {
  const calls = await withV2(
    {
      "GET /api/form": { data: [FORM("frm_1")] },
      "POST /api/session/ses_a/form/frm_1/reply": null,
      "DELETE /api/session/ses_a/form/frm_1": null,
    },
    async () => {
      await replyQuestion({ requestId: "frm_1", answers: [["Red"]] });
      await rejectQuestion({ requestId: "frm_1" });
      await rejectQuestion({ requestId: "frm_1", sessionId: "ses_a" });
    },
  );
  assert.equal(only(calls, "DELETE", "/api/session/ses_a/form/frm_1").length, 2);
  await withV2({ "POST /api/session/ses_a/form/frm_1/reply": () => new Response("no", { status: 409 }), "GET /api/session/ses_a/form/frm_1": { data: FORM("frm_1") } }, async () => {
    await assert.rejects(replyQuestion({ requestId: "frm_1", sessionId: "ses_a", answers: [["Red"]] }), /replyQuestion 409/);
  });
});

// A form that was already answered (the first reply landed, its response was lost, the box restarted so the in-memory reply memory is gone): the
// same answer again is a success when the session's timeline shows the question answered that way — send-responsiveness spec §4.2.
const QUESTION_CALL = (id, answers, status = "completed") => ({
  type: "tool",
  id,
  name: "question",
  executed: false,
  state: status === "completed" ? { status, input: { questions: [] }, content: [], metadata: { answers } } : { status, input: { questions: [] } },
});
const SENT_TIMELINE = (...assistants) => ({ "GET /api/session/ses_a/message": { data: [IDLE("msg_9"), ...assistants.reverse(), U("msg_1", "ask")], cursor: { next: null } } });

test("replyQuestion: the form is gone and the timeline shows it answered with the same answer → success, no second reply", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a/form/frm_1": () => new Response("gone", { status: 404 }), ...SENT_TIMELINE(A("msg_2", [QUESTION_CALL("toolu_q", [["Red"], ["S", "L"]])])) },
    async () => {
      await replyQuestion({ requestId: "frm_1", sessionId: "ses_a", answers: [["Red"], ["S", "L"]] });
    },
  );
  assert.equal(only(calls, "POST", "/api/session/ses_a/form/frm_1/reply").length, 0);
});

test("replyQuestion: a typed clarification next to a picked option reads as the same answer the timeline holds (labels joined as the form answer joins them)", async () => {
  await withV2(
    { "GET /api/session/ses_a/form/frm_1": () => new Response("gone", { status: 404 }), ...SENT_TIMELINE(A("msg_2", [QUESTION_CALL("toolu_q", [["Red, but darker"], []])])) },
    async () => {
      await replyQuestion({ requestId: "frm_1", sessionId: "ses_a", answers: [["Red", "but darker"], []] });
    },
  );
});

test("replyQuestion: a reply opencode refuses as already settled (409) is a success when the timeline shows the same answer", async () => {
  await withV2(
    { "GET /api/session/ses_a/form/frm_1": { data: FORM("frm_1") }, "POST /api/session/ses_a/form/frm_1/reply": () => new Response("settled", { status: 409 }), ...SENT_TIMELINE(A("msg_2", [QUESTION_CALL("toolu_q", [["Red"], ["S"]])])) },
    async () => {
      await replyQuestion({ requestId: "frm_1", sessionId: "ses_a", answers: [["Red"], ["S"]] });
    },
  );
});

test("replyQuestion: the form is gone and the timeline does NOT show this answer (different answer, an unanswered or newer question, no question at all) → the error stands", async () => {
  const gone = { "GET /api/session/ses_a/form/frm_1": () => new Response("gone", { status: 404 }) };
  const ask = (answers) => replyQuestion({ requestId: "frm_1", sessionId: "ses_a", answers });
  await withV2({ ...gone, ...SENT_TIMELINE(A("msg_2", [QUESTION_CALL("toolu_q", [["Blue"]])])) }, async () => {
    await assert.rejects(ask([["Red"]]), /getForm 404/, "answered differently");
  });
  await withV2({ ...gone, ...SENT_TIMELINE(A("msg_2", [QUESTION_CALL("toolu_q", [["Red"]])]), A("msg_3", [QUESTION_CALL("toolu_q2", null, "running")])) }, async () => {
    await assert.rejects(ask([["Red"]]), /getForm 404/, "the newest question isn't an answered one: an older identical answer proves nothing");
  });
  await withV2({ ...gone, ...SENT_TIMELINE(A("msg_2", [{ type: "text", text: "hi" }])) }, async () => {
    await assert.rejects(ask([["Red"]]), /getForm 404/, "no question in the timeline");
  });
  await withV2({ "GET /api/form": { data: [] } }, async () => {
    await assert.rejects(replyQuestion({ requestId: "frm_1", answers: [["Red"]] }), /no pending question/, "without a session there is no timeline to read");
  });
});

test("replyQuestion: when the timeline can't be read the original error is thrown, not a guess", async () => {
  await withV2(
    { "GET /api/session/ses_a/form/frm_1": () => new Response("gone", { status: 404 }), "GET /api/session/ses_a/message": () => new Response("x", { status: 500 }) },
    async () => {
      await assert.rejects(replyQuestion({ requestId: "frm_1", sessionId: "ses_a", answers: [["Red"]] }), /getForm 404/);
    },
  );
});

// ---------------------------------------------------------------------------
// models / providers
// ---------------------------------------------------------------------------

const PROVIDER_ROUTES = (extra = {}) => ({
  "GET /api/provider": { data: [{ id: "anthropic", integrationID: "anthropic", name: "Anthropic", activation: "auto" }, { id: "fake", name: "Fake", activation: "enabled" }, { id: "idle", integrationID: "idle", name: "Idle", activation: "auto" }] },
  "GET /api/integration": { data: [{ id: "anthropic", methods: [], connections: [{ type: "env", name: "K" }] }, { id: "idle", methods: [], connections: [] }] },
  "GET /api/model": {
    data: [
      { id: "claude-haiku-4-5", modelID: "claude-haiku-4-5", providerID: "anthropic", package: "@opencode/ai/providers/anthropic", name: "Haiku", family: "claude-haiku", status: "active", enabled: true, limit: { context: 200000, output: 64000 }, capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, cost: [{ input: 1, output: 5, cache: { read: 0.1, write: 1.25 } }, { tier: { type: "context", size: 1 }, input: 9, output: 9, cache: { read: 9, write: 9 } }], variants: [{ id: "high" }] },
      { id: "fm", modelID: "fm", providerID: "fake", name: "fm" },
    ],
  },
  "GET /api/model/default": { data: { id: "claude-haiku-4-5", modelID: "claude-haiku-4-5", providerID: "anthropic" } },
  "GET /api/config": { data: [] },
  ...extra,
});

test("getProviders: connected = credential/env-backed or always-enabled; all carries models in the normalizer's shape; default from /model/default", async () => {
  await withV2(PROVIDER_ROUTES(), async () => {
    const p = await getProviders();
    assert.deepEqual(p.connected, ["anthropic", "fake"]);
    assert.deepEqual(p.all.map((x) => x.id), ["anthropic", "fake", "idle"]);
    const m = p.all[0].models["claude-haiku-4-5"];
    assert.equal(m.capabilities.toolcall, true);
    assert.equal(m.capabilities.attachment, true);
    assert.equal(m.capabilities.reasoning, true, "variants imply reasoning");
    assert.deepEqual(m.cost, { input: 1, output: 5, cache: { read: 0.1, write: 1.25 } }, "the base tier");
    assert.equal(m.package, "@opencode/ai/providers/anthropic", "the serving package survives (the Anthropic-SDK signal the 1h cache price needs)");
    assert.equal(p.all[1].models.fm.package, undefined);
    assert.deepEqual(p.default, { anthropic: "claude-haiku-4-5" });
  });
});

// The catalogue is cached with a TTL + last-good fallback (see getProviders). `clock` is the
// injected `now`; `fail` flips the routes between a healthy opencode and a failing one.
function cacheHarness(extra = {}) {
  const clock = { t: 1_000_000 };
  const state = { failing: null };
  const healthy = PROVIDER_ROUTES();
  const routes = {};
  for (const key of Object.keys(healthy)) {
    routes[key] = () => (state.failing === key || state.failing === "all" ? new Response("x", { status: 500 }) : healthy[key]);
  }
  return { clock, state, routes: { ...routes, ...extra } };
}
const warnSilently = (fn) => {
  const orig = console.warn;
  const warnings = [];
  console.warn = (...a) => warnings.push(a.join(" "));
  return fn(warnings).finally(() => { console.warn = orig; });
};

test("getProviders cold failure: {connected:[], unavailable:true}, never throws; listModels → [], strict listModels rejects", async () => {
  await withV2({ "GET /api/provider": () => new Response("x", { status: 500 }), "GET /api/integration": { data: [] }, "GET /api/model": { data: [] }, "GET /api/model/default": () => new Response("x", { status: 404 }) }, async () => {
    assert.deepEqual(await getProviders(), { connected: [], unavailable: true });
    assert.deepEqual(await listModels(), []);
    await assert.rejects(listModels({}, { strict: true }), /model list unavailable/);
  });
  _setOcTransport(async () => { throw new Error("down"); });
  assert.deepEqual(await getProviders(), { connected: [], unavailable: true });
  _setOcTransport(null);
});

test("getProviders cache: within the TTL no request is made; past it opencode is read again", async () => {
  const h = cacheHarness();
  await withV2(h.routes, async (calls) => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    const first = await getProviders();
    assert.deepEqual(first.connected, ["anthropic", "fake"]);
    h.clock.t += PROVIDERS_CACHE_TTL_MS - 1;
    assert.equal(await getProviders(), first, "served from the snapshot");
    assert.equal(only(calls, "GET", "/api/provider").length, 1);
    h.clock.t += 2;
    await getProviders();
    assert.equal(only(calls, "GET", "/api/provider").length, 2, "expired → one more read");
  });
});

test("getProviders: a failed refresh serves the last-good snapshot, warns once, and does NOT reset the TTL", async () => {
  const h = cacheHarness();
  await warnSilently((warnings) => withV2(h.routes, async (calls) => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    const good = await getProviders();
    h.clock.t += PROVIDERS_CACHE_TTL_MS + 1;
    h.state.failing = "all";
    assert.equal(await getProviders(), good, "last-good served");
    assert.equal(warnings.filter((w) => w.includes("[providers] refresh failed, serving last-good snapshot")).length, 1);
    // Still stale: the very next call retries rather than trusting the failure for another TTL.
    await getProviders();
    assert.equal(only(calls, "GET", "/api/provider").length, 3);
    h.state.failing = null;
    const recovered = await getProviders();
    assert.notEqual(recovered, good);
    assert.equal(await getProviders(), recovered, "a good refresh is cached again");
    assert.equal(only(calls, "GET", "/api/provider").length, 4);
  }));
});

test("getProviders: a partial failure (/api/model or /api/integration 500) counts as a failure, not an empty catalogue", async () => {
  for (const key of ["GET /api/model", "GET /api/integration", "GET /api/provider"]) {
    const h = cacheHarness();
    await warnSilently(() => withV2(h.routes, async () => {
      _resetProvidersCacheForTests({ now: () => h.clock.t });
      const good = await getProviders();
      h.clock.t += PROVIDERS_CACHE_TTL_MS + 1;
      h.state.failing = key;
      const got = await getProviders();
      assert.equal(got, good, `${key} failing keeps the last-good catalogue`);
      assert.equal((await listModels({}, { strict: true })).length, 2);
    }));
  }
  // Cold + partial failure → unavailable, not a provider list with empty model maps.
  const h = cacheHarness();
  h.state.failing = "GET /api/model";
  await withV2(h.routes, async () => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    assert.equal((await getProviders()).unavailable, true);
  });
});

// The 2026-10-28 incident: opencode restarted while manta was up, and a catalogue read in that
// window answered provider+model but every integration still had `connections: []` (opencode
// serves the catalogue before its auth plugins load). The scenario provider set has no
// `activation: "enabled"` member — every provider depends on an integration connection.
function restartHarness() {
  const base = PROVIDER_ROUTES();
  const providers = { data: base["GET /api/provider"].data.filter((p) => p.activation !== "enabled") };
  const state = { connectionsEmpty: false };
  const routes = {
    ...base,
    "GET /api/provider": () => providers,
    "GET /api/integration": () => state.connectionsEmpty
      ? { data: base["GET /api/integration"].data.map((i) => ({ ...i, connections: [] })) }
      : base["GET /api/integration"],
  };
  return { clock: { t: 1_000_000 }, state, routes };
}
const RESTART_WARN = "[providers] read after an opencode restart is missing connected providers, serving last-good snapshot";

test("getProviders: right after an opencode restart, a read that lost connected providers serves last-good; the next read heals", async () => {
  const h = restartHarness();
  await warnSilently((warnings) => withV2(h.routes, async () => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    const good = await getProviders();
    assert.deepEqual(good.connected, ["anthropic"]);
    h.state.connectionsEmpty = true;
    invalidateProvidersCache({ restarted: true });
    assert.equal(await getProviders(), good, "the mid-restart read is refused; last-good served");
    assert.equal(await getProviders(), good, "still refused, still not cached");
    assert.equal(warnings.filter((w) => w.includes(RESTART_WARN)).length, 1, "logged once per restart window");
    h.state.connectionsEmpty = false;
    h.clock.t += 5_000;
    const healed = await getProviders(); // the refused read was not cached → re-reads
    assert.deepEqual(healed.connected, ["anthropic"]);
    assert.notEqual(healed, good, "healed from a fresh read");
  }));
});

test("restartOpencode opens the grace window itself: a partial read before the event-stream reconnect serves last-good", async () => {
  const h = restartHarness();
  await warnSilently((warnings) => withV2(h.routes, async () => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    const good = await getProviders();
    h.state.connectionsEmpty = true;
    assert.equal((await restartOpencode(async () => ({ stdout: "", stderr: "" }))).ok, true);
    assert.equal(await getProviders(), good);
    assert.equal(warnings.filter((w) => w.includes(RESTART_WARN)).length, 1);
  }));
});

test("the model list is settled one grace after the server starts, and again after an opencode restart", async () => {
  let t = 1_000_000;
  _resetProvidersCacheForTests({ now: () => t, startedAt: t });
  const sleep = async (ms) => void (t += ms);
  assert.equal(modelListSettlesInMs(), PROVIDERS_RESTART_GRACE_MS);
  await whenModelListSettled({ sleep });
  assert.equal(t, 1_000_000 + PROVIDERS_RESTART_GRACE_MS);
  assert.equal(modelListSettlesInMs(), 0);
  invalidateProvidersCache({ restarted: true });
  assert.equal(modelListSettlesInMs(), PROVIDERS_RESTART_GRACE_MS);
  _resetProvidersCacheForTests();
});

// What OpenCode 2.6.7 reports for its built-in provider, measured: on the key "public" with no connection when nobody signed in.
test("getUserSetUpProviderIds: leaves out only OpenCode's built-in provider while nobody has a sign-in or key for it", async () => {
  const builtIn = { id: "opencode", integrationID: "opencode", activation: "enabled", settings: { apiKey: "public" } };
  const custom = { id: "local", activation: "enabled", settings: {} };
  const read = async (provider, connections = []) => {
    const h = restartHarness();
    h.routes["GET /api/provider"] = () => ({ data: [provider, custom] });
    h.routes["GET /api/integration"] = () => ({ data: [{ id: "opencode", connections }] });
    let ids;
    await withV2(h.routes, async () => {
      _resetProvidersCacheForTests();
      ids = await getUserSetUpProviderIds();
    });
    return ids;
  };
  assert.deepEqual(await read(builtIn), ["local"]);
  assert.deepEqual(await read({ ...builtIn, activation: "auto", settings: {} }, [{ type: "env", name: "OPENCODE_API_KEY" }]), ["opencode", "local"]);
  assert.deepEqual(await read(builtIn, [{ type: "credential", id: "cred_1", label: "OpenCode" }]), ["opencode", "local"]);
  assert.deepEqual(await read({ ...builtIn, settings: { apiKey: "sk-mine" } }), ["opencode", "local"]);
});

test("getUserSetUpProviderIds: providers that can't be read reject", async () => {
  const h = restartHarness();
  h.routes["GET /api/provider"] = () => undefined;
  await warnSilently(() => withV2(h.routes, async () => {
    _resetProvidersCacheForTests();
    await assert.rejects(getUserSetUpProviderIds(), /providers/);
  }));
});

test("getProviders: the restart grace is bounded — a provider genuinely gone across a restart drops out once it ends", async () => {
  const h = restartHarness();
  await warnSilently(() => withV2(h.routes, async () => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    const good = await getProviders();
    h.state.connectionsEmpty = true;
    invalidateProvidersCache({ restarted: true });
    assert.equal(await getProviders(), good);
    h.clock.t += PROVIDERS_RESTART_GRACE_MS;
    const after = await getProviders();
    assert.deepEqual(after.connected, []);
    assert.deepEqual(await listModels({}, { strict: true }), []);
  }));
});

test("getProviders: removing the last provider shows an empty list on the next read, even right after a restart", async () => {
  const h = restartHarness();
  await warnSilently((warnings) => withV2(h.routes, async () => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    await getProviders();
    invalidateProvidersCache({ restarted: true }); // e.g. a reconnect a moment earlier
    h.state.connectionsEmpty = true;
    invalidateProvidersCache({ removed: true }); // what removeProviderAuth does
    const after = await getProviders();
    assert.deepEqual(after.connected, []);
    assert.equal(after.unavailable, undefined);
    assert.deepEqual(await listModels({}, { strict: true }), [], "no stale models from the removed provider");
    assert.deepEqual(warnings.filter((w) => w.includes("[providers]")), ["[providers] opencode reports no connected provider (2 in catalogue)"], "logged once, never as a refused restart read");
    h.clock.t += PROVIDERS_EMPTY_TTL_MS + 1;
    await getProviders();
    assert.equal(warnings.length, 1, "not re-logged while it stays empty");
  }));
});

test("getProviders: without a restart, a read with no connected provider is the answer (not last-good)", async () => {
  const h = restartHarness();
  await withV2(h.routes, async () => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    await getProviders();
    h.state.connectionsEmpty = true;
    invalidateProvidersCache();
    assert.deepEqual((await getProviders()).connected, []);
  });
});

test("getProviders: a fresh box with nothing connected gets an empty list (not unavailable), cached only briefly", async () => {
  const h = restartHarness();
  h.state.connectionsEmpty = true;
  await withV2(h.routes, async (calls) => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    const empty = await getProviders();
    assert.deepEqual(empty.connected, []);
    assert.equal(empty.unavailable, undefined);
    assert.ok(Array.isArray(empty.all) && empty.all.length > 0, "the catalogue is still served");
    assert.deepEqual(await listModels({}, { strict: true }), [], "strict listModels resolves, so the UI shows 'connect a provider', not an error");
    h.clock.t += PROVIDERS_EMPTY_TTL_MS - 1;
    assert.equal(await getProviders(), empty, "served from the snapshot inside the short TTL");
    assert.equal(only(calls, "GET", "/api/provider").length, 1);
    // manta started mid-restart: the empty read heals within the short TTL, not the full one.
    h.state.connectionsEmpty = false;
    h.clock.t += 2;
    assert.deepEqual((await getProviders()).connected, ["anthropic"]);
    assert.equal(only(calls, "GET", "/api/provider").length, 2);
  });
});

test("getProviders: /api/model/default failing alone is not a failure and keeps the previous default", async () => {
  const h = cacheHarness();
  await withV2(h.routes, async () => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    assert.deepEqual((await getProviders()).default, { anthropic: "claude-haiku-4-5" });
    invalidateProvidersCache();
    h.state.failing = "GET /api/model/default";
    const next = await getProviders();
    assert.equal(next.unavailable, undefined);
    assert.deepEqual(next.connected, ["anthropic", "fake"]);
    assert.deepEqual(next.default, { anthropic: "claude-haiku-4-5" });
  });
});

test("invalidateProvidersCache: next call re-reads, but a failed re-read still falls back to the last-good snapshot", async () => {
  const h = cacheHarness();
  await warnSilently(() => withV2(h.routes, async (calls) => {
    _resetProvidersCacheForTests({ now: () => h.clock.t });
    const good = await getProviders();
    invalidateProvidersCache();
    h.state.failing = "all";
    assert.equal(await getProviders(), good, "the reload window: failure falls back, never []");
    assert.equal(only(calls, "GET", "/api/provider").length, 2);
    h.state.failing = null;
    const fresh = await getProviders();
    assert.notEqual(fresh, good);
    assert.equal(await getProviders(), fresh);
    assert.equal(only(calls, "GET", "/api/provider").length, 3);
  }));
});

test("getProviders single-flight: concurrent callers share ONE read; an invalidation mid-read starts a new one", async () => {
  // Settings → Models fires ~6 of these at once; opencode answers them serially, which used to
  // queue past the renderer's 15 s timeout.
  let release;
  const gate = new Promise((r) => { release = r; });
  const routes = PROVIDER_ROUTES({ "GET /api/provider": async () => { await gate; return PROVIDER_ROUTES()["GET /api/provider"]; } });
  const calls = await withV2(routes, async (calls) => {
    const pending = Array.from({ length: 6 }, () => getProviders());
    release();
    const results = await Promise.all(pending);
    assert.equal(only(calls, "GET", "/api/provider").length, 1, "six concurrent callers share one read");
    for (const r of results) assert.deepEqual(r.connected, ["anthropic", "fake"]);
  });
  assert.equal(only(calls, "GET", "/api/model").length, 1);

  // A read that began before an invalidation may predate the change: don't share it, and don't trust its result.
  let release2;
  const gate2 = new Promise((r) => { release2 = r; });
  let n = 0;
  await withV2(PROVIDER_ROUTES({ "GET /api/provider": async () => { n += 1; if (n === 1) await gate2; return PROVIDER_ROUTES()["GET /api/provider"]; } }), async (calls) => {
    const before = getProviders();
    invalidateProvidersCache();
    const after = getProviders();
    release2();
    await Promise.all([before, after]);
    assert.equal(only(calls, "GET", "/api/provider").length, 2);
    await getProviders();
    assert.equal(only(calls, "GET", "/api/provider").length, 2, "the post-invalidation read is cached");
  });
});

test("getDefaultModel: the default of the first connected provider that has one; null otherwise (never re-throws)", async () => {
  await withV2(PROVIDER_ROUTES(), async () => {
    assert.deepEqual(await getDefaultModel(), { providerID: "anthropic", modelID: "claude-haiku-4-5" });
  });
  await withV2(PROVIDER_ROUTES({ "GET /api/model/default": () => new Response("x", { status: 404 }) }), async () => {
    assert.equal(await getDefaultModel(), null);
  });
  _setOcTransport(async () => { throw new Error("down"); });
  assert.equal(await getDefaultModel(), null);
  _setOcTransport(null);
});

// Right after it starts, opencode's /api/model/default names the newest catalogue model until it has applied its config, while
// /api/config answers with the configured one from the first request (seen on 2.6.7).
const CONFIG = (...models) => ({ data: [...models.map((model) => ({ type: "document", info: { model } })), { type: "directory", path: "/x" }] });
const NEWEST = { data: { id: "claude-sonnet-5", modelID: "claude-sonnet-5", providerID: "anthropic" } };

test("getDefaultModel: the configured model, not the newest one opencode names before it has applied its config", async () => {
  const routes = PROVIDER_ROUTES({ "GET /api/model/default": NEWEST, "GET /api/config": CONFIG({ providerID: "fake", model: "fm" }, { providerID: "anthropic", model: "claude-haiku-4-5" }) });
  await withV2(routes, async () => {
    assert.deepEqual(await getDefaultModel(), { providerID: "anthropic", modelID: "claude-haiku-4-5" }, "a later document wins");
  });
});

test("getDefaultModel: a configured model this box can't run is not reported; opencode's default is", async () => {
  // "idle" has the model but no credential; "gone" is in no list
  const listed = PROVIDER_ROUTES()["GET /api/model"].data;
  const models = { data: [...listed, { id: "im", modelID: "im", providerID: "idle", name: "im" }] };
  for (const model of [{ providerID: "idle", model: "im" }, { providerID: "anthropic", model: "gone" }]) {
    await withV2(PROVIDER_ROUTES({ "GET /api/model": models, "GET /api/model/default": NEWEST, "GET /api/config": CONFIG(model) }), async () => {
      assert.deepEqual(await getDefaultModel(), { providerID: "anthropic", modelID: "claude-sonnet-5" });
    });
  }
});

test("getDefaultModel: a config read that fails is logged and opencode's default is used", async () => {
  await warnSilently((warnings) => withV2(PROVIDER_ROUTES({ "GET /api/config": () => new Response("x", { status: 500 }) }), async () => {
    assert.deepEqual(await getDefaultModel(), { providerID: "anthropic", modelID: "claude-haiku-4-5" });
    assert.ok(warnings.some((w) => w.includes("configured model")), warnings.join("\n"));
  }));
});

test("listModels: normalized models for CONNECTED providers only; overrides applied by providerID/modelID", async () => {
  await withV2(PROVIDER_ROUTES(), async () => {
    const out = await listModels({ "anthropic/claude-haiku-4-5": { name: "Mine", context: 500000 } });
    assert.deepEqual(out.map((m) => `${m.providerID}/${m.id}`), ["anthropic/claude-haiku-4-5", "fake/fm"]);
    assert.equal(out[0].name, "Mine");
    assert.equal(out[0].limit.context, 500000);
    assert.deepEqual(out[0].variants, [{ id: "high" }]);
    assert.equal(out[0].cost.cacheWrite, 1.25);
  });
});

test("listModels returns [] when nothing is connected and on a transport throw", async () => {
  await withV2({ "GET /api/provider": { data: [] }, "GET /api/integration": { data: [] }, "GET /api/model": { data: [] }, "GET /api/model/default": { data: null } }, async () => {
    assert.deepEqual(await listModels(), []);
  });
  _setOcTransport(async () => { throw new Error("down"); });
  assert.deepEqual(await listModels(), []);
  _setOcTransport(null);
});

// ---------------------------------------------------------------------------
// one-shot text (auto-rename / constraint extraction)
// ---------------------------------------------------------------------------

test("generateSessionTitle uses POST /api/experimental/generate/text on the GIVEN model — no session is created", async () => {
  // OpenCode 2.6.7 moved the route to /generate/text (protocol/groups/generate.ts); the client calls the new one.
  const calls = await withV2(
    { ...PROVIDER_ROUTES(), "POST /api/experimental/generate/text": { data: { text: "Fix login bug" } } },
    async () => {
      assert.equal(await generateSessionTitle({ directory: "/w", instruction: "title this", model: { providerID: "google", modelID: "gemini-flash" } }), "Fix login bug");
    },
  );
  const gen = only(calls, "POST", "/api/experimental/generate/text")[0];
  assert.equal(gen.body.prompt, "title this");
  assert.deepEqual(gen.body.model, { providerID: "google", id: "gemini-flash" });
  assert.equal(calls.some((c) => c.path === "/api/session"), false);
  assert.equal("format" in gen.body, false, "never a structured-output field");
});

// Root cause of "project summaries never get written": POST /api/experimental/generate/text calls the model client directly, so the
// manta-claude-max plugin's http.request hook (seat routing + Claude Code identity) never sees it and OpenCode signs with its OWN
// stored Anthropic credential — which on a seat box is revoked ("OAuth access token has been revoked"). A session-scoped generate
// goes through the same hooks as a chat turn, so an Anthropic one-shot runs on a hidden, tool-less, empty session.
test("generateTextStrict on an Anthropic model runs through a hidden tool-less session (so the Claude plugin signs it), never the session-less endpoint", async () => {
  const calls = await withV2(
    {
      "POST /api/session": () => ({ data: SESSION({ id: "ses_one" }) }),
      "POST /api/session/ses_one/generate": () => ({ data: { text: "pong" } }),
      "DELETE /api/session/ses_one": null,
    },
    async () => {
      assert.equal(await generateTextStrict({ instruction: "say pong", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" } }), "pong");
    },
  );
  assert.equal(only(calls, "POST", "/api/experimental/generate/text").length, 0, "the session-less endpoint bypasses the plugin's hooks");
  const create = only(calls, "POST", "/api/session")[0].body;
  assert.deepEqual(create.model, { providerID: "anthropic", id: "claude-haiku-4-5" });
  assert.equal(create.metadata?.manta?.internal, true, "marked internal so no job / window adopts it");
  assert.deepEqual(create.permissions, [{ action: "*", resource: "*", effect: "deny" }], "tool-less");
  assert.equal(only(calls, "POST", "/api/session/ses_one/generate")[0].body.prompt, "say pong");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["POST /api/session", "POST /api/session/ses_one/generate", "DELETE /api/session/ses_one"], "the hidden session is deleted");
});

test("generateTextStrict passes a chosen variant to the hidden session, and none otherwise", async () => {
  const calls = await withV2(
    {
      "POST /api/session": () => ({ data: SESSION({ id: "ses_v" }) }),
      "POST /api/session/ses_v/generate": () => ({ data: { text: "pong" } }),
      "DELETE /api/session/ses_v": null,
    },
    async () => {
      await generateTextStrict({ instruction: "x", model: { providerID: "anthropic", modelID: "claude-haiku-5-5", variant: "low" } });
      await generateTextStrict({ instruction: "x", model: { providerID: "anthropic", modelID: "claude-haiku-5-5" } });
    },
  );
  assert.deepEqual(only(calls, "POST", "/api/session").map((c) => c.body.model), [
    { providerID: "anthropic", id: "claude-haiku-5-5", variant: "low" },
    { providerID: "anthropic", id: "claude-haiku-5-5" },
  ]);
});

test("generateTextStrict on an OpenAI model goes through the hidden session too — the Claude plugin hooks openai as well, so no session-less call", async () => {
  const calls = await withV2(
    {
      "POST /api/session": () => ({ data: SESSION({ id: "ses_oa" }) }),
      "POST /api/session/ses_oa/generate": () => ({ data: { text: "pong" } }),
      "DELETE /api/session/ses_oa": null,
    },
    async () => {
      assert.equal(await generateTextStrict({ instruction: "say pong", model: { providerID: "openai", modelID: "gpt-5-mini" } }), "pong");
    },
  );
  assert.equal(only(calls, "POST", "/api/experimental/generate/text").length, 0);
  assert.deepEqual(only(calls, "POST", "/api/session")[0].body.model, { providerID: "openai", id: "gpt-5-mini" });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["POST /api/session", "POST /api/session/ses_oa/generate", "DELETE /api/session/ses_oa"]);
});

test("generateTextStrict via a session: a refusal throws with its status and the hidden session is still deleted; generateText turns it into ''", async () => {
  const refuse = () => json({ _tag: "ServiceUnavailableError", message: "OAuth access token has been revoked.", service: "anthropic" }, 503);
  const routes = { "POST /api/session": () => ({ data: SESSION({ id: "ses_two" }) }), "POST /api/session/ses_two/generate": refuse, "DELETE /api/session/ses_two": null };
  const model = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const calls = await withV2(routes, async () => {
    await assert.rejects(
      () => generateTextStrict({ instruction: "x", model }),
      (e) => e.status === 503 && /OAuth access token has been revoked/.test(e.message),
    );
    assert.equal(await generateText({ instruction: "x", model }), "");
  });
  assert.equal(only(calls, "DELETE", "/api/session/ses_two").length, 2, "cleaned up after each failure");
});

test("generateTextStrict via a session: a session that cannot be created is a refusal, and nothing is generated", async () => {
  const calls = await withV2({ "POST /api/session": () => new Response("no", { status: 400 }) }, async () => {
    await assert.rejects(() => generateTextStrict({ instruction: "x", model: { providerID: "anthropic", modelID: "m" } }), (e) => e.status === 400);
  });
  assert.equal(calls.length, 1);
});

test("generateText without a model makes NO request and returns '' — opencode never chooses", async () => {
  const calls = await withV2({ ...PROVIDER_ROUTES(), "POST /api/experimental/generate/text": { data: { text: "x" } } }, async () => {
    assert.equal(await generateText({ instruction: "x" }), "");
    assert.equal(await generateText({ instruction: "x", model: null }), "");
    assert.equal(await generateSessionTitle({ directory: "/w", instruction: "x" }), "");
  });
  assert.equal(only(calls, "POST", "/api/experimental/generate/text").length, 0);
});

test("generateText returns '' on any failure; an explicit model is used as given; runThrowawayAgent delegates its model", async () => {
  await withV2({ "POST /api/experimental/generate/text": () => new Response("x", { status: 503 }) }, async () => {
    assert.equal(await generateText({ instruction: "x", model: { providerID: "p", id: "m" } }), "");
  });
  const calls = await withV2({ "POST /api/experimental/generate/text": { data: { text: "ok" } } }, async () => {
    assert.equal(await generateText({ instruction: "x", model: { providerID: "p", modelID: "m" } }), "ok");
    assert.equal(await runThrowawayAgent({ directory: "/w", instruction: "y", agent: "title", model: { providerID: "p", modelID: "m" } }), "ok");
  });
  assert.deepEqual(calls[0].body.model, { providerID: "p", id: "m" });
  assert.deepEqual(calls[1].body.model, { providerID: "p", id: "m" });
});

test("generateTextStrict throws with the HTTP status instead of returning '', and refuses a call with no model", async () => {
  await withV2({ "POST /api/experimental/generate/text": () => new Response("slow down", { status: 429 }) }, async () => {
    await assert.rejects(() => generateTextStrict({ instruction: "x", model: { providerID: "p", modelID: "m" } }), (e) => e.status === 429);
  });
  await assert.rejects(() => generateTextStrict({ instruction: "x" }), (e) => e.status === 400);
  await withV2({ "POST /api/experimental/generate/text": { data: { text: "fine" } } }, async () => {
    assert.equal(await generateTextStrict({ instruction: "x", model: { providerID: "p", modelID: "m" } }), "fine");
  });
});

test("lastUsedModel: the newest assistant message that names a model, else null", async () => {
  const A2 = (id, model) => ({ ...A(id, [{ type: "text", text: "x" }]), model });
  await withV2(
    { "GET /api/session/ses_a/message": () => ({ data: [IDLE("msg_9"), A2("msg_8", { id: "new", providerID: "p" }), U("msg_6", "hi2"), A2("msg_3", { id: "old", providerID: "p" }), U("msg_1", "hi")], cursor: { next: null } }) },
    async () => {
      assert.deepEqual(await lastUsedModel("ses_a"), { providerID: "p", modelID: "new" });
    },
  );
  await withV2({ "GET /api/session/ses_u/message": () => ({ data: [U("msg_1", "hi")], cursor: { next: null } }) }, async () => {
    assert.equal(await lastUsedModel("ses_u"), null);
  });
  _setOcTransport(async () => { throw new Error("down"); });
  assert.equal(await lastUsedModel("ses_a"), null);
  _setOcTransport(null);
});

test("lastUsedModel: a long chat is read one page deep, and further only when the newest messages name no model (#301)", async () => {
  const answer = (i, id) => ({ ...A(`msg_${i}`, [{ type: "text", text: "x" }]), model: { id, providerID: "p" } });
  let pages = 0;
  const paged = (newestFirst) => ({ query }) => {
    pages++;
    const from = Number(query.cursor ?? 0);
    const to = from + Number(query.limit);
    return json({ data: newestFirst.slice(from, to), cursor: { next: to < newestFirst.length ? String(to) : null } });
  };
  const long = Array.from({ length: 1_000 }, (_, i) => answer(1_000 - i, i === 0 ? "new" : "old"));
  await withV2({ "GET /api/session/ses_a/message": paged(long) }, async () => {
    assert.deepEqual(await lastUsedModel("ses_a"), { providerID: "p", modelID: "new" });
    assert.equal(pages, 1);
  });
  // 300 unanswered user messages sit above the only answer.
  const buried = [...Array.from({ length: 300 }, (_, i) => U(`msg_${400 - i}`, "still there?")), answer(1, "old")];
  await withV2({ "GET /api/session/ses_b/message": paged(buried) }, async () => {
    assert.deepEqual(await lastUsedModel("ses_b"), { providerID: "p", modelID: "old" });
  });
});

// ---------------------------------------------------------------------------
// the throwaway SESSION primitive (still a real session: background runs, health probes)
// ---------------------------------------------------------------------------

test("headless primitive records provenance before prompt and returns safe structured errors", async () => {
  const { runSynchronousSession } = await import("./opencode.mjs");
  const { isInternalSession } = await import("./internalSessions.mjs");
  let deleted = false;
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    if (opts?.method === "DELETE") { deleted = true; return new Response(null, { status: 204 }); }
    if (u.endsWith("/prompt")) {
      assert.equal(await isInternalSession("internal-error"), true);
      return new Response("SECRET provider response", { status: 503 });
    }
    if (opts?.method === "POST" && u.endsWith("/api/session")) return json({ data: { id: "internal-error" } });
    return json({ data: { id: "internal-error" } });
  }, async () => {
    const result = await runSynchronousSession({ directory: "/work", instruction: "summarize" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "prompt-http");
    assert.ok(!JSON.stringify(result).includes("SECRET"));
  });
  assert.equal(deleted, true);
  assert.equal(await isInternalSession("internal-error"), true);
});

test("headless primitive: denyTools creates the session with every tool denied; without it the create body carries no ruleset", async () => {
  const { runSynchronousSession } = await import("./opencode.mjs");
  const created = [];
  for (const denyTools of [true, false]) {
    await withMockFetch(async (url, opts) => {
      const u = String(url);
      if (opts?.method === "DELETE") return new Response(null, { status: 204 });
      if (u.endsWith("/prompt")) return new Response("no", { status: 503 });
      if (opts?.method === "POST" && u.endsWith("/api/session")) created.push(JSON.parse(String(opts.body)));
      return json({ data: { id: `deny-${denyTools}` } });
    }, async () => {
      await runSynchronousSession({ directory: "/work", instruction: "x", agent: "general", denyTools, pollIntervalMs: 0, maxAttempts: 1 });
    });
  }
  assert.equal(created.length, 2);
  assert.deepEqual(created[0].permissions, [{ action: "*", resource: "*", effect: "deny" }]);
  assert.equal("permissions" in created[1], false);
});

for (const final of ["complete", "error"]) {
  test(`headless primitive waits through partial text before terminal ${final}`, async () => {
    const { runSynchronousSession } = await import("./opencode.mjs");
    let polls = 0;
    let deleted = 0;
    await withMockFetch(async (url, opts) => {
      const u = String(url);
      if (opts?.method === "DELETE") {
        assert.equal(polls, 2, "must not delete during partial output");
        deleted++;
        return new Response(null, { status: 204 });
      }
      if (u.endsWith("/prompt")) return new Response(null, { status: 204 });
      if (u.includes("/message")) {
        polls++;
        const done = polls === 2;
        const row = { id: "m1", type: "assistant", time: done ? { created: 1, completed: 2 } : { created: 1 }, content: [{ type: "text", text: polls === 1 ? "part" : "complete" }] };
        if (done) {
          row.finish = final === "error" ? "error" : "stop";
          if (final === "error") row.error = { type: "provider.internal", message: "SECRET" };
        }
        return json({ data: [row], cursor: { next: null } });
      }
      return json({ data: { id: `partial-${final}` } });
    }, async () => {
      const result = await runSynchronousSession({ directory: "/work", instruction: "test", pollIntervalMs: 0, maxAttempts: 3 });
      assert.equal(result.ok, final === "complete");
      assert.equal(result.text, final === "complete" ? "complete" : "");
      if (final === "error") assert.equal(result.code, "model-error");
      assert.ok(!JSON.stringify(result).includes("SECRET"));
    });
    assert.equal(deleted, 1);
  });
}

for (const cleanupFails of [false, true]) {
  test(`provenance write failure never prompts and reports cleanup failure=${cleanupFails}`, async () => {
    const { runSynchronousSession } = await import("./opencode.mjs");
    let deleted = false;
    await withMockFetch(async (url, opts) => {
      assert.ok(!String(url).endsWith("/prompt"));
      if (opts?.method === "DELETE") {
        deleted = true;
        return new Response(null, { status: cleanupFails ? 503 : 204 });
      }
      return json({ data: { id: "provenance-failed" } });
    }, async () => {
      const result = await runSynchronousSession({ directory: "/work", instruction: "test",
        trackCreation: () => async () => { throw new Error("SECRET disk failure"); },
      });
      assert.equal(result.code, "provenance-error");
      assert.equal(result.cleanupCode, cleanupFails ? "cleanup-error" : undefined);
      assert.equal(result.ok, false);
    });
    assert.equal(deleted, true);
  });
}

// ---------------------------------------------------------------------------
// provider connect flows
// ---------------------------------------------------------------------------

test("listProviderAuthMethods maps V2 methods onto the resolveAuthMethod vocabulary (key → api)", async () => {
  await withV2({ "GET /api/integration": { data: [{ id: "openai", methods: [{ id: "chatgpt", type: "oauth", label: "ChatGPT" }, { type: "key" }], connections: [] }] } }, async () => {
    const r = await listProviderAuthMethods();
    assert.equal(r.ok, true);
    assert.deepEqual(r.methods.openai.map((m) => m.type), ["oauth", "api"]);
    assert.equal(r.methods.openai[0].label, "ChatGPT");
  });
  await withV2({ "GET /api/integration": () => new Response("x", { status: 500 }) }, async () => {
    assert.equal((await listProviderAuthMethods()).error, "bad_response");
  });
});

test("startProviderOauth resolves the method index to its id, returns url/mode; completeProviderOauth finishes THAT attempt", async () => {
  const calls = await withV2(
    {
      "GET /api/integration/openai": { data: { id: "openai", methods: [{ id: "chatgpt", type: "oauth", label: "x" }] } },
      "POST /api/integration/openai/connect/oauth": { data: { attemptID: "att_1", url: "https://auth/x", instructions: "enter code", mode: "code" } },
      "POST /api/integration/openai/connect/oauth/att_1/complete": null,
    },
    async () => {
      const s = await startProviderOauth("openai", 0);
      assert.deepEqual(s, { ok: true, url: "https://auth/x", method: "code", instructions: "enter code" });
      assert.deepEqual(await completeProviderOauth("openai", 0, "ABCD"), { ok: true });
      assert.equal((await completeProviderOauth("openai", 0, "")).ok, false, "the attempt is consumed");
    },
  );
  assert.deepEqual(only(calls, "POST", "/api/integration/openai/connect/oauth")[0].body, { methodID: "chatgpt" });
  assert.deepEqual(only(calls, "POST", "/api/integration/openai/connect/oauth/att_1/complete")[0].body, { code: "ABCD" });
});

test("completeProviderOauth for an auto-mode flow POLLS the attempt status (never calls complete) until it is complete", async () => {
  const STATUS = "/api/integration/openai/connect/oauth/att_2";
  const seq = ["pending", "pending", "complete"];
  const calls = await withV2(
    {
      "GET /api/integration/openai": { data: { id: "openai", methods: [{ id: "dev", type: "oauth" }] } },
      "POST /api/integration/openai/connect/oauth": { data: { attemptID: "att_2", url: "u", instructions: "", mode: "auto", time: { created: 0, expires: Date.now() + 60_000 } } },
      [`GET ${STATUS}`]: () => ({ data: { status: seq.shift(), time: { created: 0, expires: 0 } } }),
    },
    async () => {
      assert.equal((await startProviderOauth("openai", 0)).method, "auto");
      assert.deepEqual(await completeProviderOauth("openai", 0, "", { pollMs: 1 }), { ok: true });
      assert.equal((await completeProviderOauth("openai", 0, "", { pollMs: 1 })).ok, false, "the attempt is consumed");
    },
  );
  assert.equal(only(calls, "GET", STATUS).length, 3);
  assert.equal(only(calls, "POST", `${STATUS}/complete`).length, 0);
});

test("an auto-mode wait reports opencode's failed / expired outcomes and keeps polling through a transient error", async () => {
  const STATUS = "/api/integration/openai/connect/oauth/att_4";
  const routes = (statusFn) => ({
    "GET /api/integration/openai": { data: { id: "openai", methods: [{ id: "dev", type: "oauth" }] } },
    "POST /api/integration/openai/connect/oauth": { data: { attemptID: "att_4", url: "u", mode: "auto", time: { created: 0, expires: Date.now() + 60_000 } } },
    [`GET ${STATUS}`]: statusFn,
  });
  let n = 0;
  await withV2(
    routes(() => (n++ === 0 ? new Response("boom", { status: 500 }) : { data: { status: "complete", time: {} } })),
    async () => {
      await startProviderOauth("openai", 0);
      assert.deepEqual(await completeProviderOauth("openai", 0, "", { pollMs: 1 }), { ok: true }, "a 5xx status read is transient");
    },
  );
  await withV2(
    routes(() => new Response("gone", { status: 404 })),
    async () => {
      await startProviderOauth("openai", 0);
      const r = await completeProviderOauth("openai", 0, "", { pollMs: 1 });
      assert.equal(r.ok, false);
      assert.equal(r.error, "bad_response", "an attempt opencode no longer knows ends the wait");
    },
  );
  await withV2(
    routes(() => ({ data: { status: "failed", message: "denied", time: {} } })),
    async () => {
      await startProviderOauth("openai", 0);
      assert.deepEqual(await completeProviderOauth("openai", 0, "", { pollMs: 1 }), { ok: false, error: "failed", detail: "denied" });
    },
  );
  await withV2(
    routes(() => ({ data: { status: "expired", time: {} } })),
    async () => {
      await startProviderOauth("openai", 0);
      assert.deepEqual(await completeProviderOauth("openai", 0, "", { pollMs: 1 }), { ok: false, error: "expired" });
    },
  );
  let t = 0;
  await withV2(
    routes(() => {
      if (t++ === 0) throw new Error("socket hang up");
      return { data: { status: "complete", time: {} } };
    }),
    async () => {
      await startProviderOauth("openai", 0);
      assert.deepEqual(await completeProviderOauth("openai", 0, "", { pollMs: 1 }), { ok: true }, "a thrown read is transient");
    },
  );
});

test("an auto-mode wait gives up at the attempt's own expiry", async () => {
  await withV2(
    {
      "GET /api/integration/openai": { data: { id: "openai", methods: [{ id: "dev", type: "oauth" }] } },
      "POST /api/integration/openai/connect/oauth": { data: { attemptID: "att_5", url: "u", mode: "auto", time: { created: 0, expires: Date.now() - 1000 } } },
      "GET /api/integration/openai/connect/oauth/att_5": { data: { status: "pending", time: {} } },
    },
    async () => {
      await startProviderOauth("openai", 0);
      assert.deepEqual(await completeProviderOauth("openai", 0, "", { pollMs: 1 }), { ok: false, error: "expired" });
    },
  );
});

test("a code-mode completeProviderOauth: a 401 is `unauthorized`", async () => {
  await withV2(
    {
      "GET /api/integration/openai": { data: { id: "openai", methods: [{ id: "dev", type: "oauth" }] } },
      "POST /api/integration/openai/connect/oauth": { data: { attemptID: "att_3", url: "u", instructions: "", mode: "code" } },
      "POST /api/integration/openai/connect/oauth/att_3/complete": () => new Response("bad", { status: 401 }),
    },
    async () => {
      await startProviderOauth("openai", 0);
      assert.equal((await completeProviderOauth("openai", 0, "x")).error, "unauthorized");
    },
  );
});

test("setProviderApiKey POSTs the key and never echoes it; removeProviderAuth deletes every stored credential (idempotent)", async () => {
  const calls = await withV2(
    {
      "POST /api/integration/kimi/connect/key": null,
      "GET /api/credential": { data: [{ id: "c1", integrationID: "kimi" }, { id: "c2", integrationID: "other" }, { id: "c3", integrationID: "kimi" }] },
      "DELETE /api/credential/c1": null,
      "DELETE /api/credential/c3": null,
    },
    async () => {
      const r = await setProviderApiKey("kimi", "sk-secret");
      assert.deepEqual(r, { ok: true });
      assert.ok(!JSON.stringify(r).includes("sk-secret"));
      assert.deepEqual(await removeProviderAuth("kimi"), { ok: true });
    },
  );
  assert.deepEqual(only(calls, "POST", "/api/integration/kimi/connect/key")[0].body, { key: "sk-secret" });
  assert.deepEqual(calls.filter((c) => c.method === "DELETE").map((c) => c.path), ["/api/credential/c1", "/api/credential/c3"]);
  await withV2({ "GET /api/credential": { data: [] } }, async () => assert.deepEqual(await removeProviderAuth("kimi"), { ok: true }));
  await withV2({ "POST /api/integration/kimi/connect/key": () => new Response("no", { status: 401 }) }, async () => {
    assert.equal((await setProviderApiKey("kimi", "k")).error, "unauthorized");
  });
});

// OpenCode Go connects with a key (opencode 2.0.30 offers it only {type:"key"} and {type:"env"}).
// The whole path runs through the real opencode.mjs functions against a fake V2 server.
const GO_KEY = "oc_sk_FAKE_KEY_do_not_log_0123456789";

// Every console / process write made while `fn` runs, as one string.
async function captureOutput(fn) {
  const lines = [];
  const saved = {};
  for (const m of ["log", "info", "warn", "error", "debug"]) {
    saved[m] = console[m];
    console[m] = (...args) => lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  }
  try {
    await fn();
  } finally {
    for (const m of Object.keys(saved)) console[m] = saved[m];
  }
  return lines.join("\n");
}

test("opencode-go connect: methods [key, env] resolve to the API-key form with no OAuth call and no warning", async () => {
  let started = 0;
  const out = await captureOutput(() =>
    withV2({ "GET /api/integration": { data: [{ id: "opencode-go", methods: [{ type: "key" }, { type: "env" }], connections: [] }] } }, async (calls) => {
      const r = await providerAuthStart({ listProviderAuthMethods, startProviderOauth: async (...a) => (started++, startProviderOauth(...a)) }, "opencode-go");
      assert.deepEqual(r, { action: "start", shape: "api-key" });
      assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["GET /api/integration"], "no per-integration or oauth request");
    }),
  );
  assert.equal(started, 0, "startProviderOauth must not run for a key method");
  assert.equal(out, "", "resolving the key form must not log a warning");
});

test("opencode-go connect: the key goes to opencode's credential store only, is read back for the usage call, deleted on disconnect, and never reaches a log or a result", async () => {
  const results = [];
  let calls;
  const out = await captureOutput(async () => {
    calls = await withV2(
      {
        "POST /api/integration/opencode-go/connect/key": null,
        "GET /api/credential": { data: [{ id: "c1", integrationID: "opencode-go", active: true, value: { type: "key", key: GO_KEY } }] },
        "DELETE /api/credential/c1": null,
      },
      async () => {
        results.push(await setProviderApiKey("opencode-go", GO_KEY));
        results.push({ read: (await readProviderApiKey("opencode-go")) === GO_KEY });
        results.push(await removeProviderAuth("opencode-go"));
      },
    );
    // A refused key (and a server that echoes it back) fails without leaking it to the caller of the rpc channel or to a log.
    await withV2({ "POST /api/integration/opencode-go/connect/key": () => new Response(`bad key ${GO_KEY}`, { status: 500 }) }, async () => {
      const handlers = buildHandlers(stubRpcDeps({ oc: { setProviderApiKey } }));
      results.push(await handlers["opencode:provider-auth"]({ action: "key", id: "opencode-go", key: GO_KEY }));
    });
    // And the accepted key: the rpc answer is {ok} only.
    await withV2({ "POST /api/integration/opencode-go/connect/key": null }, async () => {
      const handlers = buildHandlers(stubRpcDeps({ oc: { setProviderApiKey } }));
      results.push(await handlers["opencode:provider-auth"]({ action: "key", id: "opencode-go", key: GO_KEY }));
    });
  });
  assert.deepEqual(only(calls, "POST", "/api/integration/opencode-go/connect/key")[0].body, { key: GO_KEY });
  assert.deepEqual(results[0], { ok: true });
  assert.deepEqual(results[1], { read: true });
  assert.deepEqual(results[2], { ok: true });
  assert.equal(results[3].ok, false);
  assert.equal(results[4].ok, true);
  assert.ok(!out.includes(GO_KEY), "the key must not be logged");
  // The caller-facing results carry the key nowhere (the reader's direct return, results[1], is only compared).
  assert.ok(!JSON.stringify([results[0], results[2], results[3], results[4]]).includes(GO_KEY));
  // Only the credential store was touched: no opencode config write.
  assert.ok(!calls.some((c) => /config/i.test(c.path)), "no config write for a built-in provider");
});

test("Exa key sync (#211) through the real client: the secret becomes opencode's exa key, a repeat writes nothing, removal disconnects, no config write, no key in a log", async () => {
  const EXA = "exa_FAKE_KEY_do_not_log_0123456789";
  let secrets = [{ id: "s1", key: "EXA_API_KEY", value: EXA, scope: "shared" }];
  /** opencode's credential store as the fake server holds it */
  let creds = [];
  const sync = createExaKeySync({
    loadSecrets: () => secrets,
    readKey: readProviderApiKey,
    setKey: setProviderApiKey,
    removeAuth: removeProviderAuth,
  });
  const routes = {
    "POST /api/integration/exa/connect/key": () => {
      creds = [{ id: "c9", integrationID: "exa", active: true, value: { type: "key", key: EXA } }];
      return new Response(null, { status: 204 });
    },
    "GET /api/credential": () => json({ data: creds }),
    "DELETE /api/credential/c9": () => {
      creds = [];
      return new Response(null, { status: 204 });
    },
  };
  const results = [];
  let calls;
  const out = await captureOutput(async () => {
    calls = await withV2(routes, async () => {
      results.push(await sync.sync()); // stores it
      results.push(await sync.sync()); // opencode already holds it
      secrets = [];
      results.push(await sync.sync()); // disconnects
    });
  });
  assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
  const posts = only(calls, "POST", "/api/integration/exa/connect/key");
  assert.equal(posts.length, 1, "the second sync finds the key already stored and writes nothing");
  assert.deepEqual(posts[0].body, { key: EXA });
  assert.equal(only(calls, "DELETE", "/api/credential/c9").length, 1);
  assert.deepEqual(creds, []);
  assert.ok(!calls.some((c) => /config/i.test(c.path)), "no opencode config write (the websearch provider is not changed)");
  assert.ok(!out.includes(EXA), "the key must not be logged");
});

// ---------------------------------------------------------------------------
// commands, agents, files, references
// ---------------------------------------------------------------------------

test("listCommands / listAgents / findFiles / listReferences read the V2 routes in the old shapes", async () => {
  await withV2(
    {
      "GET /api/command": { data: [{ name: "init", description: "setup" }] },
      "GET /api/agent": { data: [{ id: "build", mode: "primary", description: "d" }, { id: "plan", mode: "primary" }] },
      "GET /api/fs/find": { data: [{ path: "notes.txt", type: "file" }, { path: "src", type: "directory" }] },
      "GET /api/reference": { data: [{ name: "docs", path: "/d", source: { type: "local", path: "/d" } }, { name: "lib", source: { type: "git", repository: "https://g/x", branch: "main" }, description: "L" }] },
    },
    async () => {
      assert.deepEqual((await listCommands()).map((c) => [c.name, c.description]), [["init", "setup"]]);
      assert.deepEqual((await listAgents()).map((a) => [a.name, a.mode]), [["build", "primary"], ["plan", "primary"]]);
      assert.deepEqual(await findFiles({ query: "no", directory: "/w" }), ["notes.txt", "src"]);
      assert.deepEqual(await listReferences(), [{ name: "docs", path: "/d" }, { name: "lib", description: "L", repository: "https://g/x", branch: "main" }]);
    },
  );
});

test("findFiles scopes the search with location[directory]", async () => {
  const calls = await withV2({ "GET /api/fs/find": { data: [] } }, async () => {
    await findFiles({ query: "a b", directory: "/w x" });
  });
  assert.equal(calls[0].query["location[directory]"], "/w x");
  assert.equal(calls[0].query.query, "a b");
});

test("listReferences degrades to [] when the payload has no data array", async () => {
  await withV2({ "GET /api/reference": {} }, async () => assert.deepEqual(await listReferences(), []));
});

// ---------------------------------------------------------------------------
// the event stream
// ---------------------------------------------------------------------------

const sseBody = (chunks) =>
  new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
      c.close();
    },
  });

test("subscribeEvents: ONE global /api/event stream; frames are parsed, heartbeats ignored; onConnect(reconnect) fires per connect", async () => {
  const urls = [];
  const connects = [];
  const got = [];
  let n = 0;
  _setEventStreamTransport(async (url) => {
    urls.push(String(url));
    n++;
    return { ok: true, body: sseBody(n === 1 ? [': heartbeat\n\ndata: {"id":"e1","type":"server.connected","data":{}}\n\n', 'data: {"id":"e2","type":"session.text.delta","da', 'ta":{"delta":"hi"}}\n\n'] : ['data: {"id":"e3","type":"x","data":{}}\n\n']) };
  });
  const stop = subscribeEvents((e) => got.push(e.id), { onConnect: (i) => connects.push(i.reconnect), reconnectMs: 10 });
  await new Promise((r) => setTimeout(r, 120));
  stop();
  _setEventStreamTransport(null);
  assert.deepEqual(got.slice(0, 3), ["e1", "e2", "e3"], "split frames are re-assembled");
  assert.deepEqual(connects.slice(0, 2), [false, true]);
  assert.ok(urls.every((u) => u === "http://127.0.0.1:4096/api/event"), "never a per-directory stream");
});

test("subscribeEvents: a non-OK connect retries; stop() ends the loop and aborts the connection", async () => {
  let attempts = 0;
  let aborted = false;
  _setEventStreamTransport(async (_url, init) => {
    attempts++;
    init.signal.addEventListener("abort", () => { aborted = true; });
    if (attempts === 1) return { ok: false, status: 503, statusText: "no" };
    return { ok: true, body: new ReadableStream({ start() {} }) };
  });
  const stop = subscribeEvents(() => {}, { reconnectMs: 10 });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(attempts, 2);
  stop();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(aborted, true);
  const before = attempts;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(attempts, before);
  _setEventStreamTransport(null);
});

/** Cache the catalogue, let the event stream deliver `frames`, and count how often the next call re-read it. */
async function catalogueReadsAfter(frames) {
  let reads = 0;
  await withV2(PROVIDER_ROUTES({ "GET /api/provider": () => { reads++; return PROVIDER_ROUTES()["GET /api/provider"]; } }), async () => {
    let send;
    _setEventStreamTransport(async () => ({ ok: true, body: new ReadableStream({ start(c) { send = () => { for (const f of frames) c.enqueue(new TextEncoder().encode(f)); }; } }) }));
    let connected;
    const onConnect = new Promise((r) => { connected = r; });
    const stop = subscribeEvents(() => {}, { reconnectMs: 60_000, onConnect: connected });
    await onConnect;
    await getProviders();
    send();
    await new Promise((r) => setTimeout(r, 30));
    await getProviders();
    stop();
    _setEventStreamTransport(null);
  });
  return reads - 1;
}

test("subscribeEvents: model.updated makes the next call re-read the model lists; other events don't", async () => {
  assert.equal(await catalogueReadsAfter(['data: {"id":"e1","type":"model.updated","data":{}}\n\n']), 1);
  assert.equal(await catalogueReadsAfter(['data: {"id":"e1","type":"session.text.delta","data":{}}\n\n']), 0);
});

test("subscribeEvents: model lists read before the stream first connected are re-read (its signal may have been missed)", async () => {
  let reads = 0;
  await withV2(PROVIDER_ROUTES({ "GET /api/provider": () => { reads++; return PROVIDER_ROUTES()["GET /api/provider"]; } }), async () => {
    await getProviders();
    _setEventStreamTransport(async () => ({ ok: true, body: new ReadableStream({ start() {} }) }));
    let connected;
    const onConnect = new Promise((r) => { connected = r; });
    const stop = subscribeEvents(() => {}, { reconnectMs: 60_000, onConnect: connected });
    await onConnect;
    await getProviders();
    stop();
    _setEventStreamTransport(null);
  });
  assert.equal(reads, 2);
});

test("a throwing onEvent or onConnect never kills the stream", async () => {
  _setEventStreamTransport(async () => ({ ok: true, body: sseBody(['data: {"id":"a","type":"x","data":{}}\n\ndata: {"id":"b","type":"x","data":{}}\n\n']) }));
  const got = [];
  const stop = subscribeEvents((e) => { got.push(e.id); if (e.id === "a") throw new Error("boom"); }, { onConnect: () => { throw new Error("c"); }, reconnectMs: 60_000 });
  await new Promise((r) => setTimeout(r, 40));
  stop();
  _setEventStreamTransport(null);
  assert.deepEqual(got, ["a", "b"]);
});

test("knownSessionDirectories / cachedSessionDirectory read the session→directory cache (distinct dirs, optional filter)", async () => {
  await withV2({ "POST /api/session": () => ({ data: SESSION({ id: `ses_${Math.random().toString(36).slice(2, 8)}` }) }) }, async () => {
    _resetSessionDirectoryCache();
    const a = await createSession({ directory: "/work/proj" });
    const b = await createSession({ directory: "/work/proj" });
    assert.deepEqual(knownSessionDirectories(), ["/work/proj"], "distinct");
    assert.deepEqual(knownSessionDirectories((id) => id === a.id), ["/work/proj"]);
    assert.deepEqual(knownSessionDirectories(() => false), []);
    assert.equal(cachedSessionDirectory(b.id), "/work/proj");
    assert.equal(cachedSessionDirectory("ses_none"), null);
  });
});


// ---------------------------------------------------------------------------
// unchanged by the V2 cutover
// ---------------------------------------------------------------------------

// Loopback connection pooling (BET-65)
//
// Global fetch (undici) opened a fresh 127.0.0.1:4096 socket per call that
// lingered in TIME_WAIT; a list/reconcile sweep exhausted the loopback
// ephemeral-port range (EADDRNOTAVAIL). ocFetch now routes through a shared
// keep-alive http.Agent so sockets are reused. These guard the pool config and
// the body-drain helper that keeps pooled sockets from being pinned open.
// ---------------------------------------------------------------------------

test("ocFetch keep-alive agent is a single module-scope instance", () => {
  // Referential stability across calls — the pool must not be re-created per
  // request (that would defeat reuse and re-introduce socket churn).
  assert.equal(_getOcAgent(), _getOcAgent());
});

test("ocFetch agent is keep-alive and capped at 16 sockets", () => {
  const agent = _getOcAgent();
  assert.equal(agent.keepAlive, true, "agent must keep sockets alive for reuse");
  assert.equal(agent.maxSockets, 16, "pool must be capped at 16 sockets");
  assert.equal(agent.maxFreeSockets, 16, "free-socket cap should match maxSockets");
});

test("discardBody cancels an unread body (frees the pooled socket)", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  const res = new Response(body, { status: 500 });
  await discardBody(res);
  assert.equal(cancelled, true, "discardBody must cancel the response body");
});

test("discardBody is a no-op on a bodyless response (no throw)", async () => {
  const res = new Response(null, { status: 204 });
  await discardBody(res); // must not throw
  assert.ok(true);
});

test("discardBody swallows errors on an already-consumed body", async () => {
  const res = new Response("already read", { status: 500 });
  await res.text(); // consume it
  await discardBody(res); // cancelling a used body would throw — must be swallowed
  assert.ok(true);
});

test("pooled ocFetch reuses one socket across sequential calls", async () => {
  // A real local server: N sequential ocFetch calls must reuse a bounded
  // number of sockets (not open N), proving the keep-alive pool works.
  const { createServer } = await import("node:http");
  const remotePorts = new Set();
  const server = createServer((req, res) => {
    remotePorts.add(req.socket.remotePort);
    res.end("ok");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 25; i++) {
      const res = await _pooledOcRequest(base + "/x");
      await res.text();
    }
    assert.ok(
      remotePorts.size <= 2,
      `expected sequential calls to reuse ~1 socket, saw ${remotePorts.size}`,
    );
  } finally {
    server.close();
  }
});


// A server that answers a connection's first request and drops every later request on that same (now reused) connection
// without a reply — what a pooled socket opencode has already closed looks like to the client.
async function startDroppingServer({ dropFirst = false, onDrop } = {}) {
  const { createServer } = await import("node:http");
  const served = new WeakSet();
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.method);
    const reused = served.has(req.socket);
    if (dropFirst || reused) {
      onDrop?.();
      req.socket.destroy();
      return;
    }
    served.add(req.socket);
    res.end("ok");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, hits, base: `http://127.0.0.1:${server.address().port}` };
}

test("pooled transport: a GET reset on a reused connection is retried once and succeeds", async () => {
  const { server, hits, base } = await startDroppingServer();
  const before = _reuseResetStats();
  try {
    await (await _pooledOcRequest(base + "/a")).text(); // opens the connection, now pooled
    const res = await _pooledOcRequest(base + "/b"); // reused socket → dropped → retried on a new one
    assert.equal(await res.text(), "ok");
    assert.deepEqual(hits, ["GET", "GET", "GET"]);
    assert.equal(_reuseResetStats().retried - before.retried, 1);
    assert.equal(_reuseResetStats().failed - before.failed, 0);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("pooled transport: the retry of a reset read opens a fresh connection, not another pooled one that may be dead too", async () => {
  // two pooled connections, both of which opencode has closed: retrying on the second would fail the read
  const { createServer } = await import("node:http");
  const served = new Set();
  const held = [];
  const server = createServer((req, res) => {
    if (served.has(req.socket)) return req.socket.destroy();
    served.add(req.socket);
    held.push(() => res.end("ok"));
    if (held.length >= 2) held.splice(0).forEach((answer) => answer()); // the first two are in flight together: two sockets
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await Promise.all(["/a", "/b"].map(async (path) => (await _pooledOcRequest(base + path)).text()));
    held.push(() => {}); // the retry's fresh connection is answered on its own
    assert.equal(await (await _pooledOcRequest(base + "/c")).text(), "ok");
    assert.equal(served.size, 3);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("pooled transport: a POST reset on a reused connection is NOT retried", async () => {
  const { server, hits, base } = await startDroppingServer();
  try {
    await (await _pooledOcRequest(base + "/a", { method: "POST", body: "{}" })).text();
    await assert.rejects(_pooledOcRequest(base + "/b", { method: "POST", body: "{}" }), /socket hang up|ECONNRESET/);
    assert.deepEqual(hits, ["POST", "POST"]);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("pooled transport: a reset on a fresh connection is NOT retried", async () => {
  const { server, hits, base } = await startDroppingServer({ dropFirst: true });
  try {
    await assert.rejects(_pooledOcRequest(base + "/a"), /socket hang up|ECONNRESET/);
    assert.deepEqual(hits, ["GET"]);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("pooled transport: a second reset after the retry surfaces, once, and is counted", async () => {
  const { server, hits, base } = await startDroppingServer();
  const before = _reuseResetStats();
  try {
    await (await _pooledOcRequest(base + "/a")).text();
    // From now on every request is dropped, so the retry (on a fresh socket) is dropped too.
    server.removeAllListeners("request");
    server.on("request", (req) => { hits.push(req.method); req.socket.destroy(); });
    await assert.rejects(_pooledOcRequest(base + "/b"), /socket hang up|ECONNRESET/);
    assert.deepEqual(hits, ["GET", "GET", "GET"]); // first + one try + one retry, never a loop
    assert.equal(_reuseResetStats().failed - before.failed, 1);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("pooled transport: an aborted request is not retried", async () => {
  const ac = new AbortController();
  const { server, hits, base } = await startDroppingServer({ onDrop: () => ac.abort() });
  try {
    await (await _pooledOcRequest(base + "/a")).text();
    await assert.rejects(_pooledOcRequest(base + "/b", { signal: ac.signal }));
    assert.deepEqual(hits, ["GET", "GET"]);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});


// listRoutableModels — the single routable-catalogue helper (BET-1229). Auto's
// consent set: a model is routable only when it is connected AND active AND
// enabled AND not deactivated for the surface AND opted-in if deprecated. The
// user's ticks are the only consent expression, so this filters the raw
// connected catalogue for whoever routes.
// ---------------------------------------------------------------------------

const routableCatalogue = [
  // connected + active + enabled → routable everywhere
  { providerID: "anthropic", id: "claude-opus-4", name: "Opus 4", status: "active", enabled: true },
  // `status` absent → routable
  { providerID: "anthropic", id: "claude-sonnet-4", name: "Sonnet 4" },
  // `enabled: false` → never routable
  { providerID: "anthropic", id: "claude-haiku-4", name: "Haiku 4", status: "active", enabled: false },
  // `status: "deprecated"` → only with opt-in
  { providerID: "anthropic", id: "claude-low-1", name: "Low 1", status: "deprecated" },
  // `status` some other non-active value → never routable
  { providerID: "openai", id: "gpt-5", name: "GPT-5", status: "retired" },
];

test("listRoutableModels: empty/absent config excludes nothing (fresh box)", async () => {
  const out = await listRoutableModels("sub", undefined, async () => routableCatalogue);
  const keys = out.map((m) => `${m.providerID}/${m.id}`).sort();
  // openai/gpt-5 is retired and anthropic/claude-haiku-4 is disabled → still
  // excluded by status/enabled; everything else survives an empty config.
  assert.deepEqual(keys, ["anthropic/claude-opus-4", "anthropic/claude-sonnet-4"]);
});

test("listRoutableModels: main/surface deactivation are independent", async () => {
  const cfg = {
    deactivatedMainModels: ["anthropic/claude-opus-4"],
    deactivatedSubagents: ["anthropic/claude-sonnet-4"],
  };
  const main = await listRoutableModels("main", cfg, async () => routableCatalogue);
  const mainKeys = main.map((m) => `${m.providerID}/${m.id}`);
  // opus-4 is deactivated for main (absent) but sonnet-4 (not in main's set) survives.
  assert.ok(!mainKeys.includes("anthropic/claude-opus-4"), "main must drop main-deactivated opus-4");
  assert.ok(mainKeys.includes("anthropic/claude-sonnet-4"), "main keeps sub-only-deactivated sonnet-4");

  const sub = await listRoutableModels("sub", cfg, async () => routableCatalogue);
  const subKeys = sub.map((m) => `${m.providerID}/${m.id}`);
  // vice-versa: sub drops sub-deactivated sonnet-4, keeps opus-4.
  assert.ok(!subKeys.includes("anthropic/claude-sonnet-4"), "sub must drop sub-deactivated sonnet-4");
  assert.ok(subKeys.includes("anthropic/claude-opus-4"), "sub keeps main-only-deactivated opus-4");
});

test("listRoutableModels: deprecated model requires opt-in", async () => {
  // claude-low-1 is deprecated; without opt-in it is dropped, with opt-in kept.
  const noOptIn = await listRoutableModels("sub", {}, async () => routableCatalogue);
  assert.ok(!noOptIn.some((m) => m.id === "claude-low-1"), "deprecated absent without opt-in");

  const opted = await listRoutableModels(
    "sub",
    { optInModels: ["anthropic/claude-low-1"] },
    async () => routableCatalogue,
  );
  assert.ok(opted.some((m) => m.id === "claude-low-1"), "deprecated present once opted-in");
});

test("listRoutableModels: status != active and enabled:false are always excluded", async () => {
  const out = await listRoutableModels("main", {}, async () => routableCatalogue);
  const keys = out.map((m) => `${m.providerID}/${m.id}`);
  assert.ok(!keys.includes("anthropic/claude-haiku-4"), "enabled:false excluded");
  assert.ok(!keys.includes("openai/gpt-5"), "status retired excluded");
});

// _normalizeProviderModel — the single chokepoint every raw provider model
// passes through. BET-1228: it must CARRY price (incl. cache rates), expose
// `toolcall` under its own name (not the renamed `tools`), and preserve
// `reasoning`. The absence of price is invisible at runtime (every model
// scores equal), so these tests are the only thing pinning it.
// ---------------------------------------------------------------------------

test("_normalizeProviderModel carries price and cache rates through", () => {
  const m = _normalizeProviderModel("anthropic", "claude-opus-4-7", {
    id: "claude-opus-4-7",
    cost: { input: 5, output: 25, cache: { read: 0.5, write: 6.25 } },
  });
  assert.deepEqual(m.cost, {
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: 6.25,
  });
});

test("_normalizeProviderModel distinguishes 0 from missing cost (never 0 for unknown)", () => {
  const zero = _normalizeProviderModel("p", "m0", { id: "m0", cost: { input: 0 } });
  assert.equal(zero.cost.input, 0);
  assert.equal(zero.cost.output, undefined);

  const missing = _normalizeProviderModel("p", "m1", { id: "m1", cost: {} });
  assert.equal(missing.cost.input, undefined);
  assert.equal(missing.cost.output, undefined);

  const absent = _normalizeProviderModel("p", "m2", { id: "m2" });
  assert.equal(absent.cost.input, undefined);
  assert.equal(absent.cost.output, undefined);
});

test("_normalizeProviderModel drops NaN and negative cost values (to undefined)", () => {
  const m = _normalizeProviderModel("p", "m", {
    id: "m",
    cost: { input: NaN, output: -3, cache: { read: Infinity } },
  });
  assert.equal(m.cost.input, undefined);
  assert.equal(m.cost.output, undefined);
  assert.equal(m.cost.cacheRead, undefined);
  assert.equal(m.cost.cacheWrite, undefined);
});

test("_normalizeProviderModel keeps toolcall under its own name and preserves false", () => {
  const m = _normalizeProviderModel("p", "m", {
    id: "m",
    capabilities: { toolcall: false, attachment: true },
  });
  assert.equal(m.capabilities.toolcall, false);
  assert.equal(m.capabilities.tools, undefined);
  assert.equal(m.capabilities.attachment, true);
});

test("_normalizeProviderModel carries reasoning through", () => {
  const m = _normalizeProviderModel("p", "m", {
    id: "m",
    capabilities: { reasoning: true },
  });
  assert.equal(m.capabilities.reasoning, true);
});

test("stripDuplicateToolOutput is lossless and tolerant", () => {
  // Exact duplicate removed.
  assert.deepEqual(
    stripDuplicateToolOutput({
      id: "m",
      parts: [{ type: "tool", state: { output: "X", metadata: { output: "X", a: 1 } } }],
    }).parts[0].state,
    { output: "X", metadata: { a: 1 } },
  );
  // Not an object / missing → left alone.
  assert.deepEqual(stripDuplicateToolOutput({ id: "m" }), { id: "m" });
  assert.deepEqual(stripDuplicateToolOutput(null), null);
  assert.deepEqual(stripDuplicateToolOutput({ id: "m", parts: [{ type: "tool" }] }), {
    id: "m",
    parts: [{ type: "tool" }],
  });
});

test("slimTranscript drops unrendered parts + the duplicated tool stdout", () => {
  const messages = [
    {
      id: "m1",
      info: { role: "assistant" },
      parts: [
        { type: "step-start" },
        { type: "reasoning", text: "x".repeat(500) },
        { type: "step-finish" },
        { type: "text", text: "hello" },
        { type: "tool", state: { output: "OUT", metadata: { output: "OUT", exit: 0 } } },
      ],
    },
  ];
  const slim = slimTranscript(messages);
  assert.deepEqual(
    slim[0].parts.map((p) => p.type),
    ["step-finish", "text", "tool"],
    "only the part types the client renders survive (step-finish carries the raw finish reason)",
  );
  assert.deepEqual(
    slim[0].parts[2].state,
    { output: "OUT", metadata: { exit: 0 } },
    "the duplicate metadata.output is dropped, the rest of metadata kept",
  );
  assert.equal(messages[0].parts.length, 5, "the input must not be mutated");
});

test("slimTranscript keeps step-finish with its raw reason and tokens", () => {
  const finish = { type: "step-finish", id: "m1:step-finish", reason: "model_context_window_exceeded", tokens: { input: 1, output: 2 } };
  const slim = slimTranscript([{ id: "m1", parts: [{ type: "step-start" }, { type: "reasoning", text: "r" }, finish] }]);
  assert.deepEqual(slim[0].parts, [finish]);
});

test("slimTranscript keeps a RUNNING tool's live output", () => {
  // While a tool runs, state.output does not exist yet and metadata.output IS
  // the live stream — dropping it would blank the running tool's body. Only
  // the exact-duplicate case is removed.
  const slim = slimTranscript([
    { id: "m1", parts: [{ type: "tool", state: { status: "running", metadata: { output: "live…" } } }] },
  ]);
  assert.equal(slim[0].parts[0].state.metadata.output, "live…");

  // Different strings are also both kept — never assume they duplicate.
  const differing = slimTranscript([
    { id: "m2", parts: [{ type: "tool", state: { output: "final", metadata: { output: "partial" } } }] },
  ]);
  assert.equal(differing[0].parts[0].state.metadata.output, "partial");
});

test("slimTranscript is a DENY-list — an unknown future part type survives", () => {
  const slim = slimTranscript([{ id: "m1", parts: [{ type: "brand-new-thing", v: 1 }] }]);
  assert.deepEqual(slim[0].parts, [{ type: "brand-new-thing", v: 1 }]);
});

test("slimTranscript tolerates malformed payloads", () => {
  assert.deepEqual(slimTranscript([]), []);
  assert.equal(slimTranscript(null), null);
  assert.deepEqual(slimTranscript([{ id: "m1" }]), [{ id: "m1" }]);
  assert.deepEqual(slimTranscript([{ id: "m1", parts: [{ type: "tool" }] }]), [
    { id: "m1", parts: [{ type: "tool" }] },
  ]);
});

// content and never inflate the estimate.
test("estimateMessageListTokens: 0 for empty/missing input", () => {
  assert.equal(estimateMessageListTokens(undefined), 0);
  assert.equal(estimateMessageListTokens(null), 0);
  assert.equal(estimateMessageListTokens([]), 0);
});

test("estimateMessageListTokens: sums part text with ~4 chars/token", () => {
  const messages = [
    {
      info: { role: "assistant", id: "m1", tokens: { input: 128_000, cache: { write: 0 } } },
      parts: [
        { type: "text", text: "this is a summary of the whole conversation" },
        { type: "tool", state: { title: "Bash", output: "hello world one two" } },
      ],
    },
    {
      info: { role: "user", id: "m2" },
      parts: [{ type: "text", text: "short user reply" }],
    },
  ];
  // chars of all string values ÷ 4, ceil
  const chars = "this is a summary of the whole conversation".length
    + "Bash".length
    + "hello world one two".length
    + "short user reply".length;
  assert.equal(estimateMessageListTokens(messages), Math.ceil(chars / 4));
  // Asserts the big numeric token count does NOT inflate the estimate.
  assert.ok(estimateMessageListTokens(messages) < 128_000);
});

test("estimateMessageListTokens: a single empty text message yields 0 not a tiny-to-inflate artifact", () => {
  assert.equal(estimateMessageListTokens([{ info: { role: "user" }, parts: [{ type: "text", text: "" }] }]), 0);
});

// ===== claudeCliStatus (BET-421 §E) =====

test("claudeCliStatus reports installed when a candidate binary exists", () => {
  const status = claudeCliStatus({
    existsFn: (p) => p === "/usr/local/bin/claude",
  });
  assert.equal(status.installed, true);
  assert.equal(status.path, "/usr/local/bin/claude");
});

test("claudeCliStatus reports not-installed when no candidate exists", () => {
  const status = claudeCliStatus({ existsFn: () => false });
  assert.equal(status.installed, false);
  // Falls back to the bare name, which is NOT "installed".
  assert.equal(status.path, "claude");
});

test("claudeCliStatus prefers ~/.local/bin/claude over /usr/local/bin/claude", () => {
  const status = claudeCliStatus({ existsFn: () => true });
  // resolveClaudeBinExists walks candidates in order; the home-dir path wins.
  assert.match(status.path, /\.local\/bin\/claude$/);
  assert.equal(status.installed, true);
});

// ---------------------------------------------------------------------------
// Stage B: child sessions, raw timeline, synthetic, background command routing
// ---------------------------------------------------------------------------

test("createSession sends a client-minted id, parentID, agent, model and a V2 ruleset verbatim", async () => {
  const rules = [{ action: "*", resource: "*", effect: "deny" }, { action: "shell", resource: "git *", effect: "allow" }];
  const calls = await withV2({
    "GET /api/session/ses_parent": { data: SESSION({ id: "ses_parent", metadata: { manta: { tracker: "p" } } }) },
    "POST /api/session": ({ body }) => ({ data: SESSION({ id: body.id, location: { directory: "/repo" } }) }),
  }, async () => {
    const s = await createSession({
      directory: "/repo",
      id: "ses_mine",
      parentID: "ses_parent",
      title: "/review HEAD~1",
      agent: "plan",
      model: { providerID: "anthropic", modelID: "claude-sonnet-5-5", variant: "high" },
      permissions: rules,
    });
    assert.equal(s.id, "ses_mine");
  });
  // OpenCode 2.6.7 reports every unmarked child's reply into its parent: a child Manta creates carries the quiet mark beside what it
  // would have inherited from its parent.
  assert.deepEqual(calls[1].body, {
    metadata: { manta: { tracker: "p" }, codemodeAgent: { childID: "ses_mine", structured: false, kind: "agent" } },
    location: { directory: "/repo" },
    id: "ses_mine",
    parentID: "ses_parent",
    title: "/review HEAD~1",
    agent: "plan",
    model: { providerID: "anthropic", id: "claude-sonnet-5-5", variant: "high" },
    permissions: rules,
  });
});

test("createSession: an empty V2 ruleset sends no permissions; the Manta-spelled `permission` still converts; a V2 one wins when both are given", async () => {
  const calls = await withV2({ "POST /api/session": { data: SESSION() } }, async () => {
    await createSession({ directory: "/repo", permissions: [] });
    await createSession({ directory: "/repo", permission: [{ permission: "bash", pattern: "**", action: "allow" }] });
    await createSession({ directory: "/repo", permission: [{ permission: "bash", pattern: "**", action: "allow" }], permissions: [{ action: "x", resource: "*", effect: "deny" }] });
  });
  assert.equal("permissions" in calls[0].body, false);
  assert.deepEqual(calls[1].body.permissions, [{ action: "shell", resource: "*", effect: "allow" }]);
  assert.deepEqual(calls[2].body.permissions, [{ action: "x", resource: "*", effect: "deny" }]);
});

test("createSession / runCommand carry err.status so a definite 4xx is told from an unknown outcome", async () => {
  await withV2({ "GET /api/session/ses_p": { data: SESSION({ id: "ses_p" }) }, "POST /api/session": () => new Response("bad", { status: 400 }) }, async () => {
    await assert.rejects(createSession({ directory: "/repo", id: "ses_x", parentID: "ses_p" }), (e) => e.status === 400);
  });
});

test("listChildSessions asks for the parent's children and follows the cursor", async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => SESSION({ id: `ses_c${i}`, parentID: "ses_p" }));
  const calls = await withV2(
    {
      "GET /api/session": ({ query }) => (query.cursor ? { data: [SESSION({ id: "ses_last", parentID: "ses_p" })] } : { data: page1, cursor: { next: "c2" } }),
    },
    async () => {
      const kids = await listChildSessions("ses_p");
      assert.equal(kids.length, 101);
      assert.equal(kids[0].directory, "/work/proj");
    },
  );
  assert.equal(calls[0].query.parentID, "ses_p");
  assert.equal(calls[1].query.cursor, "c2");
});

test("listChildSessions throws on failure — 'no children' and 'could not ask' must not be confused", async () => {
  await withV2({ "GET /api/session": () => new Response("nope", { status: 500 }) }, async () => {
    await assert.rejects(listChildSessions("ses_p"), /listChildSessions 500/);
  });
});

test("listRawTimeline returns the raw records chronologically, filters by type, and pages by cursor", async () => {
  const calls = await withV2(
    {
      "GET /api/session/ses_a/message": ({ query }) =>
        query.cursor
          ? { data: [{ id: "m1", type: "synthetic" }] }
          : { data: [{ id: "m3", type: "synthetic" }, { id: "m2", type: "synthetic" }], cursor: { next: "n" } },
    },
    async () => {
      const rows = await listRawTimeline("ses_a", { type: "synthetic" });
      assert.deepEqual(rows.map((r) => r.id), ["m1", "m2", "m3"]);
    },
  );
  assert.equal(calls[0].query.type, "synthetic");
  assert.equal(calls[0].query.order, "desc");
  assert.equal(calls[1].query.cursor, "n");
  assert.equal(calls[1].query.type, "synthetic");
});

test("listRawTimeline { maxPages: 1 } reads only the newest page, still chronological", async () => {
  const calls = await withV2(
    { "GET /api/session/ses_a/message": () => ({ data: [{ id: "m3" }, { id: "m2" }], cursor: { next: "n" } }) },
    async () => {
      const rows = await listRawTimeline("ses_a", { maxPages: 1 });
      assert.deepEqual(rows.map((r) => r.id), ["m2", "m3"]);
    },
  );
  assert.equal(calls.length, 1, "no second page was asked for");
  assert.equal(calls[0].query.order, "desc");
});

test("readFirstTurnEndSince takes the first turn end since a time, and says so when the page doesn't reach back that far", async () => {
  const at = (id, type, created, extra = {}) => ({ id, type, time: { created }, ...extra });
  const newestFirst = [at("i2", "idle", 40, { outcome: "succeeded" }), at("u2", "user", 30), at("i1", "idle", 20, { outcome: "interrupted" }), at("u1", "user", 5)];
  await withV2({ "GET /api/session/ses_a/message": () => ({ data: newestFirst, cursor: { next: "n" } }) }, async () => {
    assert.deepEqual(await readFirstTurnEndSince("ses_a", 10), { outcome: "interrupted" });
    assert.deepEqual(await readFirstTurnEndSince("ses_a", 25), { outcome: "succeeded" });
    assert.deepEqual(await readFirstTurnEndSince("ses_a", 50), { outcome: null });
    assert.equal(await readFirstTurnEndSince("ses_a", 4), null);
  });
});

test("postSynthetic POSTs the body verbatim (explicit id, queue, resume) and carries err.status (404 = the parent is gone)", async () => {
  const body = { id: "msg_abc", text: "t", description: "/review", metadata: { source: "subagent" }, delivery: "queue", resume: true };
  const calls = await withV2({ "POST /api/session/ses_p/synthetic": null }, async () => {
    await postSynthetic("ses_p", body);
  });
  assert.deepEqual(calls[0].body, body);
  await withV2({ "POST /api/session/ses_gone/synthetic": () => new Response("nf", { status: 404 }) }, async () => {
    await assert.rejects(postSynthetic("ses_gone", body), (e) => e.status === 404);
  });
});

test("moveSession POSTs {directory}, primes the directory cache, and carries err.status for a refusal", async () => {
  let cached;
  const calls = await withV2({ "POST /api/session/ses_c/move": null }, async () => {
    await moveSession("ses_c", "/work/wt-one");
    cached = cachedSessionDirectory("ses_c");
  });
  assert.deepEqual(calls[0].body, { directory: "/work/wt-one" });
  assert.equal(cached, "/work/wt-one", "shell polling must look in the new directory");
  await withV2({ "POST /api/session/ses_bad/move": () => new Response("outside the project", { status: 400 }) }, async () => {
    await assert.rejects(moveSession("ses_bad", "/elsewhere"), (e) => e.status === 400);
    cached = cachedSessionDirectory("ses_bad");
  });
  assert.equal(cached, null, "a refused move changes nothing");
});

test("listCommands with a directory scopes commands + skills to it, and marks background names (never a skill)", async () => {
  const calls = await withV2(
    {
      "GET /api/command": { data: [{ name: "review", description: "r" }, { name: "init", description: "i" }, { name: "wrap", description: "w" }] },
      "GET /api/skill": { data: [{ id: "wrap", description: "skill wins" }, { id: "docs", description: "d" }] },
    },
    async () => {
      const list = await listCommands({ directory: "/repo", backgroundNames: async () => new Set(["review", "wrap", "docs"]) });
      assert.deepEqual(
        list.map((c) => [c.name, c.source ?? null, c.background ?? null]),
        [["review", null, true], ["init", null, null], ["wrap", "skill", null], ["docs", "skill", null]],
      );
    },
  );
  assert.equal(calls[0].query["location[directory]"], "/repo");
  assert.equal(calls[1].query["location[directory]"], "/repo");
});

test("listCommands: an unreadable N3 source never fails the list; no directory means the old unscoped routes", async () => {
  const calls = await withV2({ "GET /api/command": { data: [{ name: "init" }] } }, async () => {
    const list = await listCommands({ backgroundNames: async () => { throw new Error("config unreadable"); } });
    assert.deepEqual(list.map((c) => c.name), ["init"]);
    assert.equal(list[0].background, undefined);
  });
  assert.equal(calls.find((c) => c.path === "/api/command").query["location[directory]"], undefined);
});

test("runCommand with noSync leaves the session's agent and model alone (always-background commands)", async () => {
  const calls = await withV2({ "POST /api/session/ses_a/command": null }, async () => {
    await runCommand({ sessionId: "ses_a", command: "bg", arguments: "x", agent: "build", model: { providerID: "anthropic", modelID: "m" }, noSync: true });
  });
  assert.equal(calls.filter((c) => c.method === "GET" && c.path === "/api/session/ses_a").length, 0, "no session read");
  assert.equal(calls.filter((c) => /\/(agent|model)$/.test(c.path)).length, 0, "no agent/model POST");
  assert.deepEqual(only(calls, "POST", "/api/session/ses_a/command")[0].body, { name: "bg", text: "x" });
});

test("sessionUsage sums what the assistant messages recorded (tokens by kind, opencode's cost); undefined without any", async () => {
  const { sessionUsage } = await import("./opencode.mjs");
  assert.equal(sessionUsage([]), undefined);
  assert.equal(sessionUsage([{ info: { role: "user", tokens: { input: 5 } } }, { info: { role: "assistant" } }]), undefined);
  assert.deepEqual(
    sessionUsage([
      { info: { role: "assistant", tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 1000, write: 50 } }, cost: 0.01 } },
      { info: { role: "assistant", tokens: { input: 10, output: 2 }, cost: 0.002 } },
    ]),
    { input: 110, output: 22, reasoning: 5, cacheRead: 1000, cacheWrite: 50, usd: 0.012 },
  );
  assert.deepEqual(sessionUsage([{ info: { role: "assistant", tokens: { input: 1, output: 1 }, cost: 0 } }]), { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
});

test("a child with its own metadata keeps it and is marked quiet; a root session is not; a child without an id gets one for the mark", async () => {
  const calls = await withV2({ "GET /api/session/ses_p": { data: SESSION({ id: "ses_p" }) }, "POST /api/session": { data: SESSION() } }, async () => {
    await createSession({ directory: "/repo", id: "ses_c", parentID: "ses_p", metadata: { manta: { shellCap: "on" } } });
    await createSession({ directory: "/repo" });
    await createSession({ directory: "/repo", parentID: "ses_p" });
  });
  const posts = calls.filter((c) => c.method === "POST");
  assert.deepEqual(posts[0].body.metadata, { manta: { shellCap: "on" }, codemodeAgent: { childID: "ses_c", structured: false, kind: "agent" } });
  assert.equal("metadata" in posts[1].body, false);
  assert.equal(posts[2].body.metadata.codemodeAgent.childID, posts[2].body.id);
});

test("quietChildSession marks an unmarked child, keeping its metadata; skips a root, a marked and a deleted one", async () => {
  const child = (over) => ({ data: SESSION({ parentID: "ses_p", ...over }) });
  const results = [];
  const calls = await withV2({
    "GET /api/session/ses_old": child({ id: "ses_old", metadata: { manta: { routineId: "r" } } }),
    "GET /api/session/ses_done": child({ id: "ses_done", metadata: { codemodeAgent: { childID: "ses_done" } } }),
    "GET /api/session/ses_root": { data: SESSION({ id: "ses_root" }) },
    "GET /api/session/ses_gone": () => new Response("{}", { status: 404 }),
    "PATCH /api/session/ses_old": () => new Response(null, { status: 204 }),
  }, async () => {
    for (const id of ["ses_old", "ses_done", "ses_root", "ses_gone"]) results.push(await quietChildSession(id));
  });
  assert.deepEqual(results, ["marked", "skipped", "skipped", "skipped"]);
  const patches = calls.filter((c) => c.method === "PATCH");
  assert.deepEqual(patches.map((c) => c.body), [{ metadata: { manta: { routineId: "r" }, codemodeAgent: { childID: "ses_old", structured: false, kind: "agent" } } }]);
});

// OpenCode 2.6.7 reads the quiet mark as a script worker's: another OpenCode service opening the history mid-turn rewrites it to `closed`,
// and every later message is refused. A task is marked again before it is sent to; nothing else that was closed is reopened.
test("a message to a task OpenCode closed marks it quiet again and is sent; another closed session stays refused", async () => {
  const mark = (childID, extra) => ({ codemodeAgent: { childID, structured: false, ...extra } });
  const refusal = () => new Response('{"message":"Session is closed and read-only"}', { status: 409 });
  let reopened = false;
  const calls = await withV2({
    "GET /api/session/ses_task": { data: SESSION({ id: "ses_task", parentID: "ses_p", metadata: { manta: { routineId: "r" }, ...mark("ses_task", { closed: true }) } }) },
    "GET /api/session/ses_script": { data: SESSION({ id: "ses_script", parentID: "ses_p", metadata: mark("ses_script", { closed: true }) }) },
    "PATCH /api/session/ses_task": () => ((reopened = true), new Response(null, { status: 204 })),
    "POST /api/session/ses_task/prompt": () => (reopened ? new Response("{}", { status: 200, headers: { "content-type": "application/json" } }) : refusal()),
    "POST /api/session/ses_script/prompt": refusal,
  }, async () => {
    await sendPrompt({ sessionId: "ses_task", text: "carry on", delivery: "steer" });
    await assert.rejects(sendPrompt({ sessionId: "ses_script", text: "carry on", delivery: "steer" }), { status: 409 });
  });
  assert.deepEqual(calls.filter((c) => c.method === "PATCH").map((c) => c.body), [{ metadata: { manta: { routineId: "r" }, codemodeAgent: { childID: "ses_task", structured: false, kind: "agent" } } }]);
  const sent = calls.filter((c) => c.method === "POST" && c.path.endsWith("ses_task/prompt"));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].body.id, sent[0].body.id);
});

// #422: a catalogue request opencode never answers. Over the real pooled transport, so the limit is proven to end the request itself.
test("getProviders: a catalogue read opencode never answers ends at its limit with the last good answer, and the next caller starts a new one", async () => {
  const answers = {
    "/api/provider": { data: [{ id: "acme", name: "Acme", activation: "enabled" }] },
    "/api/integration": { data: [] },
    "/api/model": { data: [] },
    "/api/model/default": { data: null },
  };
  let silent = false;
  let asked = 0;
  const server = createServer((req, res) => {
    asked += 1;
    if (silent) return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answers[new URL(req.url, "http://x").pathname]));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const warn = console.warn;
  console.warn = () => {};
  try {
    _setOcTransport(null);
    _setApiBase(`http://127.0.0.1:${server.address().port}`);
    _resetProvidersCacheForTests({ readTimeoutMs: 100 });
    assert.deepEqual((await getProviders()).connected, ["acme"]);
    silent = true;
    invalidateProvidersCache();
    for (let read = 1; read <= 2; read++) {
      asked = 0;
      let timer;
      const got = await Promise.race([getProviders(), new Promise((r) => { timer = setTimeout(r, 2000, "held"); })]);
      clearTimeout(timer);
      assert.deepEqual(got.connected, ["acme"], `read ${read}`);
      assert.equal(asked, 4, `read ${read} asked opencode again`);
    }
  } finally {
    console.warn = warn;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    _resetProvidersCacheForTests();
  }
});

// ---- view.handoff (handoff-thread-1) ----
const HANDOFF_BODY = ["Goal", "Current state", "Decisions (and why)", "Dead ends tried", "Next step", "Open questions"].map((h) => `## ${h}\nx`).join("\n\n");
const marked = (messages) => messages.filter((m) => m.view?.handoff).map((m) => m.info.id);

test("view.handoff: the stored id marks its message on the list and single reads, only with view", async () => {
  const record = U("msg_h", "the handoff");
  const timeline = { "GET /api/session/ses_a": { data: SESSION() }, "GET /api/session/ses_a/message": { data: [U("msg_2", "next"), record], cursor: { next: null } }, "GET /api/session/ses_a/message/msg_h": { data: record } };
  await withV2(timeline, async () => {
    const handoffMessage = { id: "msg_h" };
    assert.deepEqual(marked(await listMessages("ses_a", { view: true, handoffMessage })), ["msg_h"]);
    assert.equal((await getMessage("ses_a", "msg_h", { view: true, handoffMessage })).view.handoff, true);
    assert.deepEqual(marked(await listMessages("ses_a", { handoffMessage })), []);
    assert.deepEqual(marked(await listMessages("ses_a", { view: true })), []);
  });
});

test("view.handoff without a stored id: no message is marked, whatever it looks like, so typed words are never folded", async () => {
  // an older link whose record is gone: nothing proves what part of its first message the user typed
  const handoffMessage = handoffMessageRule({ links: { ses_a: { replaces: "ses_old" } }, records: {} }, "ses_a");
  const cases = {
    "a reply that starts with a heading, below the carried-over divider": `${HANDOFF_BODY}\n\n---\n\n## Requirements\n- keep the old API`,
    "an ordinary reply below the divider": `${HANDOFF_BODY}\n\n---\n\nfix the tests`,
    "words typed below an edited draft": `${HANDOFF_BODY}\n\nand fix the tests too`,
    "a handoff with a divider of its own": `${HANDOFF_BODY}\n\n---\n\nOne more note.`,
    "a text that reads as a handoff": HANDOFF_BODY,
  };
  for (const [name, text] of Object.entries(cases)) {
    await withV2({ "GET /api/session/ses_a": { data: SESSION() }, "GET /api/session/ses_a/message": { data: [U("msg_1", text)], cursor: { next: null } }, "GET /api/session/ses_a/message/msg_1": { data: U("msg_1", text) } }, async () => {
      assert.deepEqual(marked(await listMessages("ses_a", { view: true, handoffMessage })), [], name);
      assert.deepEqual(marked(await listMessages("ses_a", { view: true, handoffMessage, limit: 100 })), [], name);
      assert.equal((await getMessage("ses_a", "msg_1", { view: true, handoffMessage })).view?.handoff, undefined, name);
    });
  }
});
