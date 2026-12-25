// Windows and most Macs ignore upper and lower case in file names, so `./Foo` can load `foo.ts` instead of `Foo.tsx` and the desktop build
// fails there while Linux CI stays green.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

test("no two source modules differ only by upper and lower case", () => {
  const seen = new Map();
  const clashes = [];
  for (const file of readdirSync(fileURLToPath(new URL("../../src", import.meta.url)), { recursive: true })) {
    if (!/\.(ts|tsx|js|mjs)$/.test(file)) continue;
    const name = file.replace(/\.[^.]+$/, "");
    const other = seen.get(name.toLowerCase());
    if (other && other !== name) clashes.push(`${other} / ${name}`);
    seen.set(name.toLowerCase(), name);
  }
  assert.deepEqual(clashes, []);
});
