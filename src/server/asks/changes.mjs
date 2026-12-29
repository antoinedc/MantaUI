// The list's line says what a conversation, a task or a question card does now (read.mjs), and none of those announces itself to the
// list. This watches the box's own bus and publishes `asks.changed` for the ask's project, only while side chats are on for it.
// A task announced without a line and the end of a turn are also when what a main conversation made is tied (ties.mjs).

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createAskStore>} deps.store
 * @param {(sessionID: string) => object|null} deps.askOfSession  the ask a conversation is the working one of
 * @param {() => Promise<string[]>} deps.lineProjects
 * @param {(project: string) => Promise<boolean>} deps.lineEnabled
 * @param {(event: {kind: string, payload: object}) => void} deps.publish
 * @param {(sessionID: string) => Promise<unknown>} deps.tieLoose
 * @param {ReturnType<import("./checker/queue.mjs").createChecker>} deps.checker  told what may have changed
 * @param {() => Map<string, object[]>} [deps.held]  ask id → the tracker's questions on its items
 * @param {(id: string) => Promise<object|null>} [deps.card]  one stored question card: one no line holds is listed by its own project
 * @param {(event: object) => string|null} [deps.commandOf]  the conversation whose background command this event starts or ends
 * @returns {(event: object) => Promise<void>}
 */
export function createListChanges({ store, askOfSession, lineProjects, lineEnabled, publish, tieLoose, checker, commandOf = () => null, held = () => new Map(), card = async () => null }) {
  const last = new Map(); // what each conversation, task and card was last: these are said again and again

  const askOfLink = (kind, ref) => {
    const id = store.link(kind, ref)?.ask_id;
    return id ? store.survivor(id) : null;
  };

  function factOf(evt) {
    const p = evt?.payload;
    const commanding = commandOf(evt);
    if (commanding) return { key: `shell:${p.data.info?.id ?? p.data.id}`, value: p.type, ask: () => askOfSession(commanding) };
    if (evt?.kind === "stream" && (evt.sub === "running" || evt.sub === "turnComplete") && evt.sessionId) {
      const running = p?.running === true;
      return { key: `turn:${evt.sessionId}`, value: running, ask: () => askOfSession(evt.sessionId), loose: () => (running ? null : evt.sessionId) };
    }
    if (evt?.kind === "delegate.updated" && p?.id && p.status) {
      const loose = () => {
        const row = store.link("run", p.id);
        return row && !row.ask_id ? row.from_session : null;
      };
      return { key: `run:${p.id}`, value: p.status, ask: () => askOfLink("run", p.id), loose };
    }
    if (evt?.kind === "taskQuestion" && p?.id) return { key: `card:${p.id}`, value: p.state, ask: () => askOfLink("card", p.id), own: async () => (await card(p.id))?.project };
    return null;
  }

  let holds = new Map(); // project -> the item questions its lines showed last
  /** The tracker's writes are only announced as `agentFleet`: say it for the projects whose lines' item questions moved. */
  async function holdsChanged() {
    if (!(await lineProjects()).length) return;
    const seen = new Map();
    for (const [askId, waits] of held()) {
      const project = store.ask(askId).project_slug;
      seen.set(project, [...(seen.get(project) ?? []), ...waits.map((w) => `${askId} ${w.itemId} ${w.holdSeq}`)]);
    }
    const before = holds;
    holds = new Map([...seen].map(([project, list]) => [project, list.sort().join()]));
    for (const project of new Set([...before.keys(), ...holds.keys()])) {
      if (before.get(project) !== holds.get(project) && (await lineEnabled(project))) publish({ kind: "asks.changed", payload: { project } });
    }
  }

  return async (evt) => {
    if (evt?.kind === "agentFleet") return holdsChanged();
    const fact = factOf(evt);
    if (!fact || last.get(fact.key) === fact.value) return;
    last.set(fact.key, fact.value);
    if (!(await lineProjects()).length) return;
    const project = fact.ask()?.project_slug ?? (await fact.own?.());
    if (project && (await lineEnabled(project))) publish({ kind: "asks.changed", payload: { project } });
    const session = fact.loose?.();
    const tied = session ? await tieLoose(session) : [];
    checker.note((tied ?? []).map((t) => t.ask));
    if (evt.kind === "taskQuestion") checker.note([fact.ask()?.id], evt.payload.state === "open" ? "question" : "answer");
    else if (evt.kind === "delegate.updated") checker.note([fact.ask()?.id], "task");
    else if (evt.kind === "stream" && !evt.payload?.running) await checker.noteSession(evt.sessionId); // (a command's start or end names no turn)
  };
}
