import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installPack } from "../../worker/pack.mjs";
import { commandScript, notSentNote, surveyCommands, withNotTaken } from "./commands.mjs";
import { buildPack } from "./packs.mjs";

const TOKEN = "made-up-secret-value-0123456789";
const elf = (extra = "") => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 62, 0]), Buffer.from(extra)]);

async function sampleHome(t) {
  const root = await mkdtemp(join(tmpdir(), "manta-commands-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const put = async (path, data, mode = 0o755) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), data);
    await chmod(join(home, path), mode);
  };
  return { root, home, put };
}

/** The pack of a sample home, and what a machine holds once it has installed it. */
async function sent(root, home, more = {}) {
  const blobs = new Map();
  const store = { tx: (fn) => fn(), putBlob: (sha, data) => blobs.set(sha, data) };
  const scanner = { snapshot: () => ({ valuesId: "v", scan: async (text) => ({ clean: !text.includes(TOKEN), unavailable: false }) }) };
  const { pack, skipped } = await buildPack({ home, agent: "dev", store, scanner, commands: true, secretValues: () => [TOKEN], ...more });
  const machine = join(root, "machine");
  await mkdir(machine, { recursive: true });
  await installPack({ files: pack, home: machine, fetchFile: async (sha) => blobs.get(sha) });
  return { pack, skipped, machine };
}

test("a script that calls a second one, and a skill of the other folder, arrive and run", async (t) => {
  const { root, home, put } = await sampleHome(t);
  await put(".local/bin/greet", '#!/bin/sh\nexec "$HOME/tools/real-suffix"\n');
  await put("tools/real-suffix", "#!/bin/sh\necho from-the-second\n");
  await mkdir(join(home, "bin"), { recursive: true });
  await symlink("../tools/real-suffix", join(home, "bin/suffix"));
  await put(".local/bin/first", '#!/bin/sh\nexec "$HOME/bin/suffix"\n');
  await put(".manta/agents/dev/skills/s/SKILL.md", "a skill", 0o644);
  const { pack, machine } = await sent(root, home);
  assert.deepEqual(pack.map((f) => f.path).sort(), [".local/bin/first", ".local/bin/greet", ".manta/agents/dev/skills/s/SKILL.md", "bin/suffix"].sort());
  assert.equal(execFileSync(join(machine, ".local/bin/first"), { env: { HOME: machine } }).toString(), "from-the-second\n");
});

test("a credential file, a hidden file and a script holding a token never arrive; the note names files only", async (t) => {
  const { root, home, put } = await sampleHome(t);
  await put(".local/bin/credentials", `token=${TOKEN}\n`, 0o600);
  await put(".local/bin/.env", `T=${TOKEN}\n`);
  await put(".local/bin/deploy.sh", `#!/bin/sh\nexport T=${TOKEN}\n`);
  await put(".local/bin/holds", elf(TOKEN));
  await put(".local/bin/sub/inner", "#!/bin/sh\n");
  await put("outside", "#!/bin/sh\n");
  await writeFile(join(root, "elsewhere"), "#!/bin/sh\n");
  await symlink(join(root, "elsewhere"), join(home, ".local/bin/away"));
  const { pack, skipped } = await sent(root, home);
  assert.deepEqual(pack, []);
  const note = notSentNote(skipped);
  assert.match(note, /`deploy\.sh` \(it looks like it holds a secret\)/);
  assert.match(note, /`holds` \(it looks like it holds a secret\)/);
  assert.match(note, /`away` \(a link that leaves the home folder\)/);
  assert.match(note, /1 entry that is no script or program/);
  assert.ok(!note.includes(TOKEN) && !note.includes(".env") && !note.includes("inner"));
});

test("programs and npm's commands are for the image, and its script puts a program where the box has it", async (t) => {
  const { root, home, put } = await sampleHome(t);
  await put("lib/node_modules/@acme/tool/package.json", JSON.stringify({ name: "@acme/tool", version: "1.2.3" }), 0o644);
  await put("lib/node_modules/@acme/tool/cli.js", "#!/usr/bin/env node\n");
  await put("lib/node_modules/mine/package.json", JSON.stringify({ name: "mine", version: "1.0.0", private: true }), 0o644);
  await put("lib/node_modules/mine/cli.js", "#!/usr/bin/env node\n");
  await mkdir(join(home, "bin"), { recursive: true });
  await symlink("../lib/node_modules/@acme/tool/cli.js", join(home, "bin/tool"));
  await symlink("../lib/node_modules/mine/cli.js", join(home, "bin/mine"));
  await put(".local/bin/prog", elf("body"));
  const found = await surveyCommands({ home });
  assert.deepEqual(found.npm, [{ folder: "bin", name: "tool", pkg: "@acme/tool", version: "1.2.3" }]);
  assert.deepEqual(found.programs.map((p) => [p.folder, p.name]), [[".local/bin", "prog"]]);
  assert.deepEqual(found.scripts, []);
  assert.deepEqual(found.left.map((l) => l.path), ["bin/mine"]);
  const carried = join(root, "carried");
  await mkdir(carried);
  await writeFile(join(carried, "0"), elf("body"));
  const machine = join(root, "machine");
  execFileSync("bash", ["-euc", commandScript({ npm: [], programs: found.programs }), "sh", carried], { env: { HOME: machine, PATH: process.env.PATH } });
  execFileSync("cmp", [join(machine, ".local/bin/prog"), join(carried, "0")]);
  assert.match(commandScript(found), /--registry=https:\/\/registry\.npmjs\.org\/.*'@acme\/tool@1\.2\.3'/);
});

test("only the files the job lists are attached, from the uploads folder", async (t) => {
  const { root, home, put } = await sampleHome(t);
  await put(".manta-uploads/p/kept/a.txt", "attached", 0o600);
  await put(".manta-uploads/p/kept/not-listed.txt", "other", 0o600);
  await put("notes.txt", "elsewhere", 0o644);
  const { pack, skipped } = await sent(root, home, { commands: false, attached: [join(home, ".manta-uploads/p/kept/a.txt"), join(home, "notes.txt")] });
  assert.deepEqual(pack.map((f) => f.path), [".manta-uploads/p/kept/a.txt"]);
  assert.match(notSentNote(skipped), /`~\/notes\.txt` \(attached from outside the uploads folder\)/);
});

test("an executable text file without `#!` is a script; without the bit, or binary, it is not", async (t) => {
  const { root, home, put } = await sampleHome(t);
  await put("bin/verify.sh", "echo verified\n");
  await put("bin/notes", "plain text", 0o644);
  await put("bin/blob", Buffer.from([1, 0, 2]));
  const { pack, machine } = await sent(root, home);
  assert.deepEqual(pack.map((f) => f.path), ["bin/verify.sh"]);
  assert.equal(execFileSync("bash", [join(machine, "bin/verify.sh")]).toString(), "verified\n");
});

test("the note names attached files, then skills and scripts; what is no script or program is only counted", () => {
  const other = "not a script or a program for the machine";
  const left = [
    ...Array.from({ length: 12 }, (_, i) => ({ path: `bin/old-${i}.bak`, reason: other })),
    { path: "bin/deploy.sh", reason: "it looks like it holds a secret" },
    { path: ".agents/skills/a/x.md", reason: "too large" },
    { path: ".manta-uploads/p/v.mp4", reason: "the pack is full", attached: true },
  ];
  assert.equal(notSentNote(left), "Not sent to the machine: `~/.manta-uploads/p/v.mp4` (the pack is full), `~/.agents/skills/a/x.md` (too large), `deploy.sh` (it looks like it holds a secret); 12 entries that are no script or program.");
  assert.equal(notSentNote([left[0]]), "Not sent to the machine: 1 entry that is no script or program.");
});

test("an attached file that isn't sent is named, with why, whatever else was left out", async (t) => {
  const { root, home, put } = await sampleHome(t);
  for (let i = 0; i < 10; i++) await put(`bin/notes-${i}`, "plain text, not a command", 0o644);
  await put(".manta-uploads/p/kept/video.mp4", Buffer.alloc(16 * 1024 * 1024 + 1), 0o644);
  const { skipped } = await sent(root, home, { attached: [join(home, ".manta-uploads/p/kept/video.mp4")] });
  assert.equal(skipped.filter((s) => !s.attached).length, 10);
  assert.match(notSentNote(skipped), /`~\/\.manta-uploads\/p\/kept\/video\.mp4` \(the pack is full\)/);
  // a worker too old to take it
  assert.match(withNotTaken(notSentNote(skipped), [".manta-uploads/p/kept/a.txt"]), /kept\/a\.txt` \(the machine's software is too old/);
  assert.match(withNotTaken(undefined, Array.from({ length: 11 }, (_, i) => `.manta-uploads/p/kept/${i}.txt`)), /kept\/10\.txt`/);
});
