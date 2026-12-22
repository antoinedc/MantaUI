// What the led-chat shell probes (shell-relay.e2e.mjs, shell-wait.e2e.mjs) share: the manta-server stand-in that says which chats are led,
// and the sandbox running the REAL `manta` plugin against it and a scripted model. Not a test file.

import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The manta-server stand-in: a session id added to `led` is answered as a chat the lead leads. `routes[path](searchParams)` answers anything else a probe needs. */
export async function startLedBox(routes = {}) {
  const led = new Set();
  const box = createServer(async (req, res) => {
    const url = new URL(req.url, "http://box");
    const body = routes[url.pathname]
      ? await routes[url.pathname](url.searchParams)
      : url.pathname === "/api/agents/tool-set"
        ? { keep: led.has(url.searchParams.get("sessionID")) ? ["lead"] : [] }
        : { text: "", ok: true };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => box.listen(0, "127.0.0.1", r));
  return { led, box };
}

/** A sandbox whose model is `mock` and whose manta-server is `box`. `oc` (src/server/opencode.mjs) is pointed at it by `connect`. */
export async function startShellSandbox({ mock, box }) {
  const sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", external_directory: "allow" }, agent: {} },
    plugins: [{ src: PLUGIN_DIR, name: "manta" }],
    env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: `http://127.0.0.1:${box.address().port}`, MANTA_BOX_TOKEN: "ab34".repeat(8) },
  });
  const connect = (oc) => {
    process.env.MANTA_OPENCODE_PASSWORD = sb.password;
    oc._setApiBase(sb.url);
  };
  return { sb, connect };
}
