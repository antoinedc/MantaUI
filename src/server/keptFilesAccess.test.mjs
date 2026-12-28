import { test } from "node:test";
import assert from "node:assert/strict";
import { keptFilesAccessEdits } from "./keptFilesAccess.mjs";
import { editConfig } from "./providers.mjs";

const apply = async (input) => {
  let out = input;
  await editConfig((cfg) => keptFilesAccessEdits(cfg, "/u"), {
    readText: async () => out,
    writeText: async (t) => { out = t; },
    reload: async () => ({ ok: true }),
  });
  return JSON.parse(out).permission;
};

test("a box that asks before reading outside the project allows the kept folder, once", async () => {
  const want = { external_directory: { "*": "ask", "/u/*/kept/*": "allow" } };
  assert.deepEqual(await apply('{"permission":{"external_directory":"ask"}}'), want);
  assert.deepEqual(await apply(JSON.stringify({ permission: want })), want);
  assert.deepEqual(await apply('{"permission":{"external_directory":{"*":"ask","/x/*":"deny"}}}'), {
    external_directory: { "*": "ask", "/x/*": "deny", "/u/*/kept/*": "allow" },
  });
});

test("a box that allows, denies or says nothing is left alone", () => {
  for (const rule of ["allow", "deny", undefined, { "*": "deny" }]) {
    assert.deepEqual(keptFilesAccessEdits({ permission: { external_directory: rule } }, "/u"), []);
  }
  assert.deepEqual(keptFilesAccessEdits({ permission: "ask" }, "/u"), []);
});
