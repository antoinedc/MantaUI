// guidance-sync.test.mjs — node:test cases for sync_opencode_guidance in
// scripts/lib/release.sh and its JS twin scripts/release/guidance-history.mjs.
//
// Spec: docs/superpowers/specs/2026-10-27-guidance-section-refresh.md. The sync
// is exercised as the REAL shell function, under `set -euo pipefail` (as both
// callers run it), against temp dirs, with MANTA_STATE_HOME sandboxed so the
// manifest can never land in a live box's ~/.manta.

import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GUIDANCE_BUDGET_BYTES, generate, historyLines, mergeHistory, parseSections } from "../release/guidance-history.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const RELEASE_LIB = join(HERE, "release.sh");
const roots = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function tmp(prefix = "manta-guidance-") {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
}

const HELPERS = `
log()  { printf 'log: %s\\n' "$*"; }
ok()   { printf 'ok: %s\\n' "$*"; }
warn() { printf 'warn: %s\\n' "$*" >&2; }
die()  { printf 'die: %s\\n' "$*" >&2; exit 1; }
`;

function bash(script) {
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` };
}

const sec = (heading, body) => `${heading}\n\n${body}\n`;
const join2 = (...parts) => parts.join("\n"); // blank line between sections
const hashOf = (sectionText) => parseSections(sectionText)[0].hash;
const hist = (...entries) => entries.map(([h, text]) => `${h}\t${hashOf(text)}`).join("\n") + "\n";

/**
 * One sync against a fresh sandbox. Everything is optional except `src`.
 * `shadow` is bash injected after the helpers and before sourcing the lib
 * (used to make `mv` fail). Returns the files' final contents and the output.
 */
function scenario({ src, dest, history, aliases, retired, manifest, shadow = "", runs = 1, after: afterHook } = {}) {
  const root = tmp();
  const srcDir = join(root, "src");
  const cfg = join(root, "cfg");
  const state = join(root, "state");
  mkdirSync(srcDir);
  mkdirSync(cfg);
  mkdirSync(join(state, ".manta"), { recursive: true });
  writeFileSync(join(srcDir, "GUIDANCE.md"), src);
  if (history !== undefined) writeFileSync(join(srcDir, "GUIDANCE.history"), history);
  if (aliases !== undefined) writeFileSync(join(srcDir, "GUIDANCE.aliases"), aliases);
  if (retired !== undefined) writeFileSync(join(srcDir, "GUIDANCE.retired"), retired);
  const destPath = join(cfg, "AGENTS.md");
  const manifestPath = join(state, ".manta", "opencode-guidance.manifest");
  if (dest !== undefined) writeFileSync(destPath, dest);
  if (manifest !== undefined) writeFileSync(manifestPath, manifest);
  const results = [];
  for (let i = 0; i < runs; i++) {
    const script = `set -euo pipefail
${HELPERS}
${i === 0 ? shadow : ""}
source '${RELEASE_LIB}'
export MANTA_STATE_HOME='${state}'
sync_opencode_guidance '${join(srcDir, "GUIDANCE.md")}' '${destPath}'
echo finished
`;
    results.push(bash(script));
    if (afterHook && i === 0) afterHook({ destPath, manifestPath, srcDir });
  }
  const last = results[results.length - 1];
  return {
    ...last,
    results,
    dest: existsSync(destPath) ? readFileSync(destPath, "utf8") : null,
    manifest: existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null,
    destPath,
    manifestPath,
    root,
  };
}

const PRE = "# my notes\n\nhello\n";
const A_OLD = sec("## A", "old text of A");
const A_NEW = sec("## A", "new text of A");
const B = sec("## B", "text of B");
const C = sec("## C", "user's own section C");

describe("parser contract (JS)", () => {
  test("fenced `## ` is not a section; `###` is body; preamble belongs to nobody", () => {
    const text = "pre\n\n## One\n\n```\n## not a heading\n```\n\n### sub\n\ntext\n\n## Two\n\nx\n";
    const s = parseSections(text);
    assert.deepEqual(s.map((x) => x.heading), ["## One", "## Two"]);
    assert.match(s[0].canonical, /## not a heading/);
    assert.match(s[0].canonical, /### sub/);
    assert.doesNotMatch(s[0].canonical, /^pre/);
  });

  test("four-backtick fence containing a three-backtick block and a `## ` line is one section", () => {
    const text = "## One\n\n````md\n```\n## inner\n```\n## still inner\n````\n\n## Two\n\nx\n";
    assert.deepEqual(parseSections(text).map((x) => x.heading), ["## One", "## Two"]);
  });

  test("a closing fence with trailing text is not a close; an unclosed fence runs to EOF", () => {
    const text = "## One\n\n```\nbody\n``` not a close\n## swallowed\n";
    assert.deepEqual(parseSections(text).map((x) => x.heading), ["## One"]);
  });

  test("a different-character or shorter fence run inside a fence is body", () => {
    const text = "## One\n\n~~~~\n```\n~~~\n## swallowed\n~~~~\n## Two\n";
    assert.deepEqual(parseSections(text).map((x) => x.heading), ["## One", "## Two"]);
  });

  test("canonical bytes: CR stripped, trailing blank/whitespace-only lines dropped, one final newline", () => {
    const a = parseSections("## H\r\nline\r\n\r\n   \r\n\r\n")[0];
    const b = parseSections("## H\nline")[0];
    assert.equal(a.canonical, "## H\nline\n");
    assert.equal(a.hash, b.hash);
  });
});

