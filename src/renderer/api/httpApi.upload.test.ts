// @vitest-environment jsdom
// A large attachment goes up in pieces; a box that can't take pieces gets it in one request.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { httpApi, UPLOAD_CHUNK_BYTES } from "./httpApi";

type Sent = { headers: Record<string, string>; size: number };

function box(answer: (sent: Sent[]) => object) {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    sent.push({ headers: init.headers as Record<string, string>, size: (init.body as Blob).size });
    return new Response(JSON.stringify(answer(sent)), { status: 200 });
  }));
  return sent;
}
const file = () => new Blob([new Uint8Array(UPLOAD_CHUNK_BYTES * 2 + 5)]);
const upload = () => httpApi.uploadBuffer({ projectName: "p", filename: "big.zip", buffer: file() });

beforeEach(() => localStorage.setItem("manta_server", "http://box.test"));
afterEach(() => vi.unstubAllGlobals());

describe("uploadBuffer with a large file", () => {
  it("sends pieces that follow on, under the name the box gave the first", async () => {
    const sent = box((all) => ({ path: "/u/p/1/big (2).zip", size: all.reduce((n, s) => n + s.size, 0) }));
    await expect(upload()).resolves.toBe("/u/p/1/big (2).zip");
    expect(sent.map((s) => [s.size, s.headers["x-upload-offset"]])).toEqual([
      [UPLOAD_CHUNK_BYTES, undefined],
      [UPLOAD_CHUNK_BYTES, String(UPLOAD_CHUNK_BYTES)],
      [5, String(UPLOAD_CHUNK_BYTES * 2)],
    ]);
    // Only the first says the whole size, so the box can refuse before anything is sent for nothing.
    expect(sent.map((s) => s.headers["x-upload-size"])).toEqual([String(UPLOAD_CHUNK_BYTES * 2 + 5), undefined, undefined]);
    expect(sent[1].headers["x-filename"]).toBe(encodeURIComponent("big (2).zip"));
    expect(new Set(sent.map((s) => s.headers["x-batch-id"])).size).toBe(1);
  });

  it("sends it whole to a box that doesn't report sizes", async () => {
    const sent = box(() => ({ path: "/u/p/1/big.zip" }));
    await upload();
    expect(sent.map((s) => s.size)).toEqual([UPLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES * 2 + 5]);
  });

  it("fails when a piece didn't all arrive", async () => {
    box(() => ({ path: "/u/p/1/big.zip", size: UPLOAD_CHUNK_BYTES }));
    await expect(upload()).rejects.toThrow("Attach the file again");
  });
});
