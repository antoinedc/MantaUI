// secretAccess.mjs — which project's secrets a conversation gets (secrets.mjs holds the store).
//
// The box decides it from the session, never from what a caller says: a project secret is filed under the registry slug of
// the session's project (`projectScope`, the same rule that limits what a chat may change), so a main chat, its side chats
// and its ordinary chats share them.
//
// Entries saved before that are filed under a workspace (tmux session) name. They stay readable where they were (that
// workspace's windows, `manta-agents` included), and a project's chats also get them when the name is certainly that
// project's: every workspace, or workspace folder, spelled like it (ignoring case) belongs to that one project.
//
// A background task gets no more than before: the entries of the workspace it runs in, plus the project's own only when
// that workspace is the project's or Manta's.

import { basename } from "node:path";
import { homedir } from "node:os";
import {
  findShareable,
  isValidProject,
  listSecrets,
  loadSecrets,
  provideSecret,
  saveSecrets,
  setSecret,
} from "./secrets.mjs";
import { resolveWorkspace } from "./peers.mjs";
import { MANTA_WORKSPACE } from "./workspaceConversation.mjs";
import { BOX_ID } from "./knowledge/identity.mjs";

const UNPLACED =
  "Couldn't tell which project this conversation belongs to, so nothing was saved. Save it for this conversation or for every session instead.";
const NOT_A_PROJECT = `"${MANTA_WORKSPACE}" holds Manta's own chats of every project, so a secret can't be saved for it. Pick a project.`;

const isAgents = (name) => typeof name === "string" && name.toLowerCase() === MANTA_WORKSPACE;
const stripDeleted = (path) => String(path ?? "").replace(/ \(deleted\)$/, "");

/**
 * @param {object} deps
 * @param {(sessionID: string) => Promise<{kind: string, project?: string}>} deps.projectScope  agents.mjs `projectScope`
 * @param {() => Promise<object[]>} deps.listWorkspaces  the box's tmux listing
 * @param {() => Promise<{projects?: object[]}>} deps.configGet  the stored workspace → folder links
 * @param {{ lookup(folder: string): Promise<object|null>, list(): Promise<object[]> }} deps.registry  read-only
 * @param {(sessionID: string) => Promise<{state: string, session?: object}>} deps.readSession
 * @param {(sessionID: string) => Promise<boolean>} deps.isJob  is this session a background task or a routine run
 */
