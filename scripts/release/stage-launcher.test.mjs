import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageLauncher } from "./stage-launcher.mjs";

test("the launcher is built static for the box's architecture, where the box installs it from", async (t) => {
  const stage = await mkdtemp(join(tmpdir(), "launcher-"));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const calls = [];
  await stageLauncher(stage, "arm64", { sourceDir: "/src/launcher", exec: async (cmd, args, opts) => calls.push({ cmd, args, ...opts }) });
  assert.equal(calls[0].cwd, "/src/launcher");
  assert.equal(calls[0].args[calls[0].args.indexOf("-o") + 1], join(stage, "vendor", "opencode", "manta-lock"));
  assert.deepEqual([calls[0].env.CGO_ENABLED, calls[0].env.GOOS, calls[0].env.GOARCH], ["0", "linux", "arm64"]);
});

test("a mac build has no launcher", async () => {
  await assert.rejects(stageLauncher("/nowhere", "darwin-arm64", { sourceDir: "." }), /no launcher/);
});
