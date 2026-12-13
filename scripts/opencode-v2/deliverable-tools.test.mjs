import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";
import { loadV1Tools } from "./v1-tools.mjs";

test("both file/page tool twins transmit the actual message and call identity, never request labels", async (t) => {
  process.env.MANTA_SERVER_URL = "http://manta.test";
  process.env.MANTA_BOX_TOKEN = "tool-test-token";
  const tree = await transpileTree("docs/opencode-plugins-v2/manta");
  const v1 = await loadV1Tools();
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ row: { name: "file.html", expiresAt: null }, url: "https://box.example/pages/preview" }));
  };
  t.after(async () => { globalThis.fetch = original; await tree.cleanup(); await v1.cleanup(); });
  const context = { sessionID: "ses_one", messageID: "msg_one", callID: "call_one" };
  for (const [file, name, args] of [["send-file", "send_file", { path: "/synthetic/file.html", ttlHours: 24 }], ["serve-page", "serve_page", { subdomain: "preview", filePath: "/synthetic/file.html", ttlHours: 24 }]]) {
    const mod = await import(pathToFileURL(join(tree.dir, "tools", `${file}.mjs`)).href);
    const tool = mod.tools.find((entry) => entry.name === name);
    await tool.execute(args, context);
    const v2Body = calls.at(-1);
    // The V1 loader's inventory exposes the same execute surface.
    await v1.tools[name].execute(args, context);
    assert.deepEqual(calls.at(-1), v2Body);
    assert.equal(v2Body.messageID, "msg_one");
    assert.equal(v2Body.callID, "call_one");
    assert.equal(Object.hasOwn(v2Body, "request"), false);
    assert.equal(Object.hasOwn(v2Body, "requestId"), false);
  }
});
