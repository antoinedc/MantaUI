#!/usr/bin/env node
// prebuilt-deps.mjs — build a release tree's production node_modules with its vendored Node.
//
// The ONE place that does it: scripts/release/pack.mjs imports `runPrebuiltDeps` for every release
// tarball, and the macOS install smoke runs this file's CLI to give the published tarball it tests
// against the dependencies of the source under test (the checkout's package.json + lockfile).
//
//   node scripts/release/prebuilt-deps.mjs --dest <release dir holding runtime/node>

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { cp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function fail(msg) {
  throw new Error(msg);
}

// Run `npm ci --omit=dev` IN the stage dir, using the VENDORED node's ABI.
// This is the load-bearing step for the "self-contained tarball" promise:
// node-pty's native binding compiles here, against the same Node binary the
// box will run it under, so the .node file loads on first `node src/server/index.mjs`
// without a second compile pass.
export async function runPrebuiltDeps(stageDir, { log, ok }) {
  const stageNpm = join(stageDir, "runtime", "node", "bin", "npm");
  if (!existsSync(stageNpm)) {
    fail(`vendored npm missing — expected ${stageNpm} (the tarball's bin/ layout may have changed)`);
  }

  log(`Installing production deps with vendored npm (--omit=dev)…`);
  const r = spawnSync(stageNpm, ["ci", "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: stageDir,
    stdio: "inherit",
    // PATH-prefix the vendored node bin so any npm subprocesses (e.g. node-gyp
    // for node-pty) find the matching ABI. Without this, on a pack box where
    // /usr/bin/node is a different major than the vendored 24.19.0, the
    // binding compiles against the system ABI and refuses to load.
    env: {
      ...process.env,
      PATH: `${join(stageDir, "runtime", "node", "bin")}:${process.env.PATH ?? ""}`,
    },
  });
  if (r.status !== 0) fail("vendored npm ci failed");

  // Sanity: the box must be able to LOAD node-pty's native binding, because
  // every terminal surface on the box dies without it.
  //
  // This deliberately checks loadability, not the presence of a particular
  // file. node-pty does not always compile: since 1.1.0 it SHIPS prebuilt
  // bindings for darwin and win32 in `prebuilds/<platform>-<arch>/`, and its
  // install script (`node scripts/prebuild.js || node-gyp rebuild`) skips the
  // compile entirely when a prebuild for the current platform exists — its
  // post-install step then deletes `build/Release` outright. Linux has no
  // prebuild, so it still compiles. The old check asserted `build/Release`
  // existed and so was structurally unsatisfiable on macOS: the darwin-arm64
  // release leg failed on a perfectly good tree while the Linux legs passed.
  //
  // Requiring the module through the VENDORED node is both simpler and
  // stronger than any file check — it proves the exact binary the box will run
  // can load this binding (right ABI, executable bit intact, prebuild or
  // compile, we don't care which).
  // Repair node-pty's prebuilt `spawn-helper` before probing.
  //
  // On Unix, node-pty EXECS a small `spawn-helper` binary that sits next to the
  // binding it loaded. npm does not preserve the executable bit for files that
  // aren't declared as package `bin` entries, node-pty ships this one inside
  // `prebuilds/`, and nothing in its install scripts chmods it — so as
  // installed, the darwin prebuild is mode 0644 and every attempt to open a
  // terminal on the box would fail with EACCES. (Linux is unaffected: it has no
  // prebuild, so node-gyp compiles the helper and marks it executable.)
  // We restore the bit here, on the tree that is about to be tarred; the probe
  // below then re-asserts it, so if upstream ever changes this we fail loudly
  // instead of shipping a box with no terminals.
  for (const dir of ["build/Release", "build/Debug", "prebuilds"]) {
    const base = join(stageDir, "node_modules", "node-pty", dir);
    if (!existsSync(base)) continue;
    const found = spawnSync("sh", ["-c", `find ${base} -name spawn-helper -type f`], {
      encoding: "utf8",
    });
    for (const helper of (found.stdout ?? "").split("\n").filter(Boolean)) {
      if (statSync(helper).mode & 0o111) continue;
      chmodSync(helper, 0o755);
      log(`restored the executable bit on ${helper.slice(stageDir.length + 1)} (npm drops it)`);
    }
  }

  const probe = spawnSync(
    join(stageDir, "runtime", "node", "bin", "node"),
    [
      "-e",
      "const pty = require('node-pty');" +
        "if (typeof pty.spawn !== 'function') throw new Error('node-pty loaded without spawn()');" +
        // node-pty resolves its binding from build/Release, build/Debug, then
        // prebuilds/<platform>-<arch> — report which one won, so a release log
        // says whether this arch shipped a compile or a prebuild.
        "const fs = require('node:fs'), path = require('node:path');" +
        "const root = path.dirname(require.resolve('node-pty/package.json'));" +
        "const dirs = ['build/Release', 'build/Debug', `prebuilds/${process.platform}-${process.arch}`];" +
        "const found = dirs.find((d) => fs.existsSync(path.join(root, d, 'pty.node')));" +
        // On Unix node-pty forks a `spawn-helper` binary that sits next to
        // pty.node. It is useless without its executable bit, and a lost mode
        // bit would only surface as "the box opens no terminals" long after
        // release — so check it here, where the tree is still on disk.
        "const helper = found && path.join(root, found, 'spawn-helper');" +
        "if (helper && fs.existsSync(helper) && !(fs.statSync(helper).mode & 0o111)) {" +
        "  throw new Error(`spawn-helper is not executable: ${helper}`);" +
        "}" +
        "console.log(found ?? 'unknown location');",
    ],
    { cwd: stageDir, encoding: "utf8" },
  );
  if (probe.status !== 0) {
    fail(
      `node-pty does not load under the vendored Node — the box would have no terminals.\n` +
        `${(probe.stderr || probe.stdout || "").trim()}`,
    );
  }
  ok(`production deps installed; node-pty loads (binding from ${probe.stdout.trim()}).`);
}

export async function installCheckoutDeps(repoRoot, dest, out) {
  for (const file of ["package.json", "package-lock.json"]) {
    await cp(join(repoRoot, file), join(dest, file));
  }
  await runPrebuiltDeps(dest, out);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, dest] = process.argv.slice(2);
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const print = (msg) => process.stdout.write(`${msg}\n`);
  try {
    if (flag !== "--dest" || !dest) fail("usage: prebuilt-deps.mjs --dest <dir>");
    await installCheckoutDeps(repoRoot, resolve(dest), { log: print, ok: print });
  } catch (e) {
    process.stderr.write(`✗ ${e?.message ?? e}\n`);
    process.exit(1);
  }
}
