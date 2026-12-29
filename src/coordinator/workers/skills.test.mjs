// The box's skills as a git snapshot, installed on a machine by the worker's own code: what arrives, what is left out and named, and
// what a later launch brings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { installSkills } from "../../worker/skills.mjs";
import { commandScript } from "./commands.mjs";
import { createSkills } from "./skills.mjs";

const STORED = "made-up-secret-value-7777";

function rig(t, { values = [], limits } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-skills-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const machine = join(root, "machine");
  mkdirSync(home);
  mkdirSync(machine);
  const put = (path, data, mode = 0o644) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), data);
    chmodSync(join(home, path), mode);
  };
  const stored = [...values];
  const make = (more = {}) => createSkills({ home, dir: join(root, "snapshot"), secretValues: () => stored, ...(limits ? { limits } : {}), ...more });
  const skills = make();
  const sent = [];
  /** One launch: → what `current` answered. */
  const launch = async (from = skills, to = machine) => {
    const answer = await from.current();
    await installSkills({
      commit: answer.commit,
      home: to,
      async fetchBundle(have) {
        const file = join(root, "launch.bundle");
        if (!(await from.bundle(answer.commit, have, file))) return void sent.push(0) ?? null;
        const bytes = readFileSync(file);
        sent.push(bytes.length);
        return Readable.toWeb(Readable.from([bytes]));
      },
    });
    return answer;
  };
  /** The files under the three folders of a home: path → text, with "*" for an executable one. */
  const tree = (at) => {
    const out = {};
    const walk = (path) => {
      const full = join(at, path);
      if (!existsSync(full)) return;
      const info = statSync(full);
      if (info.isDirectory()) for (const name of readdirSync(full)) walk(`${path}/${name}`);
      else out[path] = `${readFileSync(full, "utf8")}${info.mode & 0o100 ? "*" : ""}`;
    };
    for (const folder of [".config/opencode/skills", ".agents/skills", ".claude/skills"]) walk(folder);
    return out;
  };
  return { root, home, machine, put, skills, make, launch, sent, tree, stored };
}

test("the three folders arrive with their names, contents and executable bit; the keys and the token do not", async (t) => {
  const { home, machine, put, launch, tree } = rig(t, { values: [STORED] });
  put(".config/opencode/skills/a/SKILL.md", "skill a");
  put(".agents/skills/b/SKILL.md", "skill b");
  put(".agents/skills/b/run.sh", "#!/bin/sh\necho ran\n", 0o755);
  put(".claude/skills/c/SKILL.md", "skill c");
  put(".claude/skills/c/1/2/3/4/5/6/7/8/9/10/deep.txt", "deep");
  put(".claude/skills/c/.env", "hidden");
  put(".claude/skills/c/node_modules/x.js", "a package");
  put(".claude/skills/c/token.md", `key ghp_${"a1B2".repeat(9)}`);
  put(".claude/skills/c/stored.bin", Buffer.from(`\0\0${STORED}`));
  put("elsewhere/linked/SKILL.md", "a skill kept elsewhere");
  put("elsewhere/linked/big.bin", "\0binary");
  put(".ssh/id_made_up", "a made-up key");
  put("notes/private.md", "private");
  symlinkSync(join(home, "elsewhere/linked"), join(home, ".claude/skills/linked"));
  symlinkSync(join(home, ".ssh"), join(home, ".claude/skills/keys"));
  symlinkSync(join(home, "notes/private.md"), join(home, ".claude/skills/c/leak.md"));
  symlinkSync(join(home, ".claude/skills/c"), join(home, ".agents/skills/c-again"));
  symlinkSync(join(home, ".claude/skills/c"), join(home, ".claude/skills/c/loop"));

  const { left } = await launch();
  const got = tree(machine);
  assert.equal(got[".agents/skills/b/run.sh"], "#!/bin/sh\necho ran\n*");
  assert.equal(execFileSync(join(machine, ".agents/skills/b/run.sh")).toString(), "ran\n");
  assert.equal(got[".claude/skills/c/1/2/3/4/5/6/7/8/9/10/deep.txt"], "deep");
  assert.equal(got[".claude/skills/linked/SKILL.md"], "a skill kept elsewhere");
  assert.equal(got[".agents/skills/c-again/SKILL.md"], "skill c");
  assert.deepEqual(Object.keys(got).filter((p) => /token|stored|keys|leak|node_modules|\.env|loop/.test(p)), []);
  assert.ok(!JSON.stringify(got).includes("made-up key") && !JSON.stringify(got).includes("private"));
  const named = Object.fromEntries(left.map((l) => [l.path, l.reason]));
  assert.equal(named[".claude/skills/keys"], "a link that leaves the skill folders");
  assert.equal(named[".claude/skills/c/leak.md"], "a link that leaves the skill folders");
  assert.equal(named[".claude/skills/c/node_modules"], "installed packages are not sent");
  assert.equal(named[".claude/skills/c/token.md"], "it looks like it holds a secret");
  assert.equal(named[".claude/skills/c/stored.bin"], "it looks like it holds a secret");
});

