import { createHash } from "node:crypto";
import { open, mkdir, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { resolveDownloadDir } from "./download";

export type RequestDownload = {
  contentPath: string; projectSlug: string; requestId: string; receiptId: string;
  requestRevision: number; historical: boolean; filename: string; sha256: string; size: number;
};
const MAX_BYTES = 25 * 1024 * 1024;
/** Fail closed: no arbitrary URL/path or mutable file fallback. Main always
 * supplies the live paired box/token, never anything supplied by the renderer. */
export function requestContentUrl(base: string, input: RequestDownload): string {
  const box = new URL(base);
  const u = new URL(input.contentPath, box);
  const path = `/api/requests/${encodeURIComponent(input.requestId)}/artifacts/${encodeURIComponent(input.receiptId)}/content`;
  const expected = new URLSearchParams({ projectSlug: input.projectSlug, requestRevision: String(input.requestRevision) });
  if (input.historical) expected.set("historical", "1");
  const validParams = [...u.searchParams].every(([k, v]) => k === "download" ? v === "1" : expected.get(k) === v);
  if (!input.requestId || !input.receiptId || !/^[a-z0-9][a-z0-9_-]*$/.test(input.projectSlug) ||
    !Number.isSafeInteger(input.requestRevision) || input.requestRevision < 1 ||
    u.origin !== box.origin || !["https:", "http:"].includes(box.protocol) || u.username || u.password || u.hash ||
    u.pathname !== path || !validParams || [...expected].some(([k, v]) => u.searchParams.get(k) !== v) ||
    [...u.searchParams.keys()].some((k, i, all) => all.indexOf(k) !== i) ||
    !/^[a-f0-9]{64}$/.test(input.sha256) || !Number.isSafeInteger(input.size) || input.size < 0 || input.size > MAX_BYTES) {
    throw new Error("This request file wasn't saved: invalid receipt route.");
  }
  u.searchParams.set("download", "1");
  return u.href;
}
export async function downloadRequestFile(
  config: { serverUrl: string; boxToken: string; downloadsDir?: string; defaultDir: string },
  input: RequestDownload,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const url = requestContentUrl(config.serverUrl, input);
  if (!config.boxToken) throw new Error("Couldn't save the file — pair with the box first.");
  const res = await fetchImpl(url, { headers: { authorization: `Bearer ${config.boxToken}` }, redirect: "error", signal: AbortSignal.timeout(30000) });
  if (!res.ok || !res.body) throw new Error("Couldn't save the file — this version may no longer be available.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > input.size || length > MAX_BYTES) throw new Error("Couldn't save the file — its bytes changed.");
      chunks.push(value);
    }
  } catch (e) { await reader.cancel(); throw e; }
  finally { reader.releaseLock(); }
  const bytes = Buffer.concat(chunks);
  if (length !== input.size || createHash("sha256").update(bytes).digest("hex") !== input.sha256) throw new Error("Couldn't save the file — its bytes changed.");
  const dir = resolveDownloadDir(config.downloadsDir, config.defaultDir);
  await mkdir(dir, { recursive: true });
  const name = basename(input.filename.replaceAll("\\", "/")).replace(/[\x00-\x1f]/g, "") || "file";
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 0; ; n++) {
    const target = join(dir, n ? `${stem} (${n})${ext}` : name);
    let file;
    try { file = await open(target, "wx", 0o600); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") continue; throw new Error("Couldn't save the file to the destination folder."); }
    try { await file.writeFile(bytes); }
    catch { await file.close(); await unlink(target); throw new Error("Couldn't save the file to the destination folder."); }
    await file.close();
    return target;
  }
}
