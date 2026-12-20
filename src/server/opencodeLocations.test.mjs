import { test } from "node:test";
import assert from "node:assert/strict";
import { listLoadedLocations, disposeLocation, _setOcTransport } from "./opencode.mjs";

function fake(answer) {
  const calls = [];
  _setOcTransport(async (url, init) => {
    const u = new URL(String(url));
    calls.push({ method: init?.method ?? "GET", path: u.pathname, directory: u.searchParams.get("location[directory]") });
    return answer(calls.at(-1));
  });
  return calls;
}

test("listLoadedLocations reads GET /api/debug/location into plain folder names", async () => {
  const calls = fake(() => new Response(JSON.stringify([{ directory: "/a" }, { directory: "/b/c" }]), { status: 200, headers: { "content-type": "application/json" } }));
  try {
    assert.deepEqual(await listLoadedLocations(), ["/a", "/b/c"]);
    assert.deepEqual(calls, [{ method: "GET", path: "/api/debug/location", directory: null }]);
  } finally {
    _setOcTransport(null);
  }
});

test("disposeLocation sends DELETE /api/debug/location for exactly that folder (spaces and brackets survive)", async () => {
  const calls = fake(() => new Response(null, { status: 204 }));
  try {
    await disposeLocation("/home/dev/projects/a b[1]");
    assert.deepEqual(calls, [{ method: "DELETE", path: "/api/debug/location", directory: "/home/dev/projects/a b[1]" }]);
  } finally {
    _setOcTransport(null);
  }
});

test("disposeLocation refuses a relative folder before sending anything, and reports a refusal from opencode with its status", async () => {
  const calls = fake(() => new Response("nope", { status: 400 }));
  try {
    await assert.rejects(disposeLocation("relative/dir"), /absolute directory/);
    assert.equal(calls.length, 0);
    await assert.rejects(disposeLocation("/x"), (e) => e.status === 400 && /disposeLocation 400: nope/.test(e.message));
  } finally {
    _setOcTransport(null);
  }
});

test("listLoadedLocations throws on a failed or malformed answer instead of reporting an empty list", async () => {
  fake(() => new Response("down", { status: 500 }));
  try {
    await assert.rejects(listLoadedLocations(), (e) => e.status === 500);
    _setOcTransport(async () => new Response(JSON.stringify({ not: "a list" }), { status: 200 }));
    await assert.rejects(listLoadedLocations(), /not a list/);
  } finally {
    _setOcTransport(null);
  }
});