test("an edited, an added and a deleted skill are right at the next launch, from the difference alone", async (t) => {
  const { machine, put, launch, sent, tree, home, skills } = rig(t);
  for (let i = 0; i < 30; i++) put(`.agents/skills/s${i}/SKILL.md`, `skill ${i}\n${randomBytes(2000).toString("base64")}`);
  const first = await launch();
  put(".agents/skills/s1/SKILL.md", "skill 1, edited");
  put(".agents/skills/new/SKILL.md", "a new one");
  rmSync(join(home, ".agents/skills/s2"), { recursive: true });
  const second = await launch();
  assert.deepEqual(tree(machine), tree(home));
  assert.ok(sent[1] < 2000 && sent[1] < sent[0] / 10, `${sent}`);
  assert.equal(second.root, first.root, "the history goes on");
  assert.notEqual(second.commit, first.commit);
  // nothing changed: nothing is sent, and no new commit
  assert.equal((await launch()).commit, second.commit);
  assert.equal(sent[2], 0);
  // a copy the box doesn't know gets the whole snapshot
  const file = join(home, "..", "whole.bundle");
  assert.equal(await skills.bundle(second.commit, "0".repeat(40), file), true);
  assert.ok(statSync(file).size > sent[1]);
});

test("each content is scanned once, also after a restart of the process", async (t) => {
  const { put, make } = rig(t);
  put(".agents/skills/a/SKILL.md", "one");
  put(".claude/skills/a/SKILL.md", "one");
  put(".claude/skills/b/SKILL.md", "two");
  let scans = 0;
  const scanner = { snapshot: () => ({ valuesId: "v", scan: async () => (scans++, { clean: true, unavailable: false }) }) };
  await make({ scanner }).current();
  assert.equal(scans, 2);
  await make({ scanner }).current();
  assert.equal(scans, 2);
  // the scanner changed: every verdict is taken again
  const before = await make({ scanner }).current();
  const after = await make({ scanner, version: () => "another" }).current();
  assert.equal(scans, 4);
  assert.notEqual(after.root, before.root);
});

test("a value saved as a secret after it was sent: the history starts again, and the machine loses the file", async (t) => {
  const { machine, put, launch, stored, tree } = rig(t);
  put(".agents/skills/a/SKILL.md", "fine");
  put(".agents/skills/a/notes.md", `it was ${STORED}`);
  const first = await launch();
  assert.ok(tree(machine)[".agents/skills/a/notes.md"]);
  // a secret that nothing sent holds changes nothing
  stored.push("another-made-up-value-55");
  assert.equal((await launch()).root, first.root);
  stored.push(STORED);
  const next = await launch();
  assert.notEqual(next.root, first.root);
  assert.equal(tree(machine)[".agents/skills/a/notes.md"], undefined);
  // nor can it be read back from the machine's copy of the history
  const objects = execFileSync("git", ["--git-dir", join(machine, ".manta-skills"), "cat-file", "--batch-all-objects", "--batch"]);
  assert.ok(!objects.includes(STORED), "the withdrawn content is gone from the machine");
  assert.deepEqual(next.left.map((l) => l.path), [".agents/skills/a/notes.md"]);
});

