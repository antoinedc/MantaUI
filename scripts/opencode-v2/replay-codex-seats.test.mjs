import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { replaySeatStates, startReplaySeats } from "../agents/replay-codex-seats.mjs";
import { transpileTree } from "./ts-loader.mjs";
import ts from "typescript";

const store = { providers: { codex: { mode: "manual", activeSeatId: "seat-b", accounts: [{ id: "account-a", orgId: "org-a", seats: [
  { id: "seat-a", credentialDir: "/test/seats/a", status: "ok" },
  { id: "seat-b", credentialDir: "/test/seats/b", status: "ok" },
] }] } } };
const readSeat = () => ({ accessToken: "secret-not-exported", accountId: "account-a", expiresAt: Date.now() + 3_600_000 });

test("placement snapshot contains expiry only, excluding tokens and unusable seats", () => {
  const states = replaySeatStates(store, readSeat);
  assert.equal(JSON.stringify(states).includes("secret-not-exported"), false);
  assert.equal(states.seats[0].usable, true);
  for (const credential of [null, { expiresAt: Date.now() + 1_000, accountId: "a" }, { expiresAt: Date.now() + 3_600_000 }]) {
    assert.equal(replaySeatStates(store, () => credential).seats[0].usable, false);
  }
});

test("normal Manta resolver respects the existing manual seat, without refresh/settings writes", async () => {
  const stateHome = await mkdtemp(join(tmpdir(), "replay-seat-test-"));
  let service;
  try {
    await mkdir(join(stateHome, ".manta"));
    await writeFile(join(stateHome, ".manta/accounts.json"), JSON.stringify(store));
    service = await startReplaySeats({ stateHome, readSeat, token: "fake-local-bearer" });
    const request = (path, method = "GET") => fetch(service.url + path, { method, headers: { authorization: "Bearer fake-local-bearer" } });
    const response = await request("/api/accounts/resolve?provider=codex&sessionID=synthetic-case&model=gpt-6.1-sol");
    assert.equal(response.status, 200);
    const chosen = await response.json();
    assert.equal(chosen.seatId, "seat-b");
    assert.equal(chosen.live, false);
    assert.equal(chosen.credentialFile, "/test/seats/b/auth.json");
    assert.equal(JSON.stringify(chosen).includes("secret-not-exported"), false);
    for (const [path, method] of [["/api/accounts/refresh", "POST"], ["/api/accounts/limit", "POST"], ["/api/accounts/resolve?provider=claude&sessionID=s&model=gpt-6.1-sol", "GET"]]) {
      assert.equal((await request(path, method)).status, 403);
    }
    const { readFile, readdir } = await import("node:fs/promises");
    assert.equal(await readFile(join(stateHome, ".manta/accounts.json"), "utf8"), JSON.stringify(store));
    assert.deepEqual(await readdir(join(stateHome, ".manta")), ["accounts.json"]);
  } finally { await service?.stop(); await rm(stateHome, { recursive: true, force: true }); }
});

test("recording plugin resolves and signs an actual subscription request using production seat helpers", async () => {
  const home = await mkdtemp(join(tmpdir(), "replay-signing-test-"));
  let service, tree;
  const env = ["MANTA_STATE_HOME", "MANTA_ACCOUNTS_SERVER", "MANTA_BOX_TOKEN", "OPENAI_REPLAY_RECORDING"];
  const previous = env.map((k) => process.env[k]);
  try {
    const dir = join(home, ".manta-secrets/accounts/codex/seat-b");
    await mkdir(dir, { recursive: true }); await mkdir(join(home, ".manta"));
    await writeFile(join(dir, "auth.json"), JSON.stringify({ openai: { type: "oauth", access: "synthetic-seat-access", accountId: "synthetic-account", expires: Date.now() + 3_600_000 } }));
    const fixture = structuredClone(store);
    fixture.providers.codex.accounts[0].seats = [{ id: "seat-b", credentialDir: dir, status: "ok" }];
    await writeFile(join(home, ".manta/accounts.json"), JSON.stringify(fixture));
    service = await startReplaySeats({ stateHome: home, readSeat, token: "fake-bearer" });
    process.env.MANTA_STATE_HOME = home; process.env.MANTA_ACCOUNTS_SERVER = service.url;
    process.env.MANTA_BOX_TOKEN = "fake-bearer"; process.env.OPENAI_REPLAY_RECORDING = join(home, "transport.jsonl");
    const { readFile } = await import("node:fs/promises");
    const sourceDir = new URL("../../docs/opencode-plugins-v2/manta-claude-max/lib/", import.meta.url).pathname;
    tree = await transpileTree(sourceDir, { files: ["creds.ts", "seats.ts", "codex.ts"].map((s) => join(sourceDir, s)) });
    let source = await readFile(new URL("../agents/recording-openai-plugin.ts", import.meta.url), "utf8");
    source = source.replace('import { Plugin } from "@opencode/plugin";', "const Plugin = { define: (p) => p };")
      .replace('"./proactive-openai.mjs"', JSON.stringify(new URL("../agents/proactive-openai.mjs", import.meta.url).href));
    for (const name of ["creds", "seats", "codex"]) source = source.replace(`"./seat-lib/${name}.ts"`, JSON.stringify(new URL(`${name}.mjs`, `file://${tree.dir}/`).href));
    await writeFile(join(home, "plugin.mjs"), ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
    const plugin = (await import(join(home, "plugin.mjs"))).default;
    const hooks = [];
    await plugin.setup({ session: { hook: async (name, callback, options) => hooks.push({ name, callback, options }) } });
    const request = new Request("https://chatgpt.com/backend-api/codex/responses", { method: "POST", headers: { authorization: "Bearer placeholder" }, body: '{"model":"gpt-6.1-sol"}' });
    const event = { request, sessionID: "synthetic-case" };
    await hooks.find((h) => h.name === "http.request" && h.options.providerID === "openai").callback(event);
    assert.equal(event.request.headers.get("authorization"), "Bearer synthetic-seat-access");
    assert.equal(event.request.headers.get("ChatGPT-Account-Id"), "synthetic-account");
    assert.equal(event.request.url, request.url);
    assert.equal(await event.request.text(), '{"model":"gpt-6.1-sol"}');
    const evidence = await readFile(process.env.OPENAI_REPLAY_RECORDING, "utf8");
    assert.ok(evidence.includes('"auth":"codex-subscription"'));
    assert.equal(evidence.includes("synthetic-seat-access"), false);
  } finally {
    env.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
    await service?.stop(); await tree?.cleanup(); await rm(home, { recursive: true, force: true });
  }
});
