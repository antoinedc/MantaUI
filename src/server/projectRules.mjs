// projectRules.mjs — a project's written rules for agents, as the settle check reads them (spec 2026-12-15 §5.3 line 6).
//
// The standing rules come first, so a long AGENTS.md can't push them past the cut: the managed rules block of AGENTS.md, then
// Manta's brief for the project, then the start of the rest of AGENTS.md. The first `max` characters are read (RULES_MAX unless the reader asks for more); when the
// block and the brief alone are longer, the cut is raised to fit them, up to RULES_CEILING.

import fsPromises from "node:fs/promises";
import { join } from "node:path";
import { findBlock } from "./knowledge/repoBlock.mjs";
import { cutRules, RULES_MAX } from "./tracker/settle.mjs";

/**
 * @param {object} deps
 * @param {(project: string) => Promise<string>} deps.folderOf  the project's folder; throws when it can't be established
 * @param {(project: string) => Promise<string>} deps.readBrief  Manta's brief ("" when there is none); throws when it can't be read
 * @param {number} [deps.max]  how much is read; never more than RULES_CEILING
 * @returns {(project: string) => Promise<string>}  "" only when the project verifiably has no rules; throws when a part can't be read (they are then unknown, not absent)
 */
export function createProjectRules({ folderOf, readBrief, readFile = fsPromises.readFile, max = RULES_MAX }) {
  return async (project) => {
    const folder = await folderOf(project);
    let agentsMd = "";
    try {
      agentsMd = (await readFile(join(folder, "AGENTS.md"), "utf-8")).replace(/\r\n?/g, "\n");
    } catch (e) {
      if (e?.code !== "ENOENT") throw e; // only a missing file is "no AGENTS.md"
    }
    const brief = await readBrief(project);
    const found = findBlock(agentsMd);
    const rest = found.status === "found" ? `${agentsMd.slice(0, found.start)}${agentsMd.slice(found.end)}`.trim() : agentsMd;
    const standing = [found.status === "found" ? found.text : "", brief ? `Manta's brief for this project:\n${brief}` : ""].filter(Boolean).join("\n\n");
    return cutRules([standing, rest].filter(Boolean).join("\n\n"), Math.max(max, standing.length));
  };
}
