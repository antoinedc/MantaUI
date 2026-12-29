import { test } from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeStaleTempFiles, writeJsonAtomic } from "./jsonStore.mjs";
import { hiddenRoot } from "../shared/paths.mjs";

async function linked(existing) {
  const root = await mkdtemp(join(tmpdir(), "links-"));
  await mkdir(join(root, "home"));
  await mkdir(join(root, "beside"));
  const target = join(root, "beside", "store.json");
  const link = join(root, "home", "store.json");
  if (existing !== undefined) await writeFile(target, existing);
  await symlink(target, link);
  return { root, target, link };
}

for (const [name, existing] of [["to a file", "old"], ["to a file that doesn't exist yet", undefined]]) {
  test(`a write through a link ${name} keeps the link and writes its target`, async () => {
    const { root, target, link } = await linked(existing);
    try {
      await writeJsonAtomic(link, "new", { mode: 0o600 });
      assert.equal((await lstat(link)).isSymbolicLink(), true);
      assert.equal(await readFile(target, "utf8"), "new");
      assert.deepEqual(await readdir(join(root, "home")), ["store.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("the leftover temp files of a linked store are removed from beside its target", async () => {
  const { root, target, link } = await linked("x");
  try {
    const left = `${target}.tmp-1-1-0`;
    await writeFile(left, "y");
    await utimes(left, new Date(0), new Date(0));
    assert.equal(await removeStaleTempFiles(link), 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the hidden folder is beside the home, named after the user", () => {
  assert.equal(hiddenRoot("/home/u", "u"), "/home/.manta-u");
  assert.equal(hiddenRoot("/root", "root"), "/.manta-root");
});