describe("cross-language hash parity (bash _guidance_split vs guidance-history.mjs)", () => {
  const fixtures = {
    plain: "pre\n\n## A\n\nbody\n\n## B\n\nbody b\n",
    crlf: "## A\r\n\r\nbody\r\n\r\n## B\r\nx\r\n",
    noFinalNewline: "## A\n\nbody\n\n## B\n\nlast line no newline",
    trailingWhitespaceLines: "## A\n\nbody\n   \n\t\n\n## B\n\nx\n  \n",
    fences:
      "## A\n\n````md\n```\n## inner\n```\n````\n\n~~~\n## tilde inner\n~~~\n\n## B\n\n```\nunclosed\n## swallowed\n",
    trailingCloseText: "## A\n\n```\n``` nope\n## swallowed\n",
    subHeadings: "## A\n\n### sub\n\n#### subsub\n\n## B\n",
    unicode: "## manta on-call — `some_tool` (BET-1165)\n\nçà ü\n\n## Z\n",
    indentedFence: "## A\n\n   ```\n## inner\n   ```\n\n## B\n\n    ```\n## real\n",
    headingTrailingSpace: "## A   \n\nbody\n\n## B\t\n\nx\n",
  };
  for (const [name, text] of Object.entries(fixtures)) {
    test(`bash and JS agree: ${name}`, () => {
      const dir = tmp();
      const file = join(dir, "f.md");
      writeFileSync(file, text);
      const r = bash(`set -euo pipefail
${HELPERS}
source '${RELEASE_LIB}'
_guidance_split '${file}' '${dir}/p' > '${dir}/idx'
_guidance_hash_index '${dir}/idx' '${dir}/p' '${dir}/hidx'
cat '${dir}/hidx'`);
      assert.equal(r.status, 0, r.out);
      const bashRows = r.stdout.split("\n").filter(Boolean).map((l) => {
        const [, , , heading, hash] = l.split("\t");
        return `${heading}\t${hash}`;
      });
      assert.deepEqual(bashRows, historyLines(text));
    });
  }

  test("the real current guidance file hashes identically in bash and JS", () => {
    const file = join(REPO, "docs/opencode-tools/GUIDANCE.md");
    const dir = tmp();
    const r = bash(`set -euo pipefail
${HELPERS}
source '${RELEASE_LIB}'
_guidance_split '${file}' '${dir}/p' > '${dir}/idx'
_guidance_hash_index '${dir}/idx' '${dir}/p' '${dir}/hidx'
cut -f4,5 '${dir}/hidx'`);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.stdout.split("\n").filter(Boolean), historyLines(readFileSync(file, "utf8")));
  });
});

