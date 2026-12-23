// The files and pictures of a message for a machine. The server names them as it names them to its own engine (`data:` or a file of this
// box); a machine can't read this box, so their bytes travel: inside the message up to 256 KiB together, else by hash through the store.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { BadInput } from "../../shared/workerProtocol/frames.mjs";

export const INLINE_BYTES = 256 * 1024;
const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json" };
const REF = "manta-attachment:";

async function load({ uri, name }) {
  const data = /^data:([^;,]*)[^,]*;base64,(.*)$/s.exec(uri);
  if (data) return { name, mime: data[1], bytes: Buffer.from(data[2], "base64") };
  if (!uri.startsWith("file:")) throw new BadInput("invalid", "Only files of this box or inline data can be sent to a task on a machine.");
  const path = uri.slice("file://".length); // the server writes `file://<path>`, unencoded
  try {
    return { name, mime: MIME[extname(path).toLowerCase()] ?? "application/octet-stream", bytes: await readFile(path) };
  } catch (e) {
    throw new BadInput("invalid", `The file ${name ?? "attached"} could not be read (${e.code ?? "error"}).`);
  }
}

/**
 * @param {{uri:string, name?:string}[]} files
 * @returns the message's `parts` and `attachments`, and the `blobs` (sha256 → bytes) to store first
 */
export async function packFiles(files) {
  const loaded = [];
  for (const f of files) loaded.push(await load(f));
  const named = (f) => (f.name ? { name: f.name } : {});
  if (loaded.reduce((n, f) => n + f.bytes.length, 0) <= INLINE_BYTES) {
    return { parts: loaded.map((f) => ({ type: "file", uri: `data:${f.mime};base64,${f.bytes.toString("base64")}`, ...named(f) })), attachments: [], blobs: [] };
  }
  const hashed = loaded.map((f) => ({ ...f, sha256: createHash("sha256").update(f.bytes).digest("hex") }));
  return {
    parts: hashed.map((f) => ({ type: "file", uri: `${REF}${f.sha256}`, ...named(f) })),
    attachments: hashed.map((f) => ({ sha256: f.sha256, bytes: f.bytes.length, mime: f.mime, ...named(f) })),
    blobs: hashed.map((f) => [f.sha256, f.bytes]),
  };
}

/** A stored message's files as the engine holds them (`GET …/inbox`). */
export function engineFiles(prompt, getBlob) {
  return prompt.parts
    .filter((p) => p.type === "file")
    .map((p) => {
      const uri = p.uri ?? p.url ?? "";
      const inline = /^data:([^;,]*)[^,]*;base64,(.*)$/s.exec(uri);
      const attached = uri.startsWith(REF) ? prompt.attachments?.find((a) => a.sha256 === uri.slice(REF.length)) : null;
      const data = inline?.[2] ?? (attached ? getBlob(attached.sha256)?.toString("base64") : undefined);
      return { data: data ?? "", mime: inline?.[1] ?? attached?.mime ?? "application/octet-stream", source: { type: "inline" }, ...(p.name ? { name: p.name } : {}) };
    });
}
