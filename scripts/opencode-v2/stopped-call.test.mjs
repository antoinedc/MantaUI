// A tool call stopped while it waits for manta-server's restart ends there and sends nothing once the server is back.

import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { loadManta, pluginCtx, restoreFetchAfterEach, sleep } from "./manta-plugin-kit.mjs";

const { tree, imp } = await loadManta("5e4f".repeat(8));
after(() => tree.cleanup());
restoreFetchAfterEach(afterEach);
const pluginDef = (await imp("index.mjs")).default;

test("both copies of a tool: stopped during the wait, nothing is sent afterwards", async () => {
  process.env.MANTA_SERVER_WAIT_MS = "10000";
  const added = [];
  const ctx = pluginCtx();
  ctx.tool.transform = async (cb) => cb({ add: (d) => added.push(d), update() {} });
  await pluginDef.setup(ctx);
  const copies = [added.find((d) => d.name === "tracker_file"), added.find((d) => d.options.codemode)];
  for (const tool of copies) {
    let tries = 0;
    globalThis.fetch = async () => {
      tries++;
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    };
    const stop = new AbortController();
    const call = tool.execute({ title: "x", why: "y" }, { sessionID: "ses_x", messageID: "msg_1", id: "call_1", signal: stop.signal });
    const ended = call.then(() => "answered", () => "stopped");
    await sleep(100);
    const before = tries;
    assert.ok(before >= 1, tool.name);
    stop.abort();
    await Promise.race([ended, sleep(500).then(() => assert.fail(`${tool.name} still waits`))]);
    await sleep(1200);
    assert.equal(tries, before, tool.name);
  }
});