describe("sync rules", () => {
  test("appends missing sections, blank-line separated, preamble and user sections untouched", () => {
    const r = scenario({ src: join2(A_NEW, B), dest: PRE });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.dest, join2(PRE, A_NEW, B));
    assert.match(r.out, /2 added/);
  });

  test("a missing final newline in dest is added before appending", () => {
    const r = scenario({ src: A_NEW, dest: "# notes\n\nno newline" });
    assert.equal(r.dest, `# notes\n\nno newline\n\n${A_NEW}`);
  });

  test("creates dest (and its directory) when it does not exist", () => {
    const r = scenario({ src: join2(A_NEW, B), dest: undefined });
    assert.equal(r.dest, join2(A_NEW, B));
  });

  test("identical section: dest bytes unchanged, section recorded in the manifest", () => {
    const dest = join2(PRE, A_NEW, C);
    const r = scenario({ src: A_NEW, dest });
    assert.equal(r.dest, dest);
    assert.equal(r.manifest, `## A\t${hashOf(A_NEW)}\n`);
    assert.match(r.out, /already current/);
  });

  test("history-pristine section is replaced in place; neighbours byte-identical", () => {
    const dest = join2(PRE, A_OLD, B, C);
    const r = scenario({ src: join2(A_NEW, B), dest, history: hist(["## A", A_OLD]) });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.dest, join2(PRE, A_NEW, B, C));
    assert.match(r.manifest, new RegExp(`## A\\t${hashOf(A_NEW)}`));
    assert.match(r.out, /1 refreshed/);
  });

  test("manifest-pristine section (no history) is replaced", () => {
    const dest = join2(PRE, A_OLD, B);
    const r = scenario({ src: A_NEW, dest, manifest: `## A\t${hashOf(A_OLD)}\n` });
    assert.equal(r.dest, join2(PRE, A_NEW, B));
    assert.equal(r.manifest, `## A\t${hashOf(A_NEW)}\n`);
  });

  test("edited section is left alone, with a warning, and not recorded", () => {
    const edited = sec("## A", "my own wording");
    const dest = join2(PRE, edited, B);
    const r = scenario({ src: A_NEW, dest, history: hist(["## A", A_OLD]) });
    assert.equal(r.dest, dest);
    assert.match(r.stderr, /you edited "## A"/);
    assert.ok(r.manifest === null || !r.manifest.includes("## A"));
  });

  test("duplicate heading in dest: left alone with an 'ambiguous' warning, nothing appended", () => {
    const dest = join2(A_OLD, B, A_OLD);
    const r = scenario({ src: A_NEW, dest, history: hist(["## A", A_OLD]) });
    assert.equal(r.dest, dest);
    assert.match(r.stderr, /more than once/);
  });

  test("duplicate heading in the shipped file is skipped entirely (others still sync)", () => {
    const dest = join2(PRE, A_OLD);
    const r = scenario({ src: join2(A_NEW, B, sec("## A", "second A")), dest, history: hist(["## A", A_OLD]) });
    assert.match(r.stderr, /repeats the heading "## A"/);
    assert.equal(r.dest, join2(PRE, A_OLD, B));
  });

  test("a section Manta never shipped (not in src, history or aliases) is never touched", () => {
    const dest = join2(PRE, C, A_OLD);
    const r = scenario({ src: A_NEW, dest, history: hist(["## A", A_OLD]) });
    assert.equal(r.dest, join2(PRE, C, A_NEW));
  });

  test("second run is a no-op", () => {
    const r = scenario({ src: join2(A_NEW, B), dest: join2(PRE, A_OLD, C), history: hist(["## A", A_OLD]), runs: 2 });
    assert.equal(r.results[0].status, 0);
    assert.match(r.results[0].out, /updated/);
    assert.match(r.results[1].out, /already current/);
    assert.equal(r.dest, join2(PRE, A_NEW, C, B));
    // a third run still changes nothing
    const again = readFileSync(r.manifestPath, "utf8");
    assert.equal(again, r.manifest);
  });

  test("failure before the guidance rename leaves dest and manifest untouched and returns 0", () => {
    const dest = join2(PRE, A_OLD);
    const r = scenario({
      src: A_NEW,
      dest,
      history: hist(["## A", A_OLD]),
      shadow: `mv() { case "$*" in *cfg/AGENTS.md) return 1 ;; esac; command mv "$@"; }`,
    });
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /finished/);
    assert.equal(r.dest, dest);
    assert.equal(r.manifest, null);
    assert.match(r.stderr, /left unchanged/);
    const stray = spawnSync("bash", ["-c", `ls -A '${dirname(r.destPath)}'`], { encoding: "utf8" }).stdout;
    assert.equal(stray.trim(), "AGENTS.md", "no staged temp file left behind");
  });

  test("unwritable destination directory: dest unchanged, returns 0 (skipped when running as root)", (t) => {
    if (process.getuid && process.getuid() === 0) return t.skip("root ignores directory permissions");
    const dest = join2(PRE, A_OLD);
    const locked = tmp();
    const cfg = join(locked, "cfg");
    const srcDir = join(locked, "src");
    mkdirSync(cfg);
    mkdirSync(srcDir);
    writeFileSync(join(cfg, "AGENTS.md"), dest);
    writeFileSync(join(srcDir, "GUIDANCE.md"), A_NEW);
    writeFileSync(join(srcDir, "GUIDANCE.history"), hist(["## A", A_OLD]));
    spawnSync("chmod", ["555", cfg]);
    try {
      const run = bash(`set -euo pipefail
${HELPERS}
source '${RELEASE_LIB}'
export MANTA_STATE_HOME='${join(locked, "state")}'
sync_opencode_guidance '${join(srcDir, "GUIDANCE.md")}' '${join(cfg, "AGENTS.md")}'
echo finished`);
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /finished/);
      assert.match(run.stderr, /left unchanged/);
      assert.equal(readFileSync(join(cfg, "AGENTS.md"), "utf8"), dest);
    } finally {
      spawnSync("chmod", ["755", cfg]);
    }
  });

  test("failure between the two commits: guidance updated, old manifest kept, returns 0, next run is a no-op", () => {
    const oldManifest = `## B\t${"0".repeat(64)}\n`;
    const dest = join2(PRE, A_OLD);
    const root = scenario({
      src: A_NEW,
      dest,
      history: hist(["## A", A_OLD]),
      manifest: oldManifest,
      shadow: `mv() { case "$*" in *opencode-guidance.manifest) return 1 ;; esac; command mv "$@"; }`,
    });
    assert.equal(root.status, 0, root.out);
    assert.match(root.stdout, /finished/);
    assert.equal(root.dest, join2(PRE, A_NEW), "guidance was committed");
    assert.equal(root.manifest, oldManifest, "previous manifest kept");
    assert.match(root.stderr, /could not record/);
    // Next run (mv healthy): the new section is pristine (its hash is the shipped one) → no-op.
    const second = bash(`set -euo pipefail
${HELPERS}
source '${RELEASE_LIB}'
export MANTA_STATE_HOME='${join(root.root, "state")}'
sync_opencode_guidance '${join(root.root, "src", "GUIDANCE.md")}' '${root.destPath}'`);
    assert.equal(second.status, 0, second.out);
    assert.match(second.out, /already current/);
    assert.equal(readFileSync(root.destPath, "utf8"), join2(PRE, A_NEW));
    assert.match(readFileSync(root.manifestPath, "utf8"), new RegExp(`## A\\t${hashOf(A_NEW)}`));
  });

  test("CRLF dest: pristine section recognised and replaced; untouched lines keep their CRLF", () => {
    const crlf = (s) => s.replace(/\n/g, "\r\n");
    const dest = crlf(join2(PRE, A_OLD)) + crlf("\n" + C);
    const r = scenario({ src: A_NEW, dest, history: hist(["## A", A_OLD]) });
    assert.equal(r.dest, crlf(PRE) + "\r\n" + A_NEW + "\n" + crlf(C));
  });

  test("dest without a final newline: untouched last line stays unterminated when a middle section is replaced", () => {
    const tail = "## C\n\nlast line, no newline";
    const dest = join2(A_OLD, B) + "\n" + tail;
    const r = scenario({ src: A_NEW, dest, history: hist(["## A", A_OLD]) });
    assert.equal(r.dest, join2(A_NEW, B) + "\n" + tail);
  });

  test("whitespace-only trailing lines in dest do not make a pristine section look edited", () => {
    const dest = join2(PRE, A_OLD.trimEnd() + "\n   \n\t\n", B);
    const r = scenario({ src: A_NEW, dest, history: hist(["## A", A_OLD]) });
    assert.equal(r.dest, join2(PRE, A_NEW, B));
  });

  test("a fenced `## ` inside a shipped section does not split it", () => {
    const fenced = "## F\n\n```md\n## inside fence\n```\n\nafter\n";
    const r = scenario({ src: fenced, dest: PRE });
    assert.equal(r.dest, join2(PRE, fenced));
    assert.equal(r.manifest, `## F\t${hashOf(fenced)}\n`);
  });

  test("manifest lands under MANTA_STATE_HOME; whitespace-only counts as unset (falls back to $HOME)", () => {
    const home = tmp();
    const d = tmp();
    mkdirSync(join(d, "src"));
    writeFileSync(join(d, "src", "GUIDANCE.md"), A_NEW);
    const r = bash(`set -euo pipefail
${HELPERS}
source '${RELEASE_LIB}'
HOME='${home}'
export MANTA_STATE_HOME='   '
sync_opencode_guidance '${join(d, "src", "GUIDANCE.md")}' '${join(d, "AGENTS.md")}'`);
    assert.equal(r.status, 0, r.out);
    assert.ok(existsSync(join(home, ".manta", "opencode-guidance.manifest")));
  });
});

