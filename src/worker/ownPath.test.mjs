import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orderPath, ownPath } from "./index.mjs";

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

for (const [box, first, wins] of [
  ["has the personal folders", [".local/bin", "bin"], "personal"],
  ["has neither", [], "system"],
]) {
  test(`the box's PATH ${box}: a personal script named as a system program ${wins === "personal" ? "wins" : "loses"}, one of its own is found`, (t) => {
    const home = mkdtempSync(join(tmpdir(), "manta-order-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    for (const name of ["id", "mk-only-personal"]) writeFileSync(join(home, ".local/bin", name), "#!/bin/sh\necho personal\n", { mode: 0o755 });
    const PATH = orderPath(`${home}/.local/bin:${home}/bin:/usr/bin:/bin`, home, first);
    const run = (command) => execFileSync("/bin/sh", ["-c", command], { env: { PATH }, encoding: "utf8" }).trim();
    assert.equal(run("id") === "personal" ? "personal" : "system", wins);
    assert.equal(run("mk-only-personal"), "personal");
  });
}
