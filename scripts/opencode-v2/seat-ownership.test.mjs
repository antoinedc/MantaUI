// The manta-claude-max plugin and manta-server together: which account signs the requests of a chat, of its tasks and of a task's
// helpers, when one task has an account of its own. Real exchange, resolver, accounts route and seat assigner; fake logins.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { assignerOver, seat } from "../../src/server/fixtures/twoOrgSeats.mjs";
import { createAccountsRouteHandler } from "../../src/server/accountsRoute.mjs";
import { anthropicRequest, loadClaudeMax } from "./claude-max-kit.mjs";

let exchange;
let seats;
before(async () => {
  const { load } = await loadClaudeMax();
  exchange = await load("exchange");
  seats = await load("seats");
});

/** chat ─┬─ task (seat-3 chosen) ── helper ── deeper;  └─ sib. Seats 1–2 are org-a, 3–4 org-b. */
const PARENTS = { task: "chat", sib: "chat", helper: "task", deeper: "helper" };

async function box({ serverNamesConversations = true } = {}) {
  const b = { seats: { mode: "auto", activeSeatId: "seat-1", seats: [1, 2, 3, 4].map(seat) }, pct: { "seat-1": 5, "seat-2": 20, "seat-3": 30, "seat-4": 40 }, t: 1_000_000, disk: null };
  const svc = assignerOver(b);
  b.marked = [];
  const handle = createAccountsRouteHandler({
    seatAssigner: { ...svc, markLimited: (provider, sid) => b.marked.push(svc.markLimited(provider, sid)) },
    readJson: async (req) => JSON.parse(req.body),
    respondJson: (res, status, body) => Object.assign(res, { status, body }),
  });
  const serve = async (url, init) => {
    const res = {};
    await handle({ method: init.method, body: init.body, headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res, new URL(url));
    if (!serverNamesConversations) delete res.body.conversation;
    return new Response(JSON.stringify(res.body), { status: res.status });
  };
  b.unreadable = new Set();
  const login = (token) => ({ accessToken: token, expiresAt: Number.MAX_SAFE_INTEGER });
  b.sent = []; // the token of every request that left with one
  b.limited = new Set(); // tokens Anthropic answers 429 (a quota reset hours away)
  const answer = (request) => {
    const token = request.headers.get("authorization")?.replace("Bearer ", "") ?? null;
    if (token) b.sent.push(token);
    return token && b.limited.has(token) ? new Response("{}", { status: 429, headers: { "retry-after": "7200" } }) : new Response("{}", { status: token ? 200 : 401 });
  };
  const resolver = seats.createSeatResolver({ fetch: serve, base: () => "http://box", token: () => null, now: () => b.t });
  b.plugin = exchange.createExchange({
    resolver,
    credentials: {
      readSeat: (_provider, file) => (b.unreadable.has(file) ? null : login(`seat-${file.split("/")[2]}`)),
      readLive: () => login("live-login"),
      invalidate() {},
      hasSeats: () => true,
    },
    parentOf: async (sid) => PARENTS[sid] ?? null,
    send: async (request) => answer(request),
    env: { ANTHROPIC_CLI_VERSION: "2.1.300" },
    sleep: async () => {},
  });
  /** One model request of a session, through both hooks: who signed what Anthropic finally answered, and the status seen. */
  b.ask = async (sessionID) => {
    const before = b.sent.length;
    const event = { request: anthropicRequest({ authorization: "Bearer opencode-own" }), sessionID };
    await b.plugin.onRequest(event);
    const out = { request: event.request, response: answer(event.request) };
    await b.plugin.onResponse(out);
    return { tokens: b.sent.slice(before), status: out.response.status };
  };
  b.who = async (sessionID) => (await b.ask(sessionID)).tokens.join(",");
  b.change = async (fn) => {
    fn();
    await svc.refreshSeatTable();
  };
  b.svc = svc;
  assert.equal(await b.who("chat"), "seat-1");
  assert.deepEqual(await svc.chooseForTask("task", { provider: "claude", seatId: "seat-3" }), { ok: true });
  return b;
}

const EXPECTED = { chat: "seat-1", sib: "seat-1", task: "seat-3", helper: "seat-3", deeper: "seat-3" };
const ORDERS = [["task", "chat", "sib", "helper", "deeper"], ["chat", "sib", "task", "helper", "deeper"], ["helper", "deeper", "chat", "task", "sib"]];

test("chat, task, sibling and helpers interleaved: each stays on its own account, whoever asks first", async () => {
  const b = await box();
  for (let round = 0; round < 9; round++) {
    for (const sid of ORDERS[round % ORDERS.length]) assert.equal(await b.who(sid), EXPECTED[sid], `${sid}, round ${round}`);
    b.t += 11_000; // the plugin's 30 s cache expires for some and not others
  }
});

test("after a limit the whole conversation asks again and only one seat is marked; the chat is untouched", async () => {
  const b = await box();
  for (const sid of ["task", "helper", "deeper", "chat"]) await b.ask(sid);
  b.limited.add("seat-3");
  assert.deepEqual((await b.ask("task")).tokens, ["seat-3", "seat-4"], "resent on the other seat of the organisation");
  assert.equal(await b.who("helper"), "seat-4");
  assert.equal(await b.who("deeper"), "seat-4");
  assert.deepEqual(b.marked, ["seat-3"]);
  assert.equal(await b.who("chat"), "seat-1");
});

test("a new plugin with a server that names no conversation caches a helper under its parent, as before", async () => {
  const b = await box({ serverNamesConversations: false });
  assert.equal(await b.who("sib"), "seat-1", "its parent's cached answer");
  assert.equal(await b.who("task"), "seat-1", "so is the task's: today's behaviour, for as long as the older server runs");
});

const DEAD = {
  "the chosen sign-in is dead": (b) => (b.seats.seats[2].usable = b.seats.seats[3].usable = false),
  "a third organisation is available": (b) => {
    b.seats.seats[2].usable = b.seats.seats[3].usable = false;
    b.seats.seats.push({ ...seat(5), accountId: "acct-c", orgId: "org-c" });
  },
  "the chosen account was removed": (b) => (b.seats.seats = b.seats.seats.slice(0, 2)),
  "only one other seat is left": (b) => (b.seats.seats = b.seats.seats.slice(0, 1)),
  "no seat is left": (b) => (b.seats.seats = []),
  "the chosen seats' files can't be read": (b) => ["/d/3/credentials.json", "/d/4/credentials.json"].forEach((f) => b.unreadable.add(f)),
};

for (const [name, kill] of Object.entries(DEAD)) {
  test(`${name}: the task and its helpers send nothing on another account, and work again once it is back`, async () => {
    const b = await box();
    for (const sid of ["task", "helper", "deeper"]) assert.equal(await b.who(sid), "seat-3");
    const original = structuredClone(b.seats.seats);
    await b.change(() => kill(b));
    for (const wait of [1_000, 60_000]) {
      b.t += wait; // with the plugin's answer still cached, then asked again
      for (const sid of ["task", "helper", "deeper"]) {
        const out = await b.ask(sid);
        const elsewhere = out.tokens.filter((t) => t !== "seat-3" && t !== "seat-4");
        assert.deepEqual(elsewhere, [], `${sid} after ${wait} ms`);
      }
    }
    b.t += 60_000;
    assert.deepEqual(await b.ask("task"), { tokens: [], status: 401 });
    await b.change(() => {
      b.seats.seats = original;
      b.unreadable.clear();
    });
    for (const sid of ["task", "helper", "deeper"]) assert.equal(await b.who(sid), "seat-3");
  });
}

test("a Codex conversation held to an account that can't serve is not sent on the single login, by HTTP or WebSocket", async () => {
  const plugin = exchange.createExchange({
    resolver: seats.createSeatResolver({ fetch: async () => new Response(JSON.stringify({ seatId: null, live: true, reason: "no-usable-seat", held: true, conversation: "task" })), base: () => "http://box", token: () => null }),
    credentials: { readSeat: () => null, readLive: () => null, invalidate() {}, hasSeats: () => true },
    parentOf: async () => null,
    send: async () => assert.fail("nothing may be resent"),
    env: {},
  });
  const event = { request: new Request("https://chatgpt.com/backend-api/codex/responses", { method: "POST", headers: { authorization: "Bearer opencode-own" }, body: "{}" }), sessionID: "task" };
  await plugin.onRequest(event);
  assert.equal(event.request.headers.get("authorization"), null);
  const socket = { url: "wss://chatgpt.com/backend-api/codex/responses", sessionID: "task", headers: { authorization: "Bearer opencode-own", "ChatGPT-Account-Id": "own", "x-other": "kept" } };
  await plugin.onWsHandshake(socket);
  assert.deepEqual(socket.headers, { "x-other": "kept" });
});

test("a lookup in flight while its conversation is forgotten is not cached: the next request asks again", async () => {
  const waiting = [];
  const resolver = seats.createSeatResolver({ fetch: () => new Promise((done) => waiting.push(done)), base: () => "http://box", token: () => null });
  const ids = (sessionID) => ({ sessionID, parentSessionID: "task" });
  const reply = (seatId) => waiting.shift()(new Response(JSON.stringify({ seatId, live: false, conversation: "task" })));
  const old = resolver.seatFor("claude", ids("helper"));
  resolver.forget("claude", { sessionID: "task", parentSessionID: "chat" }, "task");
  reply("seat-3");
  await old;
  const next = resolver.seatFor("claude", ids("helper"));
  assert.equal(waiting.length, 1, "asked again");
  reply("seat-4");
  assert.equal((await next).result.seatId, "seat-4");
});

test("a held seat that becomes the live login while being refreshed signs with the live login, not refused", async () => {
  const soon = Date.now() + 1_000;
  const answers = { resolve: { seatId: "s3", live: false, credentialFile: "f", held: true, conversation: "task" }, refresh: { seatId: "s3", live: true } };
  const plugin = exchange.createExchange({
    resolver: seats.createSeatResolver({ fetch: async (url) => new Response(JSON.stringify(answers[new URL(url).pathname.split("/").pop()])), base: () => "http://box", token: () => null }),
    credentials: { readSeat: () => ({ accessToken: "seat-3", expiresAt: soon }), readLive: () => ({ accessToken: "live-login", expiresAt: Number.MAX_SAFE_INTEGER }), invalidate() {}, hasSeats: () => true },
    parentOf: async () => null,
    env: { ANTHROPIC_CLI_VERSION: "2.1.300" },
  });
  const event = { request: anthropicRequest({ authorization: "Bearer opencode-own" }), sessionID: "task" };
  await plugin.onRequest(event);
  assert.equal(event.request.headers.get("authorization"), "Bearer live-login");
});
