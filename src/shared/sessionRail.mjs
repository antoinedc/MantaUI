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
 * - `agentHome`: its folder is a specialist agent's home (or a retired agent's home folder).
 * @param {{ sessionId?: string|null, jobRecord?: boolean, parentID?: string|null, routineRun?: boolean, agentHome?: boolean }} f
 * @returns {"job"|"subagent"|"routineRun"|"agentConversation"|"terminal"|"chat"}
 */
export function sessionRole(f) {
  if (!f?.sessionId) return "terminal";
  if (f.jobRecord) return "job";
  if (f.parentID) return "subagent";
  if (f.routineRun) return "routineRun";
  if (f.agentHome) return "agentConversation";
  return "chat";
}

/** Rows of these roles can be roots in the sidebar. A node with no role (an older box) is drawn as before. */
export function isRootRole(role) {
  return role === undefined || role === null || role === "chat" || role === "terminal";
}

/** A chat with no message at all, older than an hour and not the one open in the main pane: no row. An unknown age keeps the row. */
export function isHiddenEmptyChat(node, now, isOpen) {
  return node?.role === "chat" && node.empty === true && !isOpen && Number.isFinite(node.createdAt) && now - node.createdAt > EMPTY_CHAT_GRACE_MS;
}
