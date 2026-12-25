// Attached files that don't go inside a message are kept in `<uploads>/<project>/kept/` and only named to the agent
// (promptAttachments.mjs). That folder is outside every project, so on a box set to ask before reading outside the
// project, opening one would prompt, or be refused where nobody can answer. This allows that folder and nothing else.
// A box that doesn't ask, or that denies, is left as it is.

import { join } from "node:path";
import { uploadRoot } from "../shared/paths.mjs";

/** The `external_directory` pattern of every project's kept folder. */
export const keptFilesPattern = (root = uploadRoot()) => join(root, "*", "kept", "*");

export function keptFilesAccessEdits(cfg, root = uploadRoot()) {
  const rule = cfg?.permission?.external_directory;
  const pattern = keptFilesPattern(root);
  const path = ["permission", "external_directory"];
  if (rule === "ask") return [{ path, value: { "*": "ask", [pattern]: "allow" } }];
  if (rule?.["*"] === "ask" && rule[pattern] === undefined) return [{ path: [...path, pattern], value: "allow" }];
  return [];
}
