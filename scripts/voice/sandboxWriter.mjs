// The writer of `answer-eval.mjs --sandbox`: a throwaway OpenCode on this checkout's Claude plugin, so a change to the plugin is tried
// without touching the box's OpenCode. It gets a copy of the Claude sign-in holding the access token only (never the refresh token),
// readable by this user only, in a temporary folder deleted at the end, on failure and on Ctrl+C. Nothing of it is printed.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as oc from "../../src/server/opencode.mjs";
import { startFakeMantaServer } from "../opencode-v2/fake-manta-server.mjs";
import { ensureBinary } from "../opencode-v2/fetch-binary.mjs";
import { createCleanupGuard, liveCredentialsPath, stripToAccessOnly } from "../opencode-v2/live-creds.mjs";
import { startSandbox } from "../opencode-v2/sandbox.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const MODELS_WAIT_MS = 30_000;

function accessOnlyLogin() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(liveCredentialsPath(), "utf8"));
  } catch (e) {
    // a parse error quotes the file: only its code is said
    throw new Error(`couldn't read the Claude sign-in file (${e?.code ?? e?.name})`);
  }
  return stripToAccessOnly(parsed);
}

/** Where a test sends the sandbox's model calls instead of Anthropic. This machine only: the call carries the sign-in's token. */
function testUpstream() {
  const url = process.env.MANTA_EVAL_UPSTREAM;
  if (!url) return undefined;
  if (new URL(url).hostname !== "127.0.0.1") throw new Error("MANTA_EVAL_UPSTREAM must be on 127.0.0.1");
  return { provider: { anthropic: { options: { baseURL: url } } } };
}

/**
 * Starts the sandbox and points this process's OpenCode client at it.
 * @param {{ providerID: string, modelID: string }} model  the writer; the sandbox only has the Claude sign-in
 * @returns `generate(a)`, `sent()` (the model and effort of each request since the last call, as it left OpenCode), `stop()`
 */
export async function startSandboxWriter(model) {
  if (model.providerID !== "anthropic") throw new Error(`--sandbox only has the Claude sign-in; the Summary model is on ${model.providerID}`);
  const login = accessOnlyLogin();
  const config = testUpstream();
  const binary = await ensureBinary({ log: (m) => console.error(`[sandbox] ${m}`) });
  const guard = createCleanupGuard();
  process.on("SIGHUP", () => process.exit(129));
  const token = randomBytes(16).toString("hex");
  // the plugin asks the box which account to use: this one answers "the sign-in" and can never refresh a token
  const fake = await startFakeMantaServer({
    token,
    handle: (r) =>
      r.pathname === "/api/accounts/resolve" ? { status: 200, body: { seatId: null, live: true } }
      : r.pathname === "/api/accounts/refresh" ? { status: 500, body: { error: "not from a sandbox" } }
      : undefined,
  });
  let root = "";
  let sandbox;
  try {
    sandbox = await startSandbox({
      binary,
      config,
      plugins: [
        { src: at("../../docs/opencode-plugins-v2/manta-claude-max"), name: "manta-claude-max" },
        { src: at("../opencode-v2/harness-capture-plugin.ts"), name: "zz-capture.ts" }, // loaded last: it sees the request as sent
      ],
      files: [{ path: "home/.claude/.credentials.json", content: JSON.stringify(login) }],
      env: { MANTA_SERVER_URL: fake.url, MANTA_ACCOUNTS_SERVER: fake.url, MANTA_BOX_TOKEN: token, MANTA_CAPTURE_FILE: "../capture.jsonl" },
      onRoot: (r) => guard.add((root = r)),
    });
  } catch (e) {
    await fake.stop();
    guard.run();
    throw e;
  }
  const home = join(root, "home");
  process.env.MANTA_OPENCODE_PASSWORD = sandbox.password;
  oc._setApiBase(sandbox.url);
  const stop = async () => {
    await sandbox.stop();
    await fake.stop();
    guard.run();
  };

  // the server answers before its plugins have listed their models
  for (const until = Date.now() + MODELS_WAIT_MS; ; await new Promise((r) => setTimeout(r, 250))) {
    oc.invalidateProvidersCache(); // an empty list is otherwise kept for a while
    const models = await oc.listModels({}, { strict: false });
    if (models.some((m) => m.providerID === model.providerID && m.id === model.modelID)) break;
    if (Date.now() > until) {
      await stop();
      throw new Error(`the sandbox doesn't list ${model.providerID}/${model.modelID}`);
    }
  }

  let read = 0;
  return {
    stop,
    /** As the box writes it, but in the sandbox's home: "~" is where the throwaway conversation is opened, and this user's home has settings of its own. */
    async generate(a) {
      const real = process.env.HOME;
      process.env.HOME = home;
      try {
        return await oc.generateTextStrict(a);
      } finally {
        process.env.HOME = real;
      }
    },
    sent() {
      let lines = [];
      try {
        lines = readFileSync(join(sandbox.projectDir, "../capture.jsonl"), "utf8").split("\n").filter(Boolean);
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
      }
      const requests = lines.slice(read).map((l) => JSON.parse(l)).filter((r) => r.t === "request");
      read = lines.length;
      return requests.map((r) => `${r.body?.model ?? "no model"} at ${r.body?.output_config?.effort ?? "no"} effort`);
    },
  };
}
