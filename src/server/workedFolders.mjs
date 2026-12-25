// The folders a session's tool calls used: where it worked (a command's folder, `cd` / `git -C` in it, a file it changed) apart from what it
// only looked at. It tells which project a task recorded under Box really works in.

import { resolve } from "node:path";

const CHANGES = new Set(["edit", "write", "patch", "apply_patch"]);
const IN_COMMAND = /(?:(?:^|[;&|(\n])\s*cd|\bgit\s+-C)\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|()<>"']+))/g;
const IN_PATCH = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

/** `messages`: a transcript (`{ parts }[]`). `base`: the folder relative paths start from. Returns `{ worked, seen }`, absolute paths. */
export function foldersUsed(messages, base, home) {
  const worked = [], seen = [];
  for (const part of (messages ?? []).flatMap((m) => m?.parts ?? [])) {
    const input = part?.type === "tool" ? part.state?.input : null;
    if (!input || typeof input !== "object") continue;
    const at = (path, from = base) => resolve(from, path === "~" || path.startsWith("~/") ? `${home}${path.slice(1)}` : path);
    const cwd = typeof input.workdir === "string" && input.workdir ? at(input.workdir) : null;
    if (cwd) worked.push(cwd);
    if (typeof input.command === "string") for (const m of input.command.matchAll(IN_COMMAND)) worked.push(at(m[1] ?? m[2] ?? m[3], cwd ?? base));
    if (typeof input.patchText === "string") for (const m of input.patchText.matchAll(IN_PATCH)) worked.push(at(m[1].trim()));
    const path = input.filePath ?? input.path;
    if (typeof path === "string" && path) (CHANGES.has(part.tool) ? worked : seen).push(at(path));
  }
  return { worked, seen };
}
