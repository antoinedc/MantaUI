// Ship libatomic.so.1 inside the Linux runtime (#240). Node 26's official Linux binaries need it and stock Ubuntu <= 24.04
// and Debian <= 12 servers don't have it. It has to travel in the tarball: an installed box runs its OLD updater for the
// update that brings the new Node, and that updater has no root to install a package.
// A Node that doesn't link it (24.x) is left as it is (#434): the binary decides, not its version.

import { copyFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const LIB = "libatomic.so.1";

function runTool(run, cmd, args) {
  const r = run(cmd, args);
  if (r.status !== 0) throw new Error(`${cmd} failed: ${r.error?.message ?? r.stderr?.trim() ?? `exit ${r.status}`}`);
  return r.stdout;
}

// Whether the binary itself lists libatomic among its NEEDED libraries.
function needsLib(run, nodeBin) {
  return runTool(run, "patchelf", ["--print-needed", nodeBin]).split("\n").includes(LIB);
}

// Where the loader finds libatomic for this binary, or null.
function resolvedLib(run, nodeBin) {
  const m = runTool(run, "ldd", [nodeBin]).match(/libatomic\.so\.1 => (\/.+) \(0x/);
  return m ? resolve(m[1]) : null;
}

// If bin/node needs libatomic: copies the pack box's copy (same arch: each Linux arch is packed natively) to <nodeDir>/lib,
// makes bin/node look there first and returns true. Otherwise changes nothing and returns false. Needs `patchelf` on the
// pack box. Throws rather than ship a runtime that depends on the box's copy.
export function bundleLibatomic(nodeDir, { run = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" }) } = {}) {
  const nodeBin = join(nodeDir, "bin", "node");
  if (!needsLib(run, nodeBin)) return false;
  const source = resolvedLib(run, nodeBin);
  if (!source) throw new Error(`the vendored node does not resolve ${LIB} on this machine — install libatomic1`);
  const bundled = resolve(nodeDir, "lib", LIB);
  mkdirSync(join(nodeDir, "lib"), { recursive: true });
  copyFileSync(source, bundled); // follows the .so.1 symlink
  runTool(run, "patchelf", ["--set-rpath", "$ORIGIN/../lib", nodeBin]);
  const after = resolvedLib(run, nodeBin);
  if (after !== bundled) throw new Error(`the vendored node does not load the bundled ${LIB} (loads ${after ?? "none"})`);
  return true;
}