describe("aliases (renames)", () => {
  const O1 = sec("## OLD1", "first old");
  const O2 = sec("## OLD2", "second old");
  const NEW = sec("## NEW", "renamed and revised");
  const aliasFile = (...pairs) => pairs.map(([a, b]) => `${a}\t${b}`).join("\n") + "\n";

  test("pristine predecessor is replaced in place under the new heading", () => {
    const dest = join2(PRE, B, O1, C);
    const r = scenario({
      src: NEW,
      dest,
      history: hist(["## OLD1", O1]),
      aliases: aliasFile(["## OLD1", "## NEW"]),
    });
    assert.equal(r.dest, join2(PRE, B, NEW, C));
  });

  test("edited predecessor: nothing changes, nothing appended, warning names it", () => {
    const edited = sec("## OLD1", "I changed this");
    const dest = join2(PRE, edited);
    const r = scenario({ src: NEW, dest, history: hist(["## OLD1", O1]), aliases: aliasFile(["## OLD1", "## NEW"]) });
    assert.equal(r.dest, dest);
    assert.match(r.stderr, /"## OLD1"/);
  });

  test("current heading present AND a pristine predecessor: the predecessor is removed", () => {
    const dest = join2(PRE, O1, NEW, C);
    const r = scenario({ src: NEW, dest, history: hist(["## OLD1", O1]), aliases: aliasFile(["## OLD1", "## NEW"]) });
    assert.equal(r.dest, join2(PRE, NEW, C));
    assert.match(r.out, /1 stale removed/);
  });

  test("current heading present, predecessor edited: predecessor kept with a warning", () => {
    const edited = sec("## OLD1", "I changed this");
    const dest = join2(PRE, edited, NEW);
    const r = scenario({ src: NEW, dest, history: hist(["## OLD1", O1]), aliases: aliasFile(["## OLD1", "## NEW"]) });
    assert.equal(r.dest, dest);
    assert.match(r.stderr, /left in place/);
  });

  // Two predecessors of ## NEW, aliased in either order; `dest` is the user's guidance file.
  const twoPredecessors = (order, dest) => {
    const pairs = [["## OLD1", "## NEW"], ["## OLD2", "## NEW"]];
    if (order === "reversed") pairs.reverse();
    return scenario({ src: NEW, dest, history: hist(["## OLD1", O1], ["## OLD2", O2]), aliases: aliasFile(...pairs) });
  };

  for (const order of ["forward", "reversed"]) {
    test(`two pristine predecessors (${order} alias order): first in dest order replaced, other deleted`, () => {
      const dest = join2(PRE, O1, B, O2, C);
      const r = twoPredecessors(order, dest);
      assert.equal(r.dest, join2(PRE, NEW, B, C));
    });

    test(`pristine + edited predecessor (${order} alias order): nothing changes`, () => {
      const edited = sec("## OLD2", "edited by the user");
      const dest = join2(PRE, O1, B, edited);
      const r = twoPredecessors(order, dest);
      assert.equal(r.dest, dest);
      assert.match(r.stderr, /"## OLD2"/);
    });
  }

  test("an alias whose old heading is itself shipped is ignored", () => {
    const dest = join2(PRE, B);
    const r = scenario({ src: join2(NEW, B), dest, history: hist(["## B", B]), aliases: aliasFile(["## B", "## NEW"]) });
    assert.equal(r.dest, join2(PRE, B, NEW));
  });
});

describe("retired sections (shipped guidance that was withdrawn)", () => {
  const retired = "# sections Manta no longer ships\n## B\n";

  test("a pristine Manta copy of a retired section is removed, its neighbours stay byte for byte, and the manifest forgets it", () => {
    const dest = join2(PRE, A_OLD, B, C);
    const r = scenario({ src: A_NEW, dest, history: hist(["## A", A_OLD], ["## B", B]), retired });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.dest, join2(PRE, A_NEW, C));
    assert.ok(!r.manifest.includes("## B"), r.manifest);
    assert.match(r.out, /1 stale removed/);
  });

  test("known through the manifest alone (no history) counts as pristine too", () => {
    const r = scenario({ src: A_NEW, dest: join2(PRE, B, C), manifest: `## B\t${hashOf(B)}\n`, retired });
    assert.equal(r.dest, join2(PRE, C, A_NEW), "B gone, the shipped A appended");
    assert.ok(!r.manifest.includes("## B"));
  });

  test("a section the user edited, or wrote under that heading themselves, is left alone with a warning", () => {
    const mine = sec("## B", "my own wording");
    const dest = join2(PRE, A_NEW, mine, C);
    const r = scenario({ src: A_NEW, dest, history: hist(["## B", B]), retired });
    assert.equal(r.dest, dest);
    assert.match(r.stderr, /retired.*"## B"|"## B".*retired/);
    const unknown = scenario({ src: A_NEW, dest, retired }); // no history, no manifest: can't prove it is ours
    assert.equal(unknown.dest, dest);
  });

  test("a heading that is still in the shipped file is never removed (the shipped file wins over the retired list)", () => {
    const r = scenario({ src: join2(A_NEW, B), dest: join2(PRE, A_NEW, B), history: hist(["## B", B]), retired });
    assert.equal(r.dest, join2(PRE, A_NEW, B));
  });

  test("an absent retired heading, comment lines and a missing retired file change nothing; a second run is a no-op", () => {
    const dest = join2(PRE, A_NEW, C);
    assert.equal(scenario({ src: A_NEW, dest, retired }).dest, dest);
    assert.equal(scenario({ src: A_NEW, dest }).dest, dest);
    const twice = scenario({ src: A_NEW, dest: join2(PRE, A_NEW, B), history: hist(["## B", B]), retired, runs: 2 });
    assert.equal(twice.dest, join2(PRE, A_NEW));
    assert.match(twice.results[1].out, /already current/);
  });

  test("the last section of the file can be retired too (no trailing blank line left behind)", () => {
    const r = scenario({ src: A_NEW, dest: join2(PRE, A_NEW, B), history: hist(["## B", B]), retired });
    assert.equal(r.dest, join2(PRE, A_NEW));
  });

  test("the shipped retired list never names a heading the shipped file still has", () => {
    const file = join(REPO, "docs/opencode-tools/GUIDANCE.retired");
    const current = new Set(parseSections(readFileSync(join(REPO, "docs/opencode-tools/GUIDANCE.md"), "utf8")).map((x) => x.heading));
    const names = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("## ")) : [];
    for (const h of names) assert.ok(!current.has(h), `retired but still shipped: ${h}`);
  });
});

