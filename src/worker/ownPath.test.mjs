import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownPath } from "./index.mjs";

test("a personal script named git: the task's PATH runs it, the daemon's own calls don't", (t) => {
  const home = mkdtempSync(join(tmpdir(), "manta-path-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const folder of [".local/bin", "bin"]) {
    mkdirSync(join(home, folder), { recursive: true });
    writeFileSync(join(home, folder, "git"), "#!/bin/sh\necho personal\n");
    chmodSync(join(home, folder, "git"), 0o755);
  }
  const env = { PATH: `${home}/.local/bin:${home}/bin:/usr/local/bin:/usr/bin:/bin` };
  const taskPath = ownPath(env, home);
  const git = (PATH) => execFileSync("git", ["--version"], { env: { PATH }, encoding: "utf8" }).trim();
  assert.equal(git(taskPath), "personal");
  assert.match(git(env.PATH), /^git version /);
});
