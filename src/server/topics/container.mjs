// container.mjs — a registered folder that holds other registered projects is a WORKSPACE ROOT, not a project.
// `/home/dev/projects` may be registered as a project of its own (a plain folder, `path:` id) while every real project lives inside it. Its chats are
// "outside any project": they stay ordinary rows, are never planned into topics and never get a project chat. One rule, used by the planner (a
// folder's project, a job's or request's project) and by the first-send rule, so the two can never disagree.

import { isAgentHomeDir } from "../../shared/sessionRail.mjs";

const trimSlash = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** The folders a registered project is known by: its recorded paths, and the folder of a `path:` canonical id. */
export function projectPaths(project) {
  const out = new Set();
  for (const p of Array.isArray(project?.paths) ? project.paths : []) if (typeof p === "string" && p.startsWith("/")) out.add(trimSlash(p));
  const id = project?.canonicalId;
  if (typeof id === "string" && id.startsWith("path:/")) out.add(trimSlash(id.slice("path:".length)));
  return [...out];
}

/**
 * The slugs of the projects that have another registered project STRICTLY inside one of their folders.
 * @param {{ slug: string, canonicalId?: string, paths?: string[] }[]} projects  the registry's list
 * @returns {Set<string>}
 */
export function containerSlugs(projects) {
  const list = (projects ?? []).filter((p) => p && typeof p.slug === "string").map((p) => ({ slug: p.slug, paths: projectPaths(p) }));
  const out = new Set();
  for (const outer of list) {
    for (const inner of list) {
      if (inner.slug === outer.slug) continue;
      if (outer.paths.some((o) => inner.paths.some((i) => i !== o && i.startsWith(o === "/" ? "/" : `${o}/`)))) {
        out.add(outer.slug);
        break;
      }
    }
  }
  return out;
}

/**
 * The containers of the registry, read at most once a minute (the answer is shared by concurrent callers). A list that can't be read throws:
 * the planner's tick reports it and retries, the first-send rule's failure is logged by the send path and the chat simply is not made a project chat yet.
 * @param {{ list: () => Promise<object[]>, now?: () => number, ttlMs?: number }} d
 */
export function createContainerCheck({ list, now = Date.now, ttlMs = 60_000 }) {
  let hit = null;
  let pending = null;
  const slugs = () => {
    if (hit && now() - hit.at < ttlMs) return Promise.resolve(hit.value);
    if (!pending) {
      pending = (async () => {
        await null; // the guard is set before this body can finish
        try {
          const value = containerSlugs(await list());
          hit = { at: now(), value };
          return value;
        } finally {
          pending = null;
        }
      })();
    }
    return pending;
  };
  return { slugs, isContainer: async (slug) => (await slugs()).has(slug) };
}

/**
 * The first-send rule's answer for a registry lookup: `{ slug }` for a project a chat can belong to, null for no project or for a workspace root.
 * @param {{ slug?: string }|null|undefined} project  `registry.lookup(directory)`
 * @param {{ isContainer: (slug: string) => Promise<boolean> }} check
 */
export async function projectForFirstSend(project, check) {
  if (!project?.slug || (await check.isContainer(project.slug))) return null;
  return { slug: project.slug };
}

/**
 * The project whose project chat this chat can be: an ordinary chat of Manta's in a registered project. Never a task, a routine run, an agent's own
 * conversation, Manta's own, the tracker's, or a workspace root's chat. `undefined` = the session list doesn't show the chat yet.
 * @param {string} sid
 * @param {{ roots: () => { sessionId?: string|null, role?: string }[], isRoutineRun: (sid: string) => Promise<boolean>, projectOfTrackerSession: (sid: string) => string|null,
 *   agentHomes: () => Promise<{ roots: string[] }|null>, directoryOf: (sid: string) => Promise<string|null>, projectOfFolder: (directory: string) => Promise<object|null>,
 *   check: { isContainer: (slug: string) => Promise<boolean> } }} d
 */
export async function projectChatCandidate(sid, d) {
  const node = d.roots().find((n) => n.sessionId === sid);
  if (!node) return undefined;
  if (node.role !== "chat" || d.projectOfTrackerSession(sid) !== null || (await d.isRoutineRun(sid))) return null;
  const directory = await d.directoryOf(sid);
  if (!directory) return null;
  const homes = await d.agentHomes();
  if (!homes) return undefined; // the agents engine isn't up yet
  if (isAgentHomeDir(directory, { roots: homes.roots, leads: [] })) return null; // (no lead excepted: Manta's own conversation is not a project's)
  return projectForFirstSend(await d.projectOfFolder(directory), d.check);
}
