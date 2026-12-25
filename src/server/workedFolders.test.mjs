import test from "node:test";
import assert from "node:assert/strict";
import { foldersUsed } from "./workedFolders.mjs";

const call = (tool, input) => ({ parts: [{ type: "tool", tool, state: { input } }] });

test("commands' folders and changed files are where a session worked; files only read are apart", () => {
  const out = foldersUsed([
    call("shell", { command: "cd /p/a && git -C '/p/b c' log; (cd ~/d; ls)", workdir: "/p/w" }),
    call("shell", { command: "cd sub && ls", workdir: "/p/w" }),
    call("edit", { path: "/p/e/f.ts" }),
    call("patch", { patchText: "*** Begin Patch\n*** Update File: /p/g/h.ts\n*** End Patch" }),
    call("read", { path: "rel/x.ts" }),
    { parts: [{ type: "text", text: "cd /nowhere" }] },
  ], "/home/u", "/home/u");
  assert.deepEqual(out.worked, ["/p/w", "/p/a", "/p/b c", "/home/u/d", "/p/w", "/p/w/sub", "/p/e/f.ts", "/p/g/h.ts"]);
  assert.deepEqual(out.seen, ["/home/u/rel/x.ts"]);
});
