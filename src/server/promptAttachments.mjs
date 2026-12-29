// What goes INSIDE a message and what is only pointed at. OpenCode stores every attached file as base64 inside
// the message, and every later read of the chat loads it again: 29 photos made one 121 MB message and stalled
// the whole box. So a file goes inline only when it is KNOWN to be readable by the model and it fits the
// message's budget; everything else, of any type and size, stays a file on this computer and the agent is given
// its path (src/shared/attachedFiles.mjs).
//
// An uploaded original would be swept after `uploadCleanupHours` (uploads.mjs), and it is now the only copy,
// so it is linked into `<uploads>/<project>/kept/<conversation>/…`, which lasts until the file is unused for 30
// days or the conversation is deleted (uploads.mjs).

import { copyFile, link, mkdir, open, readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { uploadRoot } from "../shared/paths.mjs";
import { CONVERSATION_RE, markKeptUsed } from "./uploads.mjs";

/** All the inline files of one message together. */
export const INLINE_BUDGET_BYTES = 10 * 1024 * 1024;

/** A text file goes to the model whole, as words: past this it would fill the conversation. */
export const INLINE_TEXT_BYTES = 256 * 1024;

const startsWith = (head, bytes, at = 0) => head.subarray(at, at + bytes.length).equals(Buffer.from(bytes, "latin1"));

/**
 * What OpenCode will hand the model for this file, told from its content as OpenCode does (the name and the
 * sent type prove nothing): `"image"`, `"pdf"`, `"text"`, or null when it isn't known to be readable.
 */
async function readableKind(path, size) {
  const head = Buffer.alloc(12);
  const file = await open(path, "r");
  try {
    await file.read(head, 0, head.length, 0);
  } finally {
    await file.close();
  }
  if (startsWith(head, "\x89PNG\r\n\x1a\n") || startsWith(head, "\xff\xd8\xff") || startsWith(head, "GIF87a") || startsWith(head, "GIF89a")) return "image";
  if (startsWith(head, "RIFF") && startsWith(head, "WEBP", 8)) return "image";
  if (startsWith(head, "%PDF-")) return "pdf";
  if (size > INLINE_TEXT_BYTES) return null;
  const bytes = await readFile(path);
  if (bytes.includes(0)) return null;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return "text";
}

/** The path that will still be there later: an upload is linked into `kept/`, anything else is left where it is. */
async function keep(path, ino, sessionId) {
  const root = uploadRoot();
  const inside = relative(root, path);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return path;
  const [project, ...rest] = inside.split(sep);
  if (!rest.length) return path;
  // The inode in the name: sending the same upload again finds its link, two different files never share one.
  // A file attached from a kept folder has it already, and the name mustn't grow.
  const folder = basename(dirname(path));
  const source = rest[0] === "kept" && folder.endsWith(`-${ino}`) ? folder.slice(0, -`-${ino}`.length) : folder;
  const conversation = CONVERSATION_RE.test(sessionId ?? "") ? [sessionId] : [];
  const kept = join(root, project, "kept", ...conversation, `${source}-${ino}`, basename(path));
  await mkdir(dirname(kept), { recursive: true });
  try {
    await link(path, kept);
  } catch (e) {
    if (e.code !== "EEXIST") await copyFile(path, kept); // no hard links here; a failed copy fails the send
  }
  await markKeptUsed(kept);
  return kept;
}

/** `text` with each of `files` it names as `@path` pointed at the kept copy: a task is given words only. */
export async function keepNamedFiles(text, files, sessionId, named = []) {
  let out = text;
  // Longest first, so one path that starts another isn't rewritten inside it.
  for (const path of [...files].sort((a, b) => b.length - a.length)) {
    const info = await stat(path).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      throw Object.assign(new Error("An attached file is no longer on the server. Attach it again."), { rpcStatus: 409 });
    });
    const kept = await keep(path, info.ino, sessionId);
    out = out.replaceAll(`@${path}`, () => `@${kept}`);
    named.push(kept);
  }
  return out;
}

/**
 * `attachments` split into `inline` (to attach to the message, as before) and `saved` (`{path, mime, bytes}`, to
 * name in the text). A folder or a file that isn't there stays in `inline`: OpenCode answers for those, loudly.
 *
 * @param {Array<{ remotePath: string, mime: string, filename?: string }>} [attachments]
 * @param {{ modelInputs?: () => Promise<string[]|null>, sessionId?: string }} [opts] what the model takes (`"image"`,
 *   `"pdf"`, …), null when not known, asked only when there is a picture or PDF to put inside; and the conversation
 *   the files are sent in
 */
export async function splitPromptAttachments(attachments, { modelInputs = async () => null, sessionId } = {}) {
  let asked;
  const inline = [];
  const saved = [];
  let used = 0;
  for (const a of attachments ?? []) {
    const info = await stat(a.remotePath).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!info?.isFile()) {
      inline.push(a);
      continue;
    }
    const kind = used + info.size <= INLINE_BUDGET_BYTES ? await readableKind(a.remotePath, info.size) : null;
    const inputs = kind && kind !== "text" ? await (asked ??= modelInputs()) : null;
    if (kind && (!inputs || inputs.includes(kind))) {
      inline.push(a);
      used += info.size;
      continue;
    }
    saved.push({ path: await keep(a.remotePath, info.ino, sessionId), mime: a.mime || "application/octet-stream", bytes: info.size });
  }
  return { inline, saved };
}
