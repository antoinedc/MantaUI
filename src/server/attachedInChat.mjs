// Which files go to a task with the brief that hands it over: those the user attached in the conversation that hands off (as its
// own messages record it) AND the brief names by their exact path. Both, and only under the uploads folder.

import { resolve, sep } from "node:path";
import { uploadRoot } from "../shared/paths.mjs";
import { runDbTask } from "./dbOffload.mjs";

const BUDGET_MS = 2_000;

/** Is `path` written in `text` as itself, not as a piece of a longer path? */
function names(text, path) {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    const before = text.slice(0, at);
    const startsThere = !/[\w.\-/]$/.test(before) || before.endsWith("file://");
    if (startsThere && !/^(?:[\w\-/]|\.\w)/.test(text.slice(at + path.length))) return true;
  }
  return false;
}

/**
 * Never throws: a launch is not held for this. A history that can't be read lists nothing, and is logged.
 *
 * @param {string} text the brief
 * @param {string[]} sessionIds every session of the conversation that hands off
 * @returns {Promise<string[]>} the paths
 */
export async function attachedAndNamed(text, sessionIds, { warn = console.warn } = {}) {
  const root = uploadRoot() + sep;
  // most briefs name no upload: the history isn't read for those
  if (!text.includes(root)) return [];
  try {
    const { paths, complete } = await runDbTask("attachedPaths", { sessionIds, root: uploadRoot(), budgetMs: BUDGET_MS }, { lane: "user", timeoutMs: BUDGET_MS * 2 });
    if (!complete) warn(`[delegate] the search for attached files stopped after ${BUDGET_MS} ms: an older one may not be sent with the task`);
    return paths.filter((p) => p.startsWith(root) && resolve(p) === p && names(text, p));
  } catch (e) {
    warn("[delegate] couldn't look up the attached files, so none is listed for the task:", e?.message ?? e);
    return [];
  }
}
