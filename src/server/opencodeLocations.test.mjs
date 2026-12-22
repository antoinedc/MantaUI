// The loaded-location list the undo-copy GC trusts (opencodeAdmin.mjs `listLoadedLocationDirs`).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { listLoadedLocationDirs } from "./opencodeAdmin.mjs";

describe("listLoadedLocationDirs", () => {
  const answer = (body, status = 200) => ({ fetchFn: async () => (status === 200 ? Response.json(body) : new Response("no", { status })) });

  it("names the loaded folders", async () => {
    assert.deepEqual(await listLoadedLocationDirs(answer([{ directory: "/a" }, { directory: "/b" }])), ["/a", "/b"]);
    assert.deepEqual(await listLoadedLocationDirs(answer({ data: [{ directory: "/a" }] })), ["/a"]);
  });

  it("throws rather than answer 'nothing loaded' when it can't read the list", async () => {
    await assert.rejects(listLoadedLocationDirs(answer(null, 500)), /500/);
    await assert.rejects(listLoadedLocationDirs(answer({})), /unknown shape/);
    await assert.rejects(listLoadedLocationDirs(answer([{ path: "/a" }])), /unknown shape/);
  });
});
