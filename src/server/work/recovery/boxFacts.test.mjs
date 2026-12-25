import { test } from "node:test";
import assert from "node:assert/strict";
import { createRecoveryFacts } from "./boxFacts.mjs";

test("a project whose folders are all gone has no project folder: said, not thrown", async () => {
  const trackerHost = {
    hasFolder: async () => false,
    folderOf: async () => { throw new Error("orchard has no folder on this box"); },
  };
  assert.equal(await createRecoveryFacts({ trackerHost }).projectFolderExists("orchard"), false);
});
