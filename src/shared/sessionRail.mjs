// sessionRail.mjs — what a session row IS and which rows the sidebar draws (consolidated work, phase 1). Pure and shared:
// the box decides a row's `role` (sessionStatus.mjs), the desktop decides what to draw from it (sessionTree.ts), and the
// read-only corpus report (scripts/sidebar-roles-report.mjs) applies the very same rules to the real box.

/** A chat that holds no message at all and is older than this is not drawn (unless it is open). A brand-new one always shows. */
export const EMPTY_CHAT_GRACE_MS = 60 * 60 * 1000;

/**
 * What a session row IS, decided once on the box. The sidebar draws roots for `chat` and `terminal` only; every other role is
 * work somebody else started. A pure function of facts the box already holds:
 * - `jobRecord`: a delegate record (any status, superseded included) names the session as its child;
 * - `parentID`: opencode says the session has a parent (a subagent, or a job whose record was pruned);
 * - `routineRun`: a routine run names the session, or its metadata carries `manta.routineId`;
 * - `agentHome`: its folder is a specialist agent's home (or a retired agent's home folder);
 * - `topicSource` (phase 3a): the applied migration turned the conversation into the history of a project's topics, and that project has a project chat
 *   (it is not that chat's own lineage). It is not a root: the open one keeps its row, like any other work somebody else started.
 * @param {{ sessionId?: string|null, jobRecord?: boolean, parentID?: string|null, routineRun?: boolean, agentHome?: boolean, topicSource?: boolean }} f
 * @returns {"job"|"subagent"|"routineRun"|"agentConversation"|"topicSource"|"terminal"|"chat"}
 */
export function sessionRole(f) {
  if (!f?.sessionId) return "terminal";
  if (f.jobRecord) return "job";
  if (f.parentID) return "subagent";
  if (f.routineRun) return "routineRun";
  if (f.agentHome) return "agentConversation";
  if (f.topicSource) return "topicSource";
  return "chat";
}

/**
 * Is `directory` an agent's home folder: `<root>/<slug>/home` under one of the agents' folders (the live one, and every retired
 * `agents-removed-*` one), with a slug that is not the lead's? Decided by the PATH, not by whether the agent still exists: a conversation
 * of an agent that was since retired or deleted still runs in its old home and is still that agent's. A project folder, a subfolder of a
 * home, and the lead's own home (Manta's conversations are chats) are not.
 * @param {string|null|undefined} directory
 * @param {{ roots?: ReadonlyArray<string>, leads?: ReadonlyArray<string> }|null|undefined} where
 */
export function isAgentHomeDir(directory, where) {
  if (typeof directory !== "string" || !directory) return false;
  const dir = directory.replace(/\/+$/, "");
  for (const root of where?.roots ?? []) {
    const base = String(root).replace(/\/+$/, "");
    if (!base || !dir.startsWith(`${base}/`)) continue;
    const parts = dir.slice(base.length + 1).split("/");
    if (parts.length === 2 && parts[1] === "home" && parts[0] !== "" && !(where?.leads ?? []).includes(parts[0])) return true;
  }
  return false;
}

/** Rows of these roles can be roots in the sidebar (`topicSource`, `job`, `subagent`, … are not). A node with no role (an older box) is drawn as before. */
export function isRootRole(role) {
  return role === undefined || role === null || role === "chat" || role === "terminal";
}

/** A chat with no message at all, older than an hour and not the one open in the main pane: no row. An unknown age keeps the row. */
export function isHiddenEmptyChat(node, now, isOpen) {
  return node?.role === "chat" && node.empty === true && !isOpen && Number.isFinite(node.createdAt) && now - node.createdAt > EMPTY_CHAT_GRACE_MS;
}