describe("the retired cto_fact section (the Adaptive CTO was removed)", () => {
  // The last shipped copy of the section, verbatim (its hash is asserted to be in GUIDANCE.history below, so this is a version Manta shipped).
  const CTO_FACT_SECTION = `## manta cto_fact — Adaptive CTO blackboard (BET-1390)

You have a \`cto_fact\` tool (global opencode custom tool) that proposes a
short, evidence-backed *fact* about a project onto the Adaptive CTO blackboard
(spec §6.2). Facts are the CTO's durable cross-session memory — they are
surfaced later to new sessions and delegate jobs as §6.9 spawn-context, so
recording a root cause, a settled decision, or a blocker you hit makes it
survive your session ending. Install/update is a COPY, never a symlink:
\`cp <repo>/docs/opencode-tools/cto-fact.ts ~/.config/opencode/tools/cto-fact.ts\`
and \`cp <repo>/docs/opencode-tools/manta-auth.ts
~/.config/opencode/tools/manta-auth.ts\` (the shared \`./manta-auth\` import),
then \`systemctl --user restart opencode-serve\`.

Reach for \`cto_fact\` when a concrete fact about the project is worth
preserving: the current state of a subsystem, a blocker with its cause, a
decision and why, a theory to track, something that must not regress, or an
anomaly you saw. Use concise kinds (\`status\` / \`blocker\` / \`decision\` /
\`theory\` / \`invariant\` / \`anomaly\`). **Every proposal requires at least one
\`refs\` evidence pointer** (a message id, commit sha, file path, or issue key) —
a proposal with no refs is rejected, so attach evidence to your claim.
\`supersedes\` lets you state that a new fact revises an earlier one; keep
statements ≤ 200 characters. It is a thin registrar: the server owns the
durable queue and the gatekeeper, and returns the gatekeeper verdict (or a
"queued" note when the judge is still deciding — it resolves regardless).
`;
  const shipped = (name) => readFileSync(join(REPO, "docs/opencode-tools", name), "utf8");
  const sectionOf = (heading) => parseSections(shipped("GUIDANCE.md")).find((x) => x.heading === heading);

  test("the fixture is a version Manta shipped, and the section is retired and no longer shipped", () => {
    const [{ heading, hash }] = parseSections(CTO_FACT_SECTION);
    assert.ok(shipped("GUIDANCE.history").split("\n").includes(`${heading}\t${hash}`), "in GUIDANCE.history");
    assert.ok(shipped("GUIDANCE.retired").split("\n").includes(heading), "in GUIDANCE.retired");
    assert.equal(sectionOf(heading), undefined, "not in GUIDANCE.md");
    assert.doesNotMatch(shipped("GUIDANCE.md"), /cto_fact|send_to_cto|cto_verdict/);
  });

  test("an unedited copy in a box's AGENTS.md is removed; the shipped boundaries and a user's own section stay byte for byte", () => {
    const boundaries = parseSections(shipped("GUIDANCE.md"))[0];
    assert.ok(boundaries);
    const keep = join2(boundaries.canonical, C);
    const dest = join2(PRE, CTO_FACT_SECTION, keep);
    const r = scenario({ src: shipped("GUIDANCE.md"), dest, history: shipped("GUIDANCE.history"), retired: shipped("GUIDANCE.retired") });
    assert.match(r.stdout, /finished/);
    assert.doesNotMatch(r.dest, /cto_fact|Adaptive CTO/);
    assert.equal(r.dest, join2(PRE, keep));
  });

  test("an edited copy is left alone, with a warning", () => {
    const edited = CTO_FACT_SECTION.replace("Reach for", "My own words: reach for");
    const r = scenario({ src: shipped("GUIDANCE.md"), dest: join2(PRE, edited), history: shipped("GUIDANCE.history"), retired: shipped("GUIDANCE.retired") });
    assert.ok(r.dest.includes("My own words"), "user's edit kept");
    assert.match(r.stderr, /retired/);
  });
});

