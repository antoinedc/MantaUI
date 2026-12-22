// The release must load on the oldest Linux we support, not only on the machine that built it (#260).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkGlibcFloor } from "./glibc-floor.mjs";

// The first 20 bytes of a 64-bit little-endian ELF shared object, then the version names as `.dynstr` holds them.
const ELF_X64 = 62;
const ELF_ARM64 = 183;
function elf(machine, ...names) {
  const header = Buffer.alloc(20);
  header.write("\x7fELF\x02\x01\x01", "latin1");
  header.writeUInt16LE(3, 16);
  header.writeUInt16LE(machine, 18);
  return Buffer.concat([header, Buffer.from(`\0${names.join("\0")}\0`, "latin1")]);
}

async function tree(t, files) {
  const root = await mkdtemp(join(tmpdir(), "glibc-floor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), body);
  }
  return root;
}

test("a binding that needs a glibc newer than 2.35 fails, naming the file and the version", async (t) => {
  const root = await tree(t, {
    "node-pty/build/Release/pty.node": elf(ELF_X64, "GLIBC_2.2.5", "GLIBC_2.42", "GLIBC_2.34"),
  });
  await assert.rejects(checkGlibcFloor(root, "x64"), /node-pty\/build\/Release\/pty\.node needs GLIBC_2\.42/);
});

test("bindings that need 2.34 or exactly 2.35 pass", async (t) => {
  const root = await tree(t, {
    "a/a.node": elf(ELF_X64, "GLIBC_2.2.5", "GLIBC_2.34"),
    "b/b.node": elf(ELF_X64, "GLIBC_2.35", "GLIBCXX_3.4.99", "GLIBC_PRIVATE"),
  });
  assert.equal(await checkGlibcFloor(root, "x64"), 2);
});

test("only the packed platform's bindings are judged", async (t) => {
  const root = await tree(t, {
    "a/linux-x64/a.node": elf(ELF_X64, "GLIBC_2.42"),
    "a/linux-arm64/a.node": elf(ELF_ARM64, "GLIBC_2.17"),
    "a/darwin-arm64/a.node": Buffer.from("\xcf\xfa\xed\xfe GLIBC_2.99", "latin1"),
  });
  assert.equal(await checkGlibcFloor(root, "arm64"), 1);
});

test("finding no binding for the platform fails: a check that looked at nothing has not passed", async (t) => {
  const root = await tree(t, { "a/a.node": elf(ELF_ARM64, "GLIBC_2.17") });
  await assert.rejects(checkGlibcFloor(root, "x64"), /no linux-x64 \.node binding/);
});
