import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadRequestFile, requestContentUrl, type RequestDownload } from "./requestDownload";
const bytes = "category,total\nAlpha,10\nBeta,30\nAlpha,5\n";
const input: RequestDownload = { contentPath: "/api/requests/req_a/artifacts/rcp_csv/content?projectSlug=fixture&requestRevision=1", projectSlug: "fixture", requestId: "req_a", receiptId: "rcp_csv", requestRevision: 1, historical: false, filename: "rows.csv", sha256: createHash("sha256").update(bytes).digest("hex"), size: Buffer.byteLength(bytes) };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
describe("receipt-scoped desktop download", () => {
  it("saves exact CSV bytes with a collision-safe name and reports the full destination", async () => {
    const dir = await mkdtemp(join(tmpdir(), "request-download-")); dirs.push(dir);
    const config = { serverUrl: "https://box.example", boxToken: "fixture-token", defaultDir: dir };
    const fetcher = vi.fn(async () => new Response(bytes));
    expect(await downloadRequestFile(config, input, fetcher)).toBe(join(dir, "rows.csv"));
    const second = await downloadRequestFile(config, input, fetcher);
    expect(second).toBe(join(dir, "rows (1).csv"));
    expect(await readFile(second, "utf8")).toBe(bytes);
    expect(fetcher.mock.calls[0]).toEqual(["https://box.example/api/requests/req_a/artifacts/rcp_csv/content?projectSlug=fixture&requestRevision=1&download=1", expect.objectContaining({ redirect: "error", headers: { authorization: "Bearer fixture-token" } })]);
  });
  it("never saves changed bytes or claims success after a failed HTTP read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "request-download-")); dirs.push(dir);
    const config = { serverUrl: "https://box.example", boxToken: "fixture-token", defaultDir: dir };
    await expect(downloadRequestFile(config, input, async () => new Response(bytes.replace("10", "11")))).rejects.toThrow("bytes changed");
    await expect(downloadRequestFile(config, input, async () => new Response("gone", { status: 410 }))).rejects.toThrow("Couldn't save");
    expect(await readdir(dir)).toEqual([]);
  });
  it("refuses foreign, mutable, wrong-request, duplicate-param and version-conflicting routes", () => {
    for (const contentPath of ["https://foreign.example" + input.contentPath, "/api/download?path=/home/file.csv", input.contentPath.replace("req_a", "req_b"), input.contentPath + "&token=secret", input.contentPath + "&projectSlug=fixture", input.contentPath.replace("requestRevision=1", "requestRevision=2"), input.contentPath + "&historical=1"]) {
      expect(() => requestContentUrl("https://box.example", { ...input, contentPath })).toThrow("invalid receipt route");
    }
  });
});
