// A server whose name server is the metadata address (Google Cloud and Oracle without a local resolver): what `start` opens to a task.
//   npm run test:file -- docs/reviews/evidence/own-servers-2026-12-25-tasks/review/resolver-opens-metadata.probe.mjs
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkspaces } from "../../../../../scripts/worker/server/workspace.mjs";
test("the metadata address is not opened to a task", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "manta-res-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = Object.fromEntries(["state", "releases", "units", "run"].map((n) => [n, join(root, n)]));
  paths.rootHome = root;
  for (const d of [join(paths.state, "workspaces"), join(paths.state, "homes"), join(paths.releases, "r1"), paths.units, paths.run]) mkdirSync(d, { recursive: true });
  symlinkSync(join(paths.releases, "r1"), join(paths.releases, "current"));
  writeFileSync(join(paths.state, "config.json"), '{"proxyPort":8790}');
  writeFileSync(join(paths.run, "walls-ok"), "ok");
  writeFileSync(join(root, "resolv.conf"), "nameserver 169.254.169.254\n");
  writeFileSync(join(paths.state, "workspaces", "a.json"), JSON.stringify({ name: "a", state: "made", image: "p", release: join(paths.releases, "r1"), port: 8800, placeholder: "x", limitMs: 60000, keepMs: 5000, expiresAt: Date.now() + 60000 }));
  const ws = createWorkspaces({ paths, run: async (c) => (c === "getent" ? { status: 2 } : { status: c === "pgrep" ? 1 : 0, stdout: "0" }), lock: async (_n, f) => f(), resolveHost: async () => [{ address: "203.0.113.7" }], resolvConf: join(root, "resolv.conf") });
  await ws.call(["start", "a"], async () => JSON.stringify({ url: "https://box.example", code: "c".repeat(43), kind: "byo", workerId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }));
  const allow = /^IPAddressAllow=.*$/m.exec(readFileSync(join(paths.units, "manta-ws@a.service.d", "workspace.conf"), "utf8"))[0];
  console.log(allow);
  assert.doesNotMatch(allow, /169\.254\.169\.254/);
});
