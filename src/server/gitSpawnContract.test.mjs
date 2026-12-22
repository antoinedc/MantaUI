// gitSpawnContract.test.mjs — every git the server starts goes through `hardenGitArgs` (gitHardening.mjs).
//
// git often runs in a folder an agent could have written to. One source scan covers every module, so a call that drops the
// guard (or a new one that never had it) fails here without a behaviour test of its own.
//
// The rule, per source file under src/server (tests and test helpers aside):
//   - a file that can spawn (it names `child_process`) passes `hardenGitArgs(...)` as the argv of every call whose program is
//     "git" (`ctx.gitRun`, the injected runner below, excepted), and runs no git command line written as one string;
//   - a file that can't spawn hands "git" to an injected runner, which is `tmux.run`: it hardens (pinned in tmux.test.mjs);
//   - `simple-git` starts git out of this scan's sight, so a file importing it passes `hardenGitArgs(...)` to every `.raw(`
//     call, and has at least one (its other methods take no argv to harden).
// What a text scan can't see: a program name held in a variable.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, sep } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

// Each entry excuses exactly one violation: the one in `file` whose text holds `has`.
const ALLOWED = [
  {
    file: "agents.mjs",
    has: '"ls-remote"',
    reason: "a fixed https://github.com URL, no repository folder, https the only protocol allowed",
  },
];

/** The git starts in `source` that nothing hardens, as `{ line, text }`. */
export function unhardenedGit(source) {
  // whole-line comments are not code; blanked, not removed, so line numbers stay
  const code = source.replace(/^[ \t]*(\/\/|\/\*|\*).*$/gm, "");
  const patterns = [];
  if (/(?:\bfrom|\bimport\s*\(|\brequire\s*\()\s*["']simple-git["']/.test(code)) {
    patterns.push(/\.raw\((?!\s*hardenGitArgs\()/g);
    // nothing hardened at all: the import itself is the violation
    if (!/\.raw\(\s*hardenGitArgs\(/.test(code)) patterns.push(/["']simple-git["']/g);
  }
  if (code.includes("child_process")) {
    patterns.push(
      // program "git" (or a path to it) as the first argument, and an argv that isn't hardened
      /(?<!\bctx\.gitRun)\(\s*(["'`])(?:[^"'`\n]*\/)?git\1\s*,(?!\s*hardenGitArgs\()/g,
      // a whole command line: exec("git status")
      /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(\s*["'`](?:[^"'`\n]*\/)?git\s/g,
    );
  }
  return patterns.flatMap((re) =>
    [...code.matchAll(re)].map((m) => {
      const line = code.slice(0, m.index).split("\n").length;
      // enough of the call to tell it apart in the allow list
      return { line, text: code.slice(m.index, m.index + 200) };
    }),
  );
}

const sources = readdirSync(here, { recursive: true })
  .map((f) => f.split(sep).join("/"))
  .filter((f) => /\.(mjs|cjs|js|ts)$/.test(f) && !/\.test\.\w+$/.test(f))
  .filter((f) => !f.startsWith("fixtures/") && f !== "knowledge/testHelpers.mjs");

test("every git spawn in src/server goes through hardenGitArgs", () => {
  const unused = new Set(ALLOWED);
  const bad = [];
  for (const file of sources) {
    for (const found of unhardenedGit(readFileSync(join(here, file), "utf8"))) {
      const entry = [...unused].find((a) => a.file === file && found.text.includes(a.has));
      if (entry) unused.delete(entry);
      else bad.push(`src/server/${file}:${found.line}`);
    }
  }
  assert.deepEqual(bad, [], "git started without hardenGitArgs (gitHardening.mjs)");
  assert.deepEqual([...unused].map((a) => `${a.file}: ${a.has}`), [], "allow-list entries that match nothing: remove them");
});

test("the git scan catches each way of starting git unhardened, and passes the hardened and runner ones", () => {
  const spawning = 'import { execFile } from "node:child_process";\n';
  const caught = [
    'execFile("git", args, cb);',
    'execFile(\n  "git",\n  ["-C", dir, "status"],\n  cb,\n);',
    'cpSpawn("git", ["-C", dir, "branch"]);',
    'await promisify(execFile)("git", args);',
    'execFile("/usr/bin/git", args);',
    'execSync("git status");',
  ];
  for (const code of caught) assert.equal(unhardenedGit(spawning + code).length, 1, code);
  assert.equal(unhardenedGit('await import("simple-git");').length, 1);
  assert.equal(unhardenedGit('await import("simple-git"); git.raw(hardenGitArgs(a)); git.raw(a);').length, 1);

  const passed = [
    spawning + 'execFile("git", hardenGitArgs(args), cb);',
    spawning + 'spawn(\n  "git",\n  hardenGitArgs(args),\n);',
    spawning + '// execFile("git", args)\nthrow new Error("git timed out");',
    'await import("simple-git"); git.raw(hardenGitArgs(args));',
    'await tmux.run("git", ["-C", dir, "status"]);',
    spawning + 'await ctx.gitRun("git", ["-C", dir, "remote"]);',
  ];
  for (const code of passed) assert.deepEqual(unhardenedGit(code), [], code);
});