describe("history freshness", () => {
  test("every section of the current guidance file is in GUIDANCE.history (run `node scripts/release/guidance-history.mjs`)", () => {
    const current = historyLines(readFileSync(join(REPO, "docs/opencode-tools/GUIDANCE.md"), "utf8"));
    const history = new Set(readFileSync(join(REPO, "docs/opencode-tools/GUIDANCE.history"), "utf8").split("\n"));
    const missing = current.filter((l) => !history.has(l));
    assert.deepEqual(
      missing.map((l) => l.split("\t")[0]),
      [],
      "docs/opencode-tools/GUIDANCE.md changed without regenerating GUIDANCE.history — run `node scripts/release/guidance-history.mjs` and commit the result",
    );
  });

  test("GUIDANCE.history is sorted and unique", () => {
    const lines = readFileSync(join(REPO, "docs/opencode-tools/GUIDANCE.history"), "utf8").split("\n").filter(Boolean);
    assert.deepEqual(lines, [...new Set(lines)].sort());
    for (const l of lines) assert.match(l, /^## .+\t[0-9a-f]{64}$/);
  });

  test("mergeHistory never drops a line", () => {
    const existing = ["## Gone\t" + "a".repeat(64), "## Keep\t" + "b".repeat(64)];
    const merged = mergeHistory(existing, ["## Keep\t" + "b".repeat(64), "## New\t" + "c".repeat(64)]);
    for (const l of existing) assert.ok(merged.includes(l));
    assert.deepEqual(merged, [...new Set(merged)].sort());
  });

  test("regenerating over a committed history removes nothing and picks up every committed version", () => {
    // A throwaway repo, so this holds on a checkout with no .git (a VM tarball) or a shallow one.
    const root = tmp("manta-guidance-git-");
    const git = (...args) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
      assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    };
    const dir = join(root, "docs", "opencode-tools");
    mkdirSync(dir, { recursive: true });
    git("init", "-q");
    const V1 = sec("## A", "first");
    const V2 = join2(sec("## A", "second"), sec("## B", "new section"));
    writeFileSync(join(dir, "GUIDANCE.md"), V1);
    git("add", "-A");
    git("commit", "-q", "-m", "v1");
    writeFileSync(join(dir, "GUIDANCE.md"), V2);
    git("add", "-A");
    git("commit", "-q", "-m", "v2");
    const gone = "## Gone\t" + "a".repeat(64); // in the committed history, in no committed version
    writeFileSync(join(dir, "GUIDANCE.history"), gone + "\n");
    const r = generate({ root, write: false });
    assert.equal(r.versions, 2);
    assert.ok(r.merged.includes(gone), "an existing history line is never dropped");
    for (const l of [...historyLines(V1), ...historyLines(V2)]) assert.ok(r.merged.includes(l), `missing: ${l}`);
  });

  test("every heading that disappeared from history is either aliased or deliberately removed", () => {
    // Every alias must point at a section the file still ships; a heading with no alias is a section that was dropped (boxes keep their copy).
    const aliases = readFileSync(join(REPO, "docs/opencode-tools/GUIDANCE.aliases"), "utf8").split("\n").filter((l) => l !== "" && !l.startsWith("#"));
    const current = new Set(parseSections(readFileSync(join(REPO, "docs/opencode-tools/GUIDANCE.md"), "utf8")).map((s) => s.heading));
    for (const l of aliases) {
      const [oldH, newH] = l.split("\t");
      assert.ok(oldH && newH, `bad alias line: ${l}`);
      assert.ok(current.has(newH), `alias target is not a current heading: ${newH}`);
      assert.ok(!current.has(oldH), `alias source is still a current heading: ${oldH}`);
    }
  });
});