export function createSecretAccess({
  projectScope,
  listWorkspaces,
  configGet,
  registry,
  readSession,
  isJob,
  load = loadSecrets,
  save = saveSecrets,
  publish,
  dir,
  home = homedir(),
  warn = console.warn,
}) {
  /** The workspaces and their folders: the stored link, else the live workspace's own folder. */
  async function links() {
    const live = await listWorkspaces();
    const stored = new Map(((await configGet())?.projects ?? []).map((p) => [p.tmuxSession, p.defaultCwd]));
    const folders = new Map(live.map((p) => [p.tmuxSession, p.startPath || p.defaultCwd]));
    for (const [name, cwd] of stored) if (cwd && cwd !== "~") folders.set(name, cwd);
    const out = [];
    for (const [name, raw] of folders) {
      if (!name || isAgents(name)) continue;
      const folder = stripDeleted(raw).replace(/^~(?=$|\/)/, home).replace(/\/+$/, "");
      const found = folder && folder !== home ? await registry.lookup(folder) : null;
      out.push({ name, folder, slug: found && found.canonicalId !== BOX_ID ? found.slug : null });
    }
    return { live, linked: out };
  }

  /** `name → the projects that could mean it` (null: something spelled so belongs to no project). */
  function claimsOf(linked) {
    const claims = new Map();
    const claim = (name, slug) => {
      const at = name.toLowerCase();
      claims.set(at, (claims.get(at) ?? new Set()).add(slug));
    };
    for (const l of linked) {
      claim(l.name, l.slug);
      if (l.folder && l.folder !== home) claim(basename(l.folder), l.slug);
    }
    return claims;
  }

  const certain = (claims, name, slug) => {
    const of = claims.get(String(name).toLowerCase());
    return !isAgents(name) && of?.size === 1 && of.has(slug);
  };

  /** How a project is shown: its workspace's name, else the registry's; the slug when two projects would read alike. */
  async function namer(linked) {
    const records = await registry.list();
    const shown = new Map(records.map((p) => [p.slug, linked.find((l) => l.slug === p.slug)?.name ?? p.displayName ?? p.slug]));
    const count = new Map();
    for (const name of shown.values()) count.set(name.toLowerCase(), (count.get(name.toLowerCase()) ?? 0) + 1);
    return (entry) => {
      if (!entry.registered) return entry.project;
      const name = shown.get(entry.project);
      return name && count.get(name.toLowerCase()) === 1 ? name : entry.project;
    };
  }

  /** A task, or a subagent of one. Not knowing counts as one: it gets less. */
  async function isBackground(sessionID) {
    try {
      let id = sessionID;
      for (let depth = 0; id && depth < 8; depth += 1) {
        if (await isJob(id)) return true;
        const read = await readSession(id);
        if (read?.state !== "found") return true;
        id = read.session?.parentID;
      }
      return !!id;
    } catch (e) {
      warn(`[secrets] couldn't tell whether session ${sessionID} is a background task: ${e?.message ?? e}`);
      return true;
    }
  }

  /**
   * What `sessionID` gets: `rank(entry)` (see secrets.mjs) and where a "this project" save goes (`target`, null when the
   * project can't be told). `byDirectory`: the agent's tools also reach the workspace holding a window in the session's own
   * folder, as they did before (the folder is read on the box).
   */
  async function accessFor(sessionID, { byDirectory = false } = {}, known = null) {
    const { live, linked } = known ?? (await links());
    if (!sessionID) return { rank: () => null, target: null };
    let directory;
    if (byDirectory) {
      const read = await readSession(sessionID);
      if (read?.state === "found") directory = read.session?.directory;
    }
    const at = resolveWorkspace(live, sessionID, directory);
    const workspace = at?.project?.tmuxSession ?? null;
    const scope = await projectScope(sessionID);
    const slug = scope.kind === "project" ? scope.project : null;
    const claims = claimsOf(linked);
    const background = await isBackground(sessionID);
    const ownRank = at?.matchedBy === "session" ? 1 : 3;
    const projects = !background || (!!workspace && (isAgents(workspace) || certain(claims, workspace, slug)));
    const rank = (s) => {
      if (s.registered) return slug && projects && s.project === slug ? 0 : null;
      if (workspace && s.project === workspace) return ownRank;
      return slug && !background && certain(claims, s.project, slug) ? 2 : null;
    };
    let target = null;
    if (slug) target = { project: slug, registered: true };
    // deliberately no project (home, Manta's folders): a workspace of the user's still keeps its own, as before
    else if (scope.kind === "all" && at?.matchedBy === "session" && !isAgents(workspace)) target = { project: workspace };
    return { rank, target };
  }

  /** The same, for a read: when it can't be worked out the caller still gets shared and conversation secrets. */
  async function readAccess(sessionID, options, known) {
    try {
      return { ...(await accessFor(sessionID, options, known)) };
    } catch (e) {
      warn(`[secrets] couldn't tell the project of session ${sessionID}: ${e?.message ?? e}`);
      return { rank: () => null, target: null };
    }
  }

  async function gather() {
    try {
      const known = await links();
      return { known, nameOf: await namer(known.linked) };
    } catch (e) {
      warn(`[secrets] couldn't read the projects: ${e?.message ?? e}`);
      return { known: { live: [], linked: [] }, nameOf: (entry) => entry.project };
    }
  }

  async function list({ sessionID, all = false, byDirectory = false } = {}) {
    const { known, nameOf } = await gather();
    const rank = all ? null : (await readAccess(sessionID, { byDirectory }, known)).rank;
    return listSecrets({ sessionID, project: rank, includeAll: all, nameOf }, { load });
  }

  async function provide({ key, sessionID, byDirectory = false }) {
    const access = await readAccess(sessionID, { byDirectory });
    const result = await provideSecret({ key, sessionID, project: access.rank, ...(dir ? { dir } : {}) }, { load });
    if (!result.ok && !access.target && /^No secret named/.test(result.error)) {
      return { ...result, error: `${result.error} Couldn't tell which project this conversation belongs to, so it may be missing project secrets.` };
    }
    return result;
  }

  /** A save named by project (Settings, a script: no conversation): the workspace or slug picked, filed under its project. */
  async function namedTarget(name) {
    if (isAgents(name)) return { error: NOT_A_PROJECT };
    const { linked } = await links();
    const workspace = linked.find((l) => l.name === name);
    const slug = workspace ? workspace.slug : (await registry.list()).find((p) => p.slug === name)?.slug;
    return slug ? { project: slug, registered: true } : { project: name };
  }

  async function set(input) {
    const i = input ?? {};
    let target = {};
    if (i.scope === "project") {
      // from a conversation, the project is the box's to decide: a `project` sent along is ignored
      if (i.sessionID) target = (await accessFor(i.sessionID)).target ?? { error: UNPLACED };
      else if (isValidProject(i.project)) target = await namedTarget(i.project);
      else target = { project: null };
      if (target.error) return { ok: false, error: target.error };
    }
    const result = await setSecret(
      {
        key: i.key,
        value: i.value,
        scope: i.scope,
        sessionID: i.sessionID,
        hint: i.hint,
        project: target.project ?? null,
        registered: target.registered === true,
      },
      { load, save, publish },
    );
    if (!result.ok || result.meta.scope !== "project") return result;
    const { nameOf } = await gather();
    return { ...result, meta: { ...result.meta, project: nameOf({ project: target.project, registered: target.registered }) } };
  }

  /** `secret_share`: a project's chat finds only its own project's secrets; Manta's own conversation finds any. */
  async function find(secrets, { key, project, sessionID }) {
    const { known, nameOf } = await gather();
    const scope = await projectScope(sessionID);
    const rank = scope.kind === "all" ? null : (await readAccess(sessionID, {}, known)).rank;
    const found = findShareable(secrets, { key, project, sessionID, nameOf, rank });
    return found.entry ? { ...found, projectName: nameOf(found.entry) } : found;
  }

  return { list, provide, set, find };
}
