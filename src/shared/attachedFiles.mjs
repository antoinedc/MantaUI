// The note that stands in for files that were NOT put inside a message (too big together, or a format the
// model can't read): appended to the text the agent gets, and turned back into the message's file parts for
// every screen and reader, which see the text exactly as it was sent. Pure: written by
// src/server/promptAttachments.mjs, read by the transcript mappers.

const OPEN = "<manta-attached-files>";
const CLOSE = "</manta-attached-files>";
const INTRO = "Files attached to this message. They are saved on this computer and not included here: open them with your tools when you need them.";
const BLOCK = new RegExp(`(?:\\n\\n)?${OPEN}\\n${INTRO.replace(/\./g, "\\.")}\\n((?:- [^\\n]+\\n)+)${CLOSE}`);
const LINE = /^- (.+) \(([^,()]+), [^()]+\)$/;

const size = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`);

/** `text` with the note for `files` (`[{path, mime, bytes}]`) after it; `text` itself when there are none. */
export function withAttachedFiles(text, files) {
  if (!files.length) return text;
  const lines = files.map((f) => `- ${f.path} (${f.mime}, ${size(f.bytes)})\n`).join("");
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
