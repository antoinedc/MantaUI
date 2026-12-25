// projectStart.mjs — where work started on the "+" screen goes (spec docs/superpowers/specs/2026-12-24-start-work-new-or-existing-project.md §7):
// which of the person's projects a folder belongs to, the project's folder, and the workspace a new conversation opens in. Capability `project-start-1`.
//
// Nothing here writes: the registry is only LOOKED UP (never `identify`, which registers), and no chat or window is opened.
//
// "Your projects" are the sidebar's, plus any project a workspace is open on now (the sidebar's read is kept up to a minute, so a project set up a
// moment ago must already count, or its folder would get a second workspace).
//
// Cost (spec §7): one folder's project is three git runs when cold, kept by the resolver (5 min, then renewed in the background). The repository
// scan asks git NOTHING here for a repository with an origin URL (the scan already read it: the same id the registry keys on); only one without is
// looked up, at most LOOKUP_PARALLEL at a time.

import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { BOX_ID, normalizeRemote } from "./knowledge/identity.mjs";
import { workspaceFoldersOf } from "./work/realProjects.mjs";

const LOOKUP_PARALLEL = 4;

export const UNKNOWN_PROJECT = "That project isn't on this box any more";
export const COULD_NOT_CHECK = "Couldn't check which project this folder belongs to. Try again.";
const noFolder = (name) => `${name} has no folder on this box`;
/** A sentence the client shows as it is (the /rpc route passes the message of an error carrying `rpcStatus`). */
const sentence = (text, rpcStatus = 400) => Object.assign(new Error(text), { rpcStatus });

const expand = (dir, home) => (dir === "~" ? home : dir.startsWith("~/") ? `${home}/${dir.slice(2)}` : dir);

async function mapLimit(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(LOOKUP_PARALLEL, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]);
    }),
  );
  return out;
}

/**
 * @param {object} deps
 * @param {() => Promise<{ get: Function, list: Function, lookup: Function } | null>} deps.registry the project registry, once opened
 * @param {() => Promise<Array<{ slug: string, name: string }>>} deps.sidebarProjects the projects `work:home` lists
 * @param {() => Promise<Array<object>>} deps.sessions the box's tmux listing (`tmux.listProjects`)
 * @param {(slug: string) => Promise<string[]>} deps.projectFolders the project's usable folders, newest first
 * @param {(slug: string) => Promise<string|null>} deps.chatWorkspace the workspace of the project's most recent chat with Manta, never the agents' space
 * @param {string} [deps.agentsSession]
 */
export function createProjectStart({ registry, sidebarProjects, sessions, projectFolders, chatWorkspace, agentsSession = "manta-agents", home = homedir(), statFn = stat, warn = console.warn }) {
  const isDirectory = (p) => statFn(p).then((s) => s.isDirectory(), () => false);

  async function opened() {
    const r = await registry();
    if (!r) throw new Error("the project registry isn't ready yet");
    return r;
  }

  /** The registered project a folder is, for this screen: never the Box pseudo-project (the home folder is nobody's project). */
  async function lookup(reg, folder, options) {
    const found = await reg.lookup(folder, options);
    return found && found.canonicalId !== BOX_ID ? found : null;
  }

  /** slug → the workspaces open on it, those whose own first folder is the project's before those where only a window went there. */
  async function workspaces(reg) {
    const listed = (await sessions()) ?? [];
    const own = listed
      .filter((s) => s?.tmuxSession !== agentsSession)
      .map((s) => ({ name: s.tmuxSession, folders: workspaceFoldersOf([s], { agentsSession }) }));
    const folders = [...new Set(own.flatMap((s) => s.folders))];
    const slugs = await mapLimit(folders, async (f) => (await lookup(reg, f))?.slug ?? null);
    const slugOf = new Map(folders.map((f, i) => [f, slugs[i]]));
    const found = new Map(); // slug → [{ name, depth }]
    for (const s of own) {
      s.folders.forEach((f, depth) => {
        const slug = slugOf.get(f);
        if (!slug) return;
        const at = found.get(slug) ?? [];
        if (!at.some((x) => x.name === s.name)) at.push({ name: s.name, depth: Math.min(depth, 1) });
        found.set(slug, at);
      });
    }
    return new Map([...found].map(([slug, at]) => [slug, at.sort((a, b) => a.depth - b.depth).map((x) => x.name)]));
  }

  async function workspaceOf(slug, open) {
    return (await chatWorkspace(slug)) ?? open.get(slug)?.[0] ?? null;
  }

  async function targetOfProject(reg, slug) {
    const record = await reg.get(slug);
    if (!record) throw sentence(UNKNOWN_PROJECT);
    const name = (await sidebarProjects()).find((p) => p.slug === slug)?.name ?? record.displayName ?? slug;
    const [folder] = await projectFolders(slug);
    if (!folder) {
      // a recorded folder that is still there but couldn't be confirmed is a failed check, not a folder that is gone
      for (const path of record.paths ?? []) if (await isDirectory(path)) throw sentence(COULD_NOT_CHECK, 500);
      throw sentence(noFolder(name));
    }
    return { project: { slug, name }, folder, tmuxSession: await workspaceOf(slug, await workspaces(reg)) };
  }

  async function targetOfDirectory(reg, directory) {
    const folder = resolve(expand(directory, home));
    if (!(await isDirectory(folder))) throw sentence(noFolder(basename(folder) || folder));
    const found = await lookup(reg, folder, { strict: true });
    const none = { project: null, folder, tmuxSession: null };
    if (!found) return none;
    const open = await workspaces(reg);
    const listed = (await sidebarProjects()).find((p) => p.slug === found.slug);
    if (!listed && !open.has(found.slug)) return none;
    return { project: { slug: found.slug, name: listed?.name ?? found.displayName ?? found.slug }, folder, tmuxSession: await workspaceOf(found.slug, open) };
  }

  return {
    /** `projects:start-target`: `{ project }` or `{ directory }` → `{ project: {slug,name}|null, folder, tmuxSession: string|null }`. */
    async startTarget(input) {
      const slug = typeof input?.project === "string" ? input.project : "";
      const directory = typeof input?.directory === "string" ? input.directory : "";
      try {
        if (!slug && !directory) throw new Error("neither a project nor a directory was given");
        const reg = await opened();
        return slug ? await targetOfProject(reg, slug) : await targetOfDirectory(reg, directory);
      } catch (e) {
        if (e?.rpcStatus && e.rpcStatus < 500) throw e;
        warn(`[projects] start-target ${slug || directory}: ${e?.message ?? e}`);
        throw sentence(COULD_NOT_CHECK, 500);
      }
    },

    /** `forge:probe`'s answer with `project: slug | null` on each repository. Worked out on every call: the scan is kept 60 s, this must not be. */
    async withProjects(probe) {
      if (!probe?.repos?.length) return probe;
      const reg = await opened();
      const registered = await reg.list();
      const known = new Set([...(await sidebarProjects()).map((p) => p.slug), ...(await workspaces(reg)).keys()]);
      const repos = await mapLimit(probe.repos, async (repo) => {
        const remote = repo.originUrl ? normalizeRemote(repo.originUrl) : null;
        const slug = remote
          ? registered.find((p) => p.canonicalId === remote.id || p.aliases.includes(remote.id))?.slug
          : (await reg.lookup(repo.path))?.slug;
        return { ...repo, project: slug && known.has(slug) ? slug : null };
      });
      return { ...probe, repos };
    },
  };
}
