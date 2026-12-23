// The file tools stay in the chat's project (fix design 2026-12-22 brief 4): before `edit`, `write` or `patch` runs, the plugin's
// `execute.before` asks the box and fails the call with the box's sentence. No answer means refused. Pure: a fake box, no opencode binary.

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { loadManta, pluginCtx, restoreFetchAfterEach, sleep } from "./manta-plugin-kit.mjs";

const { tree, imp } = await loadManta("5e4f".repeat(8));
after(() => tree.cleanup());
restoreFetchAfterEach(afterEach);
const pluginDef = (await imp("index.mjs")).default;
const { createFileGuard, FILE_GUARD_TIMEOUT_MS } = await imp("lib/fileGuard.mjs");
const { WEB_GUARD_TIMEOUT_MS } = await imp("lib/webGuard.mjs");
const REFUSAL = "This chat works on own only, so nothing was written in other.";
const PATCH = "*** Begin Patch\n*** Add File: a/new.txt\n+x\n*** Update File: b.txt\n*** Move to: c/d.txt\n@@\n-x\n+y\n*** Delete File: ../e.txt\n*** End Patch";

async function plugin(box, { events } = {}) {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path !== "/api/agent/write-check") return new Response('{"text":""}');
    asked.push(JSON.parse(init.body));
    return box(init);
  };
  const ctx = pluginCtx();
  if (events) ctx.event.subscribe = events;
  const before = [];
  ctx.tool.hook = async (name, fn) => void (name === "execute.before" && before.push(fn));
  await pluginDef.setup(ctx);
  const call = async (tool, input) => {
    for (const fn of before) await fn({ tool, sessionID: "ses_x", messageID: "msg_1", id: "call_1", input });
  };
  return { asked, call };
}
const answer = (refuse) => () => new Response(JSON.stringify({ refuse }));

