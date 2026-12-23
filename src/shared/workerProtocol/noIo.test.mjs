import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("no file in the package imports child_process, net, http or ws (or their node: forms)", () => {
  const dir = new URL("./", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.includes("index.mjs") && files.length >= 12, files.join());
  const banned = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["'](?:node:)?(?:child_process|net|http|https|http2|tls|dgram|ws|cluster|worker_threads)["']/;
  for (const f of files) {
    const text = readFileSync(new URL(f, dir), "utf8");
    const m = banned.exec(text);
    assert.equal(m, null, `${f} imports ${m?.[0]}`);
  }
});
