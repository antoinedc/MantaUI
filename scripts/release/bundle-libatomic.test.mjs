// Node 26's Linux binaries need libatomic.so.1, which stock Ubuntu <= 24.04 and Debian <= 12 servers don't have (#240).
// Node 24's don't link it at all, so there is nothing to ship (#434).
// The real loader behaviour is checked on every release by check-bare-node.sh; here the pack step's decisions.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleLibatomic } from "./bundle-libatomic.mjs";

// A stage with a fake node, a pack box with its own libatomic, and a fake ldd/patchelf that behave like the real loader:
// the library comes from the system until the binary's library path points at lib/.
function fixture(t, { needsLib = true, systemLib = true, patchelf = true, patchTakes = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-atomic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nodeDir = join(root, "runtime", "node");
  mkdirSync(join(nodeDir, "bin"), { recursive: true });
  writeFileSync(join(nodeDir, "bin", "node"), "elf");
  const system = join(root, "system-libatomic.so.1");
  if (systemLib) writeFileSync(system, "atomic-bytes");

  let rpath = null;
  const run = (cmd, args) => {
    if (cmd === "patchelf") {
      if (!patchelf) return { status: null, error: new Error("spawn patchelf ENOENT"), stdout: "", stderr: "" };
      assert.equal(args.at(-1), join(nodeDir, "bin", "node"));
      if (args[0] === "--print-needed") {
        const needed = [...(needsLib ? ["libatomic.so.1"] : []), "libdl.so.2", "libc.so.6"];
        return { status: 0, stdout: `${needed.join("\n")}\n`, stderr: "" };
      }
      if (patchTakes) rpath = args[args.indexOf("--set-rpath") + 1];
      return { status: 0, stdout: "", stderr: "" };
    }
    assert.equal(cmd, "ldd");
    const libc = "\tlibc.so.6 => /lib/libc.so.6 (0x1)\n";
    if (!needsLib) return { status: 0, stdout: libc, stderr: "" };
    const found = rpath === "$ORIGIN/../lib" ? `${nodeDir}/bin/../lib/libatomic.so.1` : systemLib ? system : null;
    const line = found ? `${found} (0x00007f00)` : "not found";
    return { status: 0, stdout: `\tlibatomic.so.1 => ${line}\n${libc}`, stderr: "" };
  };
  return { nodeDir, run, rpath: () => rpath };
}

test("ships libatomic inside the runtime and points node at it", (t) => {
  const { nodeDir, run } = fixture(t);
  assert.equal(bundleLibatomic(nodeDir, { run }), true);
  assert.equal(readFileSync(join(nodeDir, "lib", "libatomic.so.1"), "utf8"), "atomic-bytes");
  assert.match(run("ldd", [join(nodeDir, "bin", "node")]).stdout, /runtime\/node\/bin\/\.\.\/lib\/libatomic/);
});

test("leaves a node that doesn't link libatomic as it is, even on a pack box that has the library", (t) => {
  const { nodeDir, run, rpath } = fixture(t, { needsLib: false });
  assert.equal(bundleLibatomic(nodeDir, { run }), false);
  assert.equal(existsSync(join(nodeDir, "lib")), false);
  assert.equal(rpath(), null);
});

test("fails the pack when the pack box has no libatomic to copy", (t) => {
  const { nodeDir, run } = fixture(t, { systemLib: false });
  assert.throws(() => bundleLibatomic(nodeDir, { run }), /libatomic1/);
});

test("fails the pack when patchelf is missing", (t) => {
  const { nodeDir, run } = fixture(t, { patchelf: false });
  assert.throws(() => bundleLibatomic(nodeDir, { run }), /patchelf.*ENOENT/);
});

test("fails the pack when node still loads the system's libatomic after patching", (t) => {
  const { nodeDir, run } = fixture(t, { patchTakes: false });
  assert.throws(() => bundleLibatomic(nodeDir, { run }), /does not load the bundled/);
});
