// A question raised in a session no background job and no agent trial owns (spec 2026-12-15 FR-1): a chat Manta leads, the user's own chat, an agent's own
// conversation, or a subagent below one. It is stored and its form answered at once (taskQuestions.captureSession), so the session's turn never stops.
// This module only works out WHO asked and WHERE the question belongs; every outside read is injected.

/**
 * @param {object} deps
 * @param {{ captureSession(form: object, ctx: object): Promise<{captured: boolean}>, keepAborted?(form: object, ctx: object): Promise<{captured: boolean}> }} deps.questions  the question store
 * @param {(sessionID: string) => Promise<{state: string, session?: {parentID?: string, title?: string, directory?: string}}>} deps.readSession
 * @param {(directory: string) => Promise<{slug: string, name?: string, lead?: boolean} | null>} deps.homeOwnerOf  the agent whose own home folder this is
 * @param {(directory: string) => Promise<string | null>} deps.projectOf  the registry project owning a folder
 * @returns {((form: object) => Promise<boolean>) & { keepAborted(form: object): Promise<boolean>, contextOf(sessionID: string): Promise<object> }} `true`: captured (nothing more to show); `false`: the old path (the form stays
 *   pending and Needs you lists it). `keepAborted`: the form's turn died with it still uncaptured: the question is stored from the form the box received.
 */
export function createChatQuestionCapture({ questions, readSession, homeOwnerOf, projectOf }) {
  const read = async (id) => {
    try {
      const rs = await readSession(id);
      return rs?.state === "found" ? (rs.session ?? null) : null;
    } catch {
      return null;
    }
  };
  /** Who asked and where the question belongs. */
  async function contextOf(form) {
    const sid = form.sessionID;
    const session = await read(sid);
    // a subagent: its own parent first, then up to the chat it belongs to (the card shows there)
    const directParent = typeof session?.parentID === "string" && session.parentID ? session.parentID : null;
    let top = sid;
    let topSession = session;
    for (let hops = 0; hops < 6 && typeof topSession?.parentID === "string" && topSession.parentID; hops++) {
      top = topSession.parentID;
      topSession = await read(top);
    }
    const directory = topSession?.directory || session?.directory || "";
    const owner = directory ? await homeOwnerOf(directory).catch(() => null) : null;
    const agentChat = owner && !owner.lead ? owner : null;
    let project = null;
    try {
      project = directory ? ((await projectOf(directory)) ?? null) : null;
    } catch {
      project = null;
    }
    return {
      kind: directParent ? "subagent" : agentChat ? "agent-chat" : "chat",
      parentSessionID: top,
      title: session?.title ?? "",
      ...(agentChat ? { agentSlug: agentChat.slug } : {}),
      ...(owner?.lead ? { leadSlug: owner.slug } : {}), // the lead's own home: still a plain chat (no agentSlug), but its model setting is readable (goPinChat.mjs)
      agentName: agentChat?.name ?? "Manta",
      project,
      ...(directParent ? { subagent: { title: session?.title ?? "", parentSessionID: directParent } } : {}),
    };
  }
  const captureChatQuestion = async (form) => (await questions.captureSession(form, await contextOf(form))).captured === true;
  captureChatQuestion.contextOf = (sessionID) => contextOf({ sessionID }); // (who a session belongs to, for a box-written question about it: goPinChat.mjs)
  captureChatQuestion.keepAborted = async (form) => (await questions.keepAborted(form, await contextOf(form))).captured === true;
  return captureChatQuestion;
}
