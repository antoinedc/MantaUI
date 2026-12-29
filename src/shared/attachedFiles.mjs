// The note that stands in for files that were NOT put inside a message (too big together, or a format the
// model can't read): appended to the text the agent gets, and turned back into the message's file parts for
// every screen and reader, which see the text exactly as it was sent. Pure: written by
// src/server/promptAttachments.mjs, read by the transcript mappers.

export const OPEN = "<manta-attached-files>";
export const CLOSE = "</manta-attached-files>";
// A slash command's arguments can be substituted into a shell line, so there the note travels as this file.
export const NOTE_FILE = "manta-attached-files.txt";
// What the model is told about a spoken message travels as this file of the message, so removing the message removes it too.
const SPOKEN_FILE = "manta-spoken-note.txt";
const INTRO = "Files attached to this message. They are saved on this computer and not included here: open them with your tools when you need them.";
const BLOCK = new RegExp(`(?:\\n\\n)?${OPEN}\\n${INTRO.replace(/\./g, "\\.")}\\n((?:- [^\\n]+\\n)+)${CLOSE}`);
const LINE = /^- ([^\n]+) \(([^,()]+), [^()]+\)$/;

const size = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`);

/** The type without its parameters or the characters that would break its line: `video/webm;codecs="vp9,opus"` → `video/webm`. */
const plainMime = (mime) => String(mime).split(";")[0].replace(/[(),\r\n]/g, "").trim() || "application/octet-stream";

/** Text that only imitates the note (pasted, or written by someone else) must stay visible: its opening marker gets a
 * look-alike hyphen (same length, so mention offsets hold) and is never taken for the real one. */
export function neutraliseNoteMarker(text) {
  return text.replaceAll(OPEN, OPEN.replace("-", "\u2010"));
}

/** `raw` with the note for `files` (`[{path, mime, bytes}]`) after it; without files, only `raw`'s imitations are defused. */
export function withAttachedFiles(raw, files) {
  const text = neutraliseNoteMarker(raw);
  if (!files.length) return text;
  const lines = files.map((f) => `- ${f.path} (${plainMime(f.mime)}, ${size(f.bytes)})\n`).join("");
  return `${text ? `${text}\n\n` : ""}${OPEN}\n${INTRO}\n${lines}${CLOSE}`;
}

/** The reverse: `{ text, files: [{path, name, mime}] }`. A text without the note comes back unchanged with no files. */
export function splitAttachedFiles(raw) {
  const text = typeof raw === "string" ? raw : "";
  const found = text.includes(OPEN) ? BLOCK.exec(text) : null;
  if (!found) return { text, files: [] };
  const files = [];
  for (const line of found[1].split("\n")) {
    const [, path, mime] = LINE.exec(line) ?? [];
    if (path) files.push({ path, name: path.slice(path.lastIndexOf("/") + 1), mime });
  }
  return { text: text.slice(0, found.index) + text.slice(found.index + found[0].length), files };
}

const textFile = (text, name) => ({ uri: `data:text/plain;base64,${Buffer.from(text).toString("base64")}`, name });

/** The note for `files` as a file of its own, for a slash command. */
export function attachedFilesNoteFile(files) {
  return textFile(withAttachedFiles("", files), NOTE_FILE);
}

/** The box's note about a spoken message, as a file of that message. */
export function spokenNoteFile(text) {
  return textFile(text, SPOKEN_FILE);
}

/** A stored message's `files` with the box's notes taken out: `{ files, saved: [{path, name, mime}] }`. */
export function splitNoteFile(files) {
  const rest = [];
  const saved = [];
  for (const f of files ?? []) {
    if (f?.name === SPOKEN_FILE) continue;
    const note =
      f?.name === NOTE_FILE && typeof f.data === "string"
        ? splitAttachedFiles(new TextDecoder().decode(Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))))
        : null;
    if (note && !note.text && note.files.length) saved.push(...note.files);
    else rest.push(f);
  }
  return { files: rest, saved };
}