describe("lifecycle (behavioural): the new sync actually runs on update/install", () => {
  // The function as it was on origin/main before this change: append-only.
  const OLD_LIB = `
sync_opencode_guidance() {
  local src="$1" dest="$2" tmp changed=0 section="" heading="" line
  tmp="$(mktemp "\${TMPDIR:-/tmp}/manta-agents.XXXXXX")"
  [ -f "$dest" ] && cat "$dest" > "$tmp"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      '##'*)
        if [ -n "$section" ] && ! grep -qFx -- "$heading" "$dest" 2>/dev/null; then
          [ -s "$tmp" ] && printf '\\n' >> "$tmp"; printf '%s' "$section" >> "$tmp"; changed=1
        fi
        heading="$line"; section="$line
" ;;
      *) section="\${section}\${line}
" ;;
    esac
  done < "$src"
  if [ -n "$section" ] && ! grep -qFx -- "$heading" "$dest" 2>/dev/null; then
    [ -s "$tmp" ] && printf '\\n' >> "$tmp"; printf '%s' "$section" >> "$tmp"; changed=1
  fi
  if [ "$changed" = "1" ]; then mv "$tmp" "$dest"; ok "OLD sync appended"; else rm -f "$tmp"; ok "OLD sync: current"; fi
}
`;

  function payload(root, { lib = RELEASE_LIB } = {}) {
    const home = join(root, "home");
    mkdirSync(join(home, "scripts", "lib"), { recursive: true });
    mkdirSync(join(home, "docs", "opencode-tools"), { recursive: true });
    copyFileSync(lib, join(home, "scripts", "lib", "release.sh"));
    writeFileSync(join(home, "docs", "opencode-tools", "GUIDANCE.md"), join2(A_NEW, B));
    writeFileSync(join(home, "docs", "opencode-tools", "GUIDANCE.history"), hist(["## A", A_OLD]));
    return home;
  }

  const selfUpdate = readFileSync(join(HERE, "..", "self-update.sh"), "utf8");
  const installSh = readFileSync(join(HERE, "..", "install.sh"), "utf8");
  const resourceBlock = selfUpdate.match(/if \[ "\$PAYLOAD_REPLACED" = "1" \] && \[ -f "\$MANTA_HOME\/scripts\/lib\/release\.sh" \]; then\n[\s\S]*?\nfi\n/);
  // the line an ALREADY INSTALLED box's self-update.sh has (it runs, from the old release, for the update that brings the rename)
  const LEGACY_CALL = 'sync_opencode_guidance "$MANTA_HOME/docs/opencode-tools/AGENTS.md" "${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}/AGENTS.md"';
  const syncCall = selfUpdate.match(/^sync_opencode_guidance "\$MANTA_HOME\/docs\/opencode-tools\/GUIDANCE\.md".*$/m);
  const installBlock = installSh.match(/ {2}if \[ -f "\$OPENCODE_TOOLS_SRC\/GUIDANCE\.md" \]; then\n[\s\S]*?\n {2}fi\n/);

  test("harness extracted the real self-update.sh and install.sh snippets", () => {
    assert.ok(resourceBlock, "self-update.sh re-source block not found");
    assert.ok(syncCall, "self-update.sh sync call not found");
    assert.ok(installBlock, "install.sh guidance block not found");
  });

  test("self-update.sh re-sources the lib AFTER the payload swap and BEFORE the guidance sync", () => {
    const swap = selfUpdate.indexOf("replace_release_payload ");
    const resource = selfUpdate.indexOf('if [ "$PAYLOAD_REPLACED" = "1" ] && [ -f "$MANTA_HOME/scripts/lib/release.sh" ]');
    const call = selfUpdate.indexOf('sync_opencode_guidance "$MANTA_HOME/docs/opencode-tools/GUIDANCE.md"');
    assert.ok(swap > 0 && resource > swap && call > resource);
  });

  test("install.sh sources the lib from the extracted payload before calling the guidance sync", () => {
    assert.ok(installBlock[0].indexOf('. "$MANTA_HOME/scripts/lib/release.sh"') < installBlock[0].indexOf('sync_opencode_guidance "$OPENCODE_TOOLS_SRC'));
    assert.ok(!/sync_opencode_guidance\(\)/.test(installSh), "install.sh must not carry an inline copy of the sync");
  });

  function updateHarness(root, home, { payloadReplaced, legacyCall = false }) {
    const cfg = join(root, "cfg");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "AGENTS.md"), join2(PRE, A_OLD));
    // The "running" self-update.sh sourced the OLD lib before the swap: simulate with the OLD function,
    // then the swap puts the NEW lib on disk (payload()), then the script's own re-source block runs.
    const oldLib = join(root, "old-lib.sh");
    writeFileSync(oldLib, OLD_LIB);
    const script = `set -euo pipefail
${HELPERS}
MANTA_HOME='${home}'
export MANTA_STATE_HOME='${join(root, "state")}'
export OPENCODE_CONFIG_DIR='${cfg}'
. '${oldLib}'
PAYLOAD_REPLACED=${payloadReplaced ? 1 : 0}
${resourceBlock[0]}
${legacyCall ? LEGACY_CALL : syncCall[0]}
echo finished`;
    const r = bash(script);
    return { ...r, dest: readFileSync(join(cfg, "AGENTS.md"), "utf8") };
  }

  test("(a) update: OLD in-memory lib + payload swap + the real re-source block → the NEW sync runs", () => {
    const root = tmp();
    const home = payload(root);
    const r = updateHarness(root, home, { payloadReplaced: true });
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /finished/);
    assert.equal(r.dest, join2(PRE, A_NEW, B), "stale section refreshed in place and missing one appended");
    assert.doesNotMatch(r.out, /OLD sync/);
  });

  test("(a') an installed box's OLD self-update.sh still names docs/opencode-tools/AGENTS.md: the release has only GUIDANCE.md, and the box still converges in that one update", () => {
    const root = tmp();
    const home = payload(root);
    assert.ok(!existsSync(join(home, "docs", "opencode-tools", "AGENTS.md")), "the new release no longer ships the old path");
    const r = updateHarness(root, home, { payloadReplaced: true, legacyCall: true });
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /finished/);
    assert.doesNotMatch(r.out, /source not found/);
    assert.equal(r.dest, join2(PRE, A_NEW, B), "stale section refreshed in place and missing one appended, from the new file");
  });

  test("(a'') the same legacy call with a history/aliases/retired file beside the NEW source: they are honoured", () => {
    const root = tmp();
    const home = payload(root);
    writeFileSync(join(home, "docs", "opencode-tools", "GUIDANCE.retired"), "## C\n");
    writeFileSync(join(root, "cfg-seed"), "");
    const cfg = join(root, "cfg");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "AGENTS.md"), join2(PRE, A_OLD, C));
    const old = join(home, "docs", "opencode-tools", "GUIDANCE.history");
    writeFileSync(old, hist(["## A", A_OLD], ["## C", C]));
    const script = `set -euo pipefail
${HELPERS}
MANTA_HOME='${home}'
export MANTA_STATE_HOME='${join(root, "state")}'
export OPENCODE_CONFIG_DIR='${cfg}'
. '${join(home, "scripts", "lib", "release.sh")}'
${LEGACY_CALL}
echo finished`;
    const r = bash(script);
    assert.equal(r.status, 0, r.out);
    assert.equal(readFileSync(join(cfg, "AGENTS.md"), "utf8"), join2(PRE, A_NEW, B));
  });

  test("a call naming a missing source that has no GUIDANCE.md beside it warns and changes nothing (as before)", () => {
    const root = tmp();
    const cfg = join(root, "cfg");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(join(root, "empty"));
    writeFileSync(join(cfg, "AGENTS.md"), PRE);
    const r = bash(`set -euo pipefail
${HELPERS}
source '${RELEASE_LIB}'
export MANTA_STATE_HOME='${join(root, "state")}'
sync_opencode_guidance '${join(root, "empty", "AGENTS.md")}' '${join(cfg, "AGENTS.md")}'
echo finished`);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stderr, /source not found/);
    assert.equal(readFileSync(join(cfg, "AGENTS.md"), "utf8"), PRE);
  });

  test("(a) control: without the re-source the OLD function runs and the stale section stays (proves the harness discriminates)", () => {
    const root = tmp();
    const home = payload(root);
    const r = updateHarness(root, home, { payloadReplaced: false });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /OLD sync appended/);
    assert.ok(r.dest.includes("old text of A"), "old behaviour leaves the stale section in place");
  });

  test("(b) piped install: no lib sourced up front → the guidance block sources the payload lib and the NEW sync runs", () => {
    const root = tmp();
    const home = payload(root);
    const cfg = join(root, "cfg");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "AGENTS.md"), join2(PRE, A_OLD));
    const script = `set -euo pipefail
${HELPERS}
MANTA_HOME='${home}'
export MANTA_STATE_HOME='${join(root, "state")}'
OPENCODE_TOOLS_SRC="$MANTA_HOME/docs/opencode-tools"
OPENCODE_AGENTS='${join(cfg, "AGENTS.md")}'
! declare -F sync_opencode_guidance >/dev/null 2>&1
${installBlock[0]}
echo finished`;
    const r = bash(script);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /finished/);
    assert.equal(readFileSync(join(cfg, "AGENTS.md"), "utf8"), join2(PRE, A_NEW, B));
  });
});