describe("the file write guard", () => {
  test("every file of an edit, a write and a patch is asked about", async () => {
    const p = await plugin(answer(null));
    await p.call("edit", { path: "/r/a.txt", oldString: "a", newString: "b" });
    await p.call("write", { path: "b.txt", content: "" });
    await p.call("patch", { patchText: PATCH });
    await p.call("apply_patch", { patchText: PATCH });
    assert.deepEqual(p.asked.map((a) => a.paths), [["/r/a.txt"], ["b.txt"], ["a/new.txt", "b.txt", "c/d.txt", "../e.txt"], ["a/new.txt", "b.txt", "c/d.txt", "../e.txt"]]);
    assert.equal(p.asked[0].sessionID, "ses_x");
  });

  test("an indented header and CRLF lines are read as opencode reads them", async () => {
    const p = await plugin(answer(null));
    await p.call("patch", { patchText: "*** Begin Patch\r\n  *** Add File:   /other/a \r\n+x\r\n\t*** Delete File: /other/b\r\n*** End Patch\r\n" });
    assert.deepEqual(p.asked[0].paths, ["/other/a", "/other/b"]);
  });

  test("the box's refusal fails the call in its words", async () => {
    const p = await plugin(answer(REFUSAL));
    await assert.rejects(p.call("write", { path: "/other/a", content: "" }), { message: REFUSAL });
    await assert.rejects(p.call("patch", { patchText: PATCH }), { message: REFUSAL });
  });

  test("no verdict means nothing is written: an error, an older server, nonsense", async () => {
    for (const box of [() => new Response("{}", { status: 404 }), () => new Response("{}", { status: 500 }), () => new Response("nonsense"), () => new Response("{}")]) {
      const p = await plugin(box);
      await assert.rejects(p.call("edit", { path: "a" }), { message: /couldn't check which project/ });
    }
  });

  test("a server that is restarting is waited for: refused, then dropped, then back after a few seconds, and the edit goes through", async () => {
    const probe = createServer();
    await new Promise((r) => probe.listen(0, "127.0.0.1", r));
    const { port } = probe.address();
    await new Promise((r) => probe.close(r));
    let requests = 0;
    const server = createServer((req, res) => {
      if (++requests === 1) return req.socket.destroy();
      res.end(JSON.stringify({ refuse: null }));
    });
    const up = setTimeout(() => server.listen(port, "127.0.0.1"), 3000);
    const before = process.env.MANTA_SERVER_URL;
    process.env.MANTA_SERVER_URL = `http://127.0.0.1:${port}`;
    try {
      const guard = createFileGuard({ fetch });
      await guard.beforeExecute({ tool: "edit", sessionID: "ses_x", input: { path: "a.txt" } });
      assert.equal(requests, 2);
    } finally {
      process.env.MANTA_SERVER_URL = before;
      clearTimeout(up);
      server.closeAllConnections();
      server.close();
    }
  });

  test("a server that is shutting down is waited for: 503, then refused, then back, and the edit goes through", async () => {
    const replies = [
      () => new Response("{}", { status: 503 }),
      () => {
        throw new TypeError("fetch failed");
      },
      answer(null),
    ];
    let asked = 0;
    const guard = createFileGuard({ fetch: async () => replies[asked++](), retryMs: 5 });
    await guard.beforeExecute({ tool: "edit", sessionID: "ses_x", input: { path: "a.txt" } });
    assert.equal(asked, 3);
  });

  test("an interrupt ends the wait of its own chat only", async () => {
    let up = false;
    const guard = createFileGuard({
      fetch: async () => {
        if (!up) throw new TypeError("fetch failed");
        return answer(null)();
      },
      retryMs: 5,
      log: () => {},
    });
    const write = (sessionID) => guard.beforeExecute({ tool: "write", sessionID, input: { path: "a" } });
    const stopped = assert.rejects(write("ses_a"), { message: /couldn't check which project/ });
    const other = write("ses_b");
    guard.onEvent({ type: "session.execution.interrupted", data: { sessionID: "ses_a" } });
    await stopped;
    up = true;
    await other;
  });

  test("the wait outlasts a restart (35 s was the longest seen) and the web guard's, and still ends in a refusal", async () => {
    assert.ok(FILE_GUARD_TIMEOUT_MS > 35_200 && FILE_GUARD_TIMEOUT_MS >= WEB_GUARD_TIMEOUT_MS);
    const down = async () => {
      throw new TypeError("fetch failed");
    };
    const silent = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    for (const fetch of [down, silent]) {
      const guard = createFileGuard({ fetch, timeoutMs: 100, retryMs: 10, log: () => {} });
      // silent's only timer is AbortSignal.timeout's, which doesn't keep Node alive
      const alive = setTimeout(() => {}, 5000);
      await assert.rejects(guard.beforeExecute({ tool: "edit", sessionID: "ses_x", input: { path: "a" } }), { message: /couldn't check which project/ });
      clearTimeout(alive);
    }
  });

  test("an aborted tool call stops asking", async () => {
    let interrupt;
    const interrupted = new Promise((r) => (interrupt = r));
    // opencode hands a reader only the types it asked for
    const events = ({ types } = {}) =>
      (async function* () {
        await interrupted;
        const event = { type: "session.execution.interrupted", data: { sessionID: "ses_x" } };
        if (!types || types.includes(event.type)) yield event;
      })();
    const p = await plugin(
      () => {
        throw new TypeError("fetch failed");
      },
      { events },
    );
    const call = assert.rejects(p.call("edit", { path: "a" }), { message: /couldn't check which project/ });
    await sleep(20);
    interrupt();
    const from = Date.now();
    await call;
    assert.ok(Date.now() - from < 5000, "the interrupt ended the wait, not the time limit");
    const asked = p.asked.length;
    await sleep(1200);
    assert.equal(p.asked.length, asked);
  });

  test("a write whose file can't be told is refused; other tools never ask", async () => {
    const p = await plugin(answer(REFUSAL));
    await assert.rejects(p.call("write", { content: "x" }), { message: /couldn't tell which file/ });
    await assert.rejects(p.call("patch", { patchText: "nothing" }), { message: /couldn't tell which file/ });
    await p.call("read", { path: "/other/a" });
    await p.call("shell", { command: "ls" });
    assert.equal(p.asked.length, 0);
  });
});
