import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installPack } from "./pack.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const entry = (path, content) => ({ path, sha256: sha(content), bytes: Buffer.byteLength(content) });
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "manta-worker-pack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home);
  const contents = new Map();
  const fetched = [];
  const fetchFile = async (s) => (fetched.push(s), Buffer.from(contents.get(s) ?? "?"));
  const install = (files) => installPack({ files, home, fetchFile });
  const add = (path, content) => (contents.set(sha(content), content), entry(path, content));
  return { root, home, contents, fetched, install, add };
}

test("installs files by hash under the three allowed folders", async (t) => {
  const { home, install, add } = setup(t);
  await install([add(".config/opencode/AGENTS.md", "a"), add(".agents/skills/x/SKILL.md", "b"), add(".manta/agents/dev/brief.md", "c")]);
  assert.equal(readFileSync(join(home, ".config/opencode/AGENTS.md"), "utf8"), "a");
  assert.equal(readFileSync(join(home, ".agents/skills/x/SKILL.md"), "utf8"), "b");
  assert.equal(readFileSync(join(home, ".manta/agents/dev/brief.md"), "utf8"), "c");
  // again (a restarted daemon prepares twice)
  await install([add(".agents/skills/x/SKILL.md", "b")]);
});

test("refuses every path outside the allowed folders, and '..', before writing anything", async (t) => {
  const { home, fetched, install, add } = setup(t);
  const bad = [".ssh/authorized_keys", "/etc/passwd", ".config/opencode/../../.bashrc", ".agents/../.profile", ".config/opencodex/a", ".manta/auth.json", ".manta/agents", "", ".agents//x", ".agents/./x", ".agents\\x"];
  for (const path of bad) {
    await assert.rejects(install([add(".agents/ok", "ok"), add(path, "evil")]), /not allowed/, path);
  }
  assert.equal(existsSync(join(home, ".agents/ok")), false);
  assert.equal(fetched.length, 0);
});

test("refuses links: in a folder on the way, and as the file itself", async (t) => {
  const { root, home, install, add } = setup(t);
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "target"), "keep");
  mkdirSync(join(home, ".agents"), { recursive: true });
  symlinkSync(outside, join(home, ".agents", "dir"));
  symlinkSync(join(outside, "target"), join(home, ".agents", "file"));
  symlinkSync(outside, join(home, ".config"));
  for (const path of [".agents/dir/x", ".agents/file", ".config/opencode/x"]) await assert.rejects(install([add(path, "evil")]), /link/, path);
  assert.equal(readFileSync(join(outside, "target"), "utf8"), "keep");
  assert.equal(existsSync(join(outside, "x")), false);
  assert.equal(existsSync(join(outside, "opencode")), false);
});

test("a file that is not what its hash says is refused", async (t) => {
  const { home, contents, install } = setup(t);
  contents.set(sha("right"), "wrong");
  await assert.rejects(install([entry(".agents/a", "right")]), /hash/);
  assert.equal(existsSync(join(home, ".agents/a")), false);
});

test("fetches several files at once, and one that fails stops the rest and is the error", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "manta-pack-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sha = createHash("sha256").update("x").digest("hex");
  const files = Array.from({ length: 100 }, (_, i) => ({ path: `.agents/skills/s/${i}.md`, sha256: sha, bytes: 1 }));
  let open = 0;
  let most = 0;
  let asked = 0;
  const fetchFile = async () => {
    asked++;
    most = Math.max(most, ++open);
    await new Promise((r) => setTimeout(r, 1));
    open--;
    if (asked > 40) throw new Error("the box is gone");
    return Buffer.from("x");
  };
  await assert.rejects(installPack({ files, home, fetchFile }), /the box is gone/);
  assert.equal(most, 8);
  assert.ok(asked < 60, `${asked} files were asked for`);
});

test("a command is written executable, over a link the image left under its name", async () => {
  const fs = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await fs.mkdtemp(join(tmpdir(), "manta-pack-cmd-"));
  const body = Buffer.from("#!/bin/sh\necho hi\n");
  const file = { path: ".local/bin/hi", sha256: createHash("sha256").update(body).digest("hex"), bytes: body.length };
  await fs.mkdir(join(home, ".local/bin"), { recursive: true });
  await fs.symlink("/nowhere", join(home, file.path));
  await installPack({ files: [file], home, fetchFile: async () => body });
  assert.equal((await fs.lstat(join(home, file.path))).mode & 0o777, 0o700);
  await fs.rm(home, { recursive: true, force: true });
});
