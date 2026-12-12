// An agent's conversations — pure logic (docs/screens/agents/conversations-combined-v2-decisions.md).
//
// A conversation is an OpenCode session in the agent's home folder. Nothing is stored per conversation: the list is read from the
// sessions in that folder, a conversation that was continued after a handoff is ONE entry (the chain the handoff engine records),
// and its project is derived from the tasks it started (a task record carries its `project` and the conversation it came from).
// No I/O here: the engine reads sessions and task records and hands them in.

/** The most steps of a handoff chain followed (the engine's own chains are short; this only stops a cycle). */
const MAX_CHAIN = 50;

const num = (n) => (typeof n === "number" && Number.isFinite(n) ? n : null);

/**
 * The distinct projects of the tasks started from a conversation, the newest task's first. A task counts when its parent is any
 * session of the conversation (a handoff re-points a task's parent to the successor, so older ones may name an earlier part) and it
 * names a project. A task with no project (a plain `delegate`) names none and contributes nothing.
 * @param {ReadonlyArray<{ parentSessionID?: string|null, project?: { slug?: string, name?: string }|null, createdAt?: number }>} jobs
 * @param {ReadonlySet<string>|ReadonlyArray<string>} sessionIds the conversation's sessions
 * @returns {Array<{ slug: string, name: string }>}
 */
export function projectsOfConversation(jobs, sessionIds) {
  const ids = sessionIds instanceof Set ? sessionIds : new Set(sessionIds);
  const mine = (Array.isArray(jobs) ? jobs : [])
    .filter((j) => j && typeof j.parentSessionID === "string" && ids.has(j.parentSessionID) && typeof j.project?.slug === "string" && j.project.slug && typeof j.project.name === "string" && j.project.name)
    .sort((a, b) => (num(b.createdAt) ?? 0) - (num(a.createdAt) ?? 0));
  const out = [];
  for (const j of mine) if (!out.some((p) => p.slug === j.project.slug)) out.push({ slug: j.project.slug, name: j.project.name });
  return out;
}

/**
 * One agent's conversations, newest first.
 * @param {object} a
 * @param {string} a.slug the agent
 * @param {ReadonlyArray<{ id: string, title?: string, time?: { created?: number, updated?: number } }>} a.sessions the top-level, non-internal sessions in the agent's home
 * @param {(sessionId: string) => string|null|undefined} [a.successorOf] the session that replaced one after a handoff (the engine's own link)
 * @param {ReadonlyArray<object>} [a.jobs] the task records
 * @returns {Array<{ id: string, slug: string, title: string, createdAt: number|null, updatedAt: number|null, parts: number, earlierIds: string[], projects: Array<{ slug: string, name: string }> }>}
 */
export function buildAgentConversations({ slug, sessions, successorOf = () => null, jobs = [] }) {
  const byId = new Map();
  for (const s of Array.isArray(sessions) ? sessions : []) if (s && typeof s.id === "string" && s.id) byId.set(s.id, s);

  // A session replaced by one that is also in the list is an earlier part of that one's conversation; follow the links to the end.
  const endOf = (id) => {
    let at = id;
    for (let i = 0; i < MAX_CHAIN; i++) {
      const next = successorOf(at);
      if (typeof next !== "string" || !next || next === id || !byId.has(next)) break;
      at = next;
    }
    return at;
  };

  const chains = new Map(); // end id → member sessions
  for (const s of byId.values()) {
    let end = endOf(s.id);
    if (endOf(end) !== end) end = s.id; // a link cycle (corrupt data): every session stands alone rather than appear twice
    if (!chains.has(end)) chains.set(end, []);
    chains.get(end).push(s);
  }

  const out = [];
  for (const [end, members] of chains) {
    const live = byId.get(end);
    const created = members.map((m) => num(m.time?.created)).filter((n) => n != null);
    const updated = members.map((m) => num(m.time?.updated) ?? num(m.time?.created)).filter((n) => n != null);
    const earlier = members.filter((m) => m.id !== end).sort((x, y) => (num(x.time?.created) ?? 0) - (num(y.time?.created) ?? 0));
    out.push({
      id: end,
      slug,
      title: typeof live.title === "string" ? live.title : "",
      createdAt: created.length ? Math.min(...created) : null,
      updatedAt: updated.length ? Math.max(...updated) : null,
      parts: members.length,
      earlierIds: earlier.map((m) => m.id),
      projects: projectsOfConversation(jobs, new Set(members.map((m) => m.id))),
    });
  }
  return out.sort((x, y) => (y.updatedAt ?? 0) - (x.updatedAt ?? 0) || (y.createdAt ?? 0) - (x.createdAt ?? 0));
}

/**
 * Which agent a session belongs to, by where it runs: a session whose directory is an agent's home folder is that agent's conversation.
 * `homes` maps a slug to its home folder (and any other spelling of it, e.g. its real path).
 * @param {string|null|undefined} directory
 * @param {ReadonlyArray<{ slug: string, homes: ReadonlyArray<string> }>} agents
 * @returns {string|null} the slug
 */
export function agentOfDirectory(directory, agents) {
  if (typeof directory !== "string" || !directory) return null;
  const trimmed = directory.replace(/\/+$/, "");
  return agents.find((a) => a.homes.some((h) => h.replace(/\/+$/, "") === trimmed))?.slug ?? null;
}