describe("trimmed guidance (sections that only repeated a tool description are no longer shipped)", () => {
  const shipped = (name) => readFileSync(join(REPO, "docs/opencode-tools", name), "utf8");
  // Two sections Manta used to ship, verbatim (their hashes are asserted to be in GUIDANCE.history, so a box can hold them pristine).
  const OLD_PROGRESS = `## manta progress

\`progress_report\` records durable, session-scoped "where are we right now" status
on a long-running turn (especially a background job): a live label on the job card
instead of an opaque "Ruminating…". **It is ambient and anti-narration.** Report at
**plan boundaries**, not per action; no more than roughly once a minute; each call
replaces the previous state. It does **NOT** notify the user — use \`notify\` for
that. Set \`state:"blocked"\` only when you have genuinely stopped and need a human
decision.
`;
  const OLD_LINKS = `## Manta session links

When an orchestrator drives sessions through opencode's HTTP API, call
\`session_link({sessionId})\` once per driven session so the sidebar nests it under
this conversation. \`session_unlink({sessionId})\` removes that explicit edge,
making it a top-level row unless an authoritative job caller or opencode parent
still owns its placement. Both tools return promptly.
`;
  const STUBS = "## manta progress\nSee the tool description.\n\n## manta scheduled tasks\nSee the tool description.\n";
  const sync = (over) => scenario({ src: shipped("GUIDANCE.md"), history: shipped("GUIDANCE.history"), aliases: shipped("GUIDANCE.aliases"), retired: shipped("GUIDANCE.retired"), ...over });

  test("the fixtures are versions Manta shipped; their headings are no longer shipped and are retired", () => {
    const history = shipped("GUIDANCE.history").split("\n");
    const current = parseSections(shipped("GUIDANCE.md")).map((x) => x.heading);
    for (const text of [OLD_PROGRESS, OLD_LINKS]) {
      const [{ heading, hash }] = parseSections(text);
      assert.ok(history.includes(`${heading}\t${hash}`), `${heading} in GUIDANCE.history`);
      assert.ok(!current.includes(heading), `${heading} still shipped`);
      assert.ok(shipped("GUIDANCE.retired").split("\n").includes(heading), `${heading} not retired`);
    }
  });

  test("every heading Manta ever shipped and no longer ships is retired (a dropped section can't become sticky on boxes)", () => {
    const current = new Set(parseSections(shipped("GUIDANCE.md")).map((x) => x.heading));
    const retired = new Set(shipped("GUIDANCE.retired").split("\n"));
    const missing = [...new Set(shipped("GUIDANCE.history").split("\n").filter(Boolean).map((l) => l.split("\t")[0]))].filter((h) => !current.has(h) && !retired.has(h));
    assert.deepEqual(missing, [], "add these to docs/opencode-tools/GUIDANCE.retired");
  });

  test("a fresh install gets only the short guidance", () => {
    const r = sync({ dest: undefined });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.dest, shipped("GUIDANCE.md"));
    assert.ok(r.dest.length < 1024, `${r.dest.length} bytes`);
  });

  test("an update over a trimmed live file adds nothing and changes nothing", () => {
    const [boundaries] = parseSections(shipped("GUIDANCE.md"));
    const dest = join2(PRE, C, boundaries.canonical);
    const r = sync({ dest, runs: 2 });
    for (const run of r.results) {
      assert.equal(run.status, 0, run.out);
      assert.match(run.out, /already current/);
      assert.doesNotMatch(run.out, /added|refreshed|removed/);
      assert.equal(run.stderr, "", "no warning");
    }
    assert.equal(r.dest, dest);
  });

  test("stub headings the user wrote for the dropped sections are kept, with a warning; deleting them later adds nothing back", () => {
    const [boundaries] = parseSections(shipped("GUIDANCE.md"));
    const withStubs = join2(PRE, STUBS, boundaries.canonical);
    const first = sync({ dest: withStubs });
    assert.equal(first.dest, withStubs);
    assert.match(first.stderr, /"## manta progress" is retired, but you edited it/);
    assert.match(first.stderr, /"## manta scheduled tasks" is retired, but you edited it/);
    const withoutStubs = join2(PRE, boundaries.canonical);
    const second = sync({ dest: withoutStubs });
    assert.equal(second.dest, withoutStubs, "the next update puts nothing back");
    assert.equal(second.stderr, "");
  });

  test("a box's unedited copies of the dropped sections are removed; the shipped section and the user's own text stay byte for byte", () => {
    const [boundaries] = parseSections(shipped("GUIDANCE.md"));
    const dest = join2(PRE, OLD_PROGRESS, C, OLD_LINKS, boundaries.canonical);
    const r = sync({ dest, runs: 2 });
    assert.equal(r.results[0].status, 0, r.results[0].out);
    assert.match(r.results[0].out, /2 stale removed/);
    assert.equal(r.dest, join2(PRE, C, boundaries.canonical));
    assert.equal(r.stderr, "", "no warning");
    assert.match(r.results[1].out, /already current/);
  });

  test("an edited copy of a dropped section is kept, with a warning, while the unedited one next to it is removed", () => {
    const [boundaries] = parseSections(shipped("GUIDANCE.md"));
    const edited = OLD_PROGRESS.replace("Report at", "My own words: report at");
    const dest = join2(PRE, edited, OLD_LINKS, boundaries.canonical);
    const r = sync({ dest });
    assert.equal(r.dest, join2(PRE, edited, boundaries.canonical));
    assert.match(r.stderr, /"## manta progress" is retired, but you edited it/);
  });

  test("an older box with only the old sections: they are removed and the short section is added", () => {
    const [boundaries] = parseSections(shipped("GUIDANCE.md"));
    const r = sync({ dest: join2(PRE, OLD_PROGRESS, OLD_LINKS) });
    assert.equal(r.dest, join2(PRE, boundaries.canonical));
  });
});

describe("the size of the shipped guidance", () => {
  test("GUIDANCE.md stays within its byte budget (every session on every box pays for it)", () => {
    const size = readFileSync(join(REPO, "docs/opencode-tools/GUIDANCE.md")).length;
    assert.ok(size <= GUIDANCE_BUDGET_BYTES, `GUIDANCE.md is ${size} bytes; the budget is ${GUIDANCE_BUDGET_BYTES}`);
  });
});
