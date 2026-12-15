// Shared by the agents-engine tests: reading the change store off a fixture's root, and the research
// library entries the Architect's fixtures start with.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** The change store of a fixture (`f.root`), parsed. Throws when the file isn't there. */
export const store = async (f) => JSON.parse(await readFile(join(f.root, ".changes.json"), "utf-8"));
/** The same, but a store never written reads as empty. */
export const storeOrEmpty = async (f) => store(f).catch((e) => (e?.code === "ENOENT" ? { changes: [], proposalSlots: {} } : Promise.reject(e)));

/** A fresh copy each call (tests push to and edit the list): the research library as the server reads it for the caller's project. */
export const libraryEntries = () => [
  { id: "rl_subject", topic: "CRO copywriting", scope: "global", ageDays: 2, status: "fresh", shelfLifeDays: 90, sourceCount: 4, thin: false, dominant: false },
  { id: "rl_team", topic: "How an agent fits the team", scope: "global", ageDays: 5, status: "fresh", shelfLifeDays: 60, sourceCount: 3, thin: false, dominant: false },
];