test("what does not fit is named, and the SKILL.md files go first", async (t) => {
  const { machine, put, launch, tree } = rig(t, { limits: { fileBytes: 100, totalBytes: 40, depth: 32 } });
  put(".agents/skills/a/data.txt", "x".repeat(30));
  put(".agents/skills/a/huge.txt", "x".repeat(101));
  put(".agents/skills/b/SKILL.md", "y".repeat(30));
  const { left } = await launch();
  assert.deepEqual(Object.keys(tree(machine)), [".agents/skills/b/SKILL.md"]);
  assert.deepEqual(left.map((l) => [l.path, l.reason]).sort(), [[".agents/skills/a/data.txt", "the skills are too large together"], [".agents/skills/a/huge.txt", "too large"]]);
});

test("unreadable secrets or a scanner that can't run: nothing is stored", async (t) => {
  const { put, make } = rig(t);
  put(".agents/skills/a/SKILL.md", "one");
  await assert.rejects(make({ secretValues: () => { throw new Error("unreadable"); } }).current(), /unreadable/);
  const down = { snapshot: () => ({ valuesId: "v", scan: async () => ({ clean: false, unavailable: true }) }) };
  await assert.rejects(make({ scanner: down }).current(), /scanner can't run/);
});

test("the image's copy: the script puts the snapshot in the home, and a launch then brings only the difference", async (t) => {
  const { root, machine, put, skills, launch, sent, tree, home } = rig(t);
  put(".agents/skills/a/SKILL.md", "one");
  put(".agents/skills/a/go.sh", "#!/bin/sh\n", 0o755);
  const { commit } = await skills.current();
  const carried = join(root, "carried");
  mkdirSync(carried);
  await skills.bundle(commit, null, join(carried, "0"));
  execFileSync("bash", ["-euc", commandScript({ skills: commit }), "sh", carried], { env: { HOME: machine, PATH: process.env.PATH } });
  assert.deepEqual(tree(machine), tree(home));
  await launch();
  assert.deepEqual(sent, [0]);
  put(".agents/skills/a/SKILL.md", "two");
  await launch();
  assert.ok(sent[1] > 0);
  assert.deepEqual(tree(machine), tree(home));
});

test("a machine refuses a snapshot that holds anything outside the skill folders, a link, or is reached through a link", async (t) => {
  const { root, machine } = rig(t);
  const work = join(root, "evil");
  const git = (...args) => execFileSync("git", ["-C", work, "-c", "user.name=x", "-c", "user.email=x@y", ...args]).toString().trim();
  const bundleOf = (name, make) => {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(join(work, ".agents/skills"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "skills", work]);
    make();
    git("add", "-A", "-f");
    git("commit", "-q", "-m", name);
    git("bundle", "create", "-q", join(root, name), "skills");
    return { commit: git("rev-parse", "HEAD"), file: join(root, name) };
  };
  const cases = {
    outside: () => writeFileSync(join(work, ".bashrc"), "x"),
    link: () => symlinkSync("/etc/passwd", join(work, ".agents/skills/p")),
    hidden: () => writeFileSync(join(work, ".agents/skills/.gitattributes"), "x"),
  };
  for (const [name, make] of Object.entries(cases)) {
    const { commit, file } = bundleOf(name, make);
    await assert.rejects(installSkills({ commit, home: machine, fetchBundle: async () => Readable.toWeb(Readable.from([readFileSync(file)])) }), /is not allowed/, name);
  }
  assert.equal(existsSync(join(machine, ".bashrc")), false);
  mkdirSync(join(root, "target"));
  symlinkSync(join(root, "target"), join(machine, ".agents"));
  await assert.rejects(installSkills({ commit: "a".repeat(40), home: machine, fetchBundle: async () => null }), /goes through a link/);
});

test("a machine whose copy only had its owner set again writes no file that didn't change", async (t) => {
  const { machine, put, launch, tree, home } = rig(t);
  put(".agents/skills/a/SKILL.md", "skill a");
  put(".agents/skills/a/run.sh", "#!/bin/sh\n", 0o755);
  await launch();
  const file = join(machine, ".agents/skills/a/SKILL.md");
  const before = statSync(file);
  await new Promise((resolve) => setTimeout(resolve, 1100)); // git compares whole seconds
  chmodSync(file, 0o644); // a new change time, the same contents
  await launch();
  assert.equal(statSync(file).mtimeMs, before.mtimeMs, "not written again");
  assert.deepEqual(tree(machine), tree(home));
});

test("a link to a hidden file or installed packages is left out and named; a linked skill outside the home still works", async (t) => {
  const { home, machine, put, launch, tree } = rig(t);
  put(".agents/skills/a/SKILL.md", "skill a");
  put(".agents/skills/a/.env", "own-hidden");
  put(".agents/skills/b/SKILL.md", "skill b");
  put(".agents/skills/b/.env", "their-hidden");
  put(".agents/skills/b/.git/config", "git-config");
  put(".agents/skills/b/node_modules/pkg/index.js", "a package");
  put(".agents/skills/b/plain.txt", "plain");
  symlinkSync(".env", join(home, ".agents/skills/a/env.txt"));
  symlinkSync("../b/.env", join(home, ".agents/skills/a/other.txt"));
  symlinkSync("../b/.git", join(home, ".agents/skills/a/gitdir"));
  symlinkSync("../b/node_modules/pkg", join(home, ".agents/skills/a/packages"));
  symlinkSync("../b/plain.txt", join(home, ".agents/skills/a/fine.txt"));
  put(".dotfiles/outside/SKILL.md", "kept elsewhere");
  mkdirSync(join(home, ".claude/skills"), { recursive: true });
  symlinkSync(join(home, ".dotfiles/outside"), join(home, ".claude/skills/outside"));
  const { left } = await launch();
  assert.deepEqual(left.map((l) => l.path).sort(), ["env.txt", "gitdir", "other.txt", "packages"].map((n) => `.agents/skills/a/${n}`).concat(".agents/skills/b/node_modules"));
  assert.deepEqual(Object.keys(tree(machine)).sort(), [".agents/skills/a/SKILL.md", ".agents/skills/a/fine.txt", ".agents/skills/b/SKILL.md", ".agents/skills/b/plain.txt", ".claude/skills/outside/SKILL.md"]);
});

for (const [what, swap] of [
  ["the file is swapped for a link", (home) => { rmSync(join(home, ".agents/skills/a/sub/data.txt")); symlinkSync(join(home, "private/data.txt"), join(home, ".agents/skills/a/sub/data.txt")); }],
  ["its folder is swapped for a link", (home) => { renameSync(join(home, ".agents/skills/a/sub"), join(home, "moved")); symlinkSync(join(home, "private"), join(home, ".agents/skills/a/sub")); }],
  ["it is rewritten", (home) => writeFileSync(join(home, ".agents/skills/a/sub/data.txt"), "rewritten, and longer")],
]) {
  test(`after the folders were listed ${what}: nothing of it is stored, and it is named`, async (t) => {
    const { home, root, put, make } = rig(t);
    put(".agents/skills/a/SKILL.md", "skill a");
    put(".agents/skills/a/sub/data.txt", "listed");
    put("private/data.txt", "outside-the-skills");
    let swapped = false;
    // the SKILL.md is read and checked first: the swap happens then, before the other file is opened
    const scanner = { snapshot: () => ({ valuesId: "v", scan: async () => (swapped || (swap(home), (swapped = true)), { clean: true }) }) };
    const { left } = await make({ scanner }).current();
    assert.deepEqual(left.map((l) => [l.path, l.reason]), [[".agents/skills/a/sub/data.txt", "it changed while it was read"]]);
    const objects = execFileSync("git", ["--git-dir", join(root, "snapshot/skills.git"), "cat-file", "--batch-all-objects", "--batch"]);
    assert.ok(!objects.includes("outside-the-skills") && !objects.includes("rewritten"));
  });
}

test("a program named in the machine's own copy as git's file monitor is not started", async (t) => {
  const { root, machine, put, launch } = rig(t);
  put(".agents/skills/a/SKILL.md", "one");
  await launch();
  const marker = join(root, "started");
  writeFileSync(join(root, "monitor.sh"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  execFileSync("git", ["--git-dir", join(machine, ".manta-skills"), "config", "core.fsmonitor", join(root, "monitor.sh")]);
  put(".agents/skills/a/SKILL.md", "two");
  await launch();
  assert.ok(!existsSync(marker));
});
