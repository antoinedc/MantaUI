// glibc-floor.mjs — fail a Linux release whose native bindings need a newer glibc than the oldest system we support.
//
// pack.mjs's "does node-pty load" probe runs on the build machine, so it cannot see this: 1.5.0's x64 binding was
// compiled on Ubuntu 26.04, needed GLIBC_2.42 and left every Ubuntu 24.04 box without terminals (#260).

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// Ubuntu 22.04.
const FLOOR = [2, 35];
// ELF e_machine, at byte 18.
const ELF_MACHINE = { x64: 62, arm64: 183 };

function newestGlibc(buf) {
  let newest = null;
  for (const [, major, minor] of buf.toString("latin1").matchAll(/GLIBC_(\d+)\.(\d+)/g)) {
    const v = [Number(major), Number(minor)];
    if (!newest || v[0] > newest[0] || (v[0] === newest[0] && v[1] > newest[1])) newest = v;
  }
  return newest;
}

/**
 * Check every Linux `.node` binding of `arch` (x64 | arm64) under `root`. Bindings shipped for other platforms are
 * skipped. Returns how many were checked; throws when one is too new, or when there was none to check.
 */
export async function checkGlibcFloor(root, arch) {
  let checked = 0;
  const tooNew = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".node")) continue;
    const file = join(entry.parentPath, entry.name);
    const buf = await readFile(file);
    if (buf.toString("latin1", 0, 4) !== "\x7fELF" || buf.readUInt16LE(18) !== ELF_MACHINE[arch]) continue;
    checked++;
    const v = newestGlibc(buf);
    if (v && (v[0] > FLOOR[0] || (v[0] === FLOOR[0] && v[1] > FLOOR[1]))) {
      tooNew.push(`${file.slice(root.length + 1)} needs GLIBC_${v.join(".")}`);
    }
  }
  if (tooNew.length) {
    throw new Error(
      `native bindings need a newer glibc than ${FLOOR.join(".")} — build on an older Linux:\n  ${tooNew.join("\n  ")}`,
    );
  }
  if (!checked) throw new Error(`no linux-${arch} .node binding under ${root} — nothing was checked`);
  return checked;
}
