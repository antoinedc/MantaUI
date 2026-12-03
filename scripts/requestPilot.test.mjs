// Installed-layout smoke: only the shipped native-Node helper and its imports,
// no node_modules, no npm/build, no live server/registry/provider state.
import "./request-pilot/fixture.test.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, cp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { createRequestDelivery } from "../src/server/requests/delivery.mjs";
import { createFixtureController } from "../src/server/requests/fixture.mjs";
import { createRequestDeliveryRoutes } from "../src/server/requests/deliveryRoutes.mjs";

test("candidate helper prepare runs from its installed path without npm and rejects noninteractive activation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-installed-")), installed = join(root, "installed"), home = join(root, "state");
  const files = ["scripts/request-pilot.mjs", "scripts/request-pilot", "src/server/requests", "src/shared/paths.mjs", "src/shared/forge.mjs", "src/server/knowledge/identity.mjs"];
  for (const file of files) { await mkdir(dirname(join(installed, file)), { recursive: true }); await cp(new URL(`../${file}`, import.meta.url), join(installed, file), { recursive: true }); }
  await mkdir(join(home, ".manta"), { recursive: true });
  const token = "ab".repeat(16);
  await writeFile(join(home, ".manta", "auth.json"), JSON.stringify({ box_token: token }), { mode: 0o600 });
  const store = createRequestStore({ path: join(home, ".manta", "requests", "state.sqlite") });
  const delivery = createRequestDelivery({ store, path: join(home, ".manta", "requests", "state.sqlite") });
  const fixture = createFixtureController({ store, delivery, root: join(root, "runner"), projectsRoot: join(root, "projects"), registerProject: async () => ({ slug: "pilot-1234567890" }) });
  const route = createRequestDeliveryRoutes({ delivery, fixture, readJson: async (req) => { let text = ""; for await (const chunk of req) text += chunk; return JSON.parse(text); } });
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    if (!await route(req, res, new URL(req.url, "http://127.0.0.1"))) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); delivery.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const env = { ...process.env, MANTA_STATE_HOME: home, MANTA_MOBILE_PORT: String(server.address().port) };
  const { stdout } = await promisify(execFile)(process.execPath, [join(installed, "scripts", "request-pilot.mjs"), "prepare"], { env, timeout: 5000 });
  const descriptor = JSON.parse(stdout);
  assert.equal(descriptor.environment, "test");
  assert.equal(descriptor.projectSlug, "pilot-1234567890");
  await assert.rejects(promisify(execFile)(process.execPath, [join(installed, "scripts", "request-pilot.mjs"), "run", "--target", descriptor.targetId], { env, timeout: 5000 }), /interactive terminal/);
});
