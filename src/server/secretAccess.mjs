// secretAccess.mjs — which project's secrets a conversation gets (secrets.mjs holds the store).
//
// The box decides it from the session, never from what a caller says: a project secret is filed under the registry slug of
// the session's project (`projectScope`, the same rule that limits what a chat may change), so a main chat, its side chats
// and its ordinary chats share them.
//
// Entries saved before that are filed under a workspace (tmux session) name. They stay readable where they were (that
// workspace's windows), and a project's chats also get them when the name is certainly that
// project's: a workspace that exists now (live or stored) has exactly that name, capitals included, and is linked to the
// project, and nothing else claims it, in any capitals (every other workspace, workspace folder and project folder, removed
// projects too). A folder's name alone is never enough. Only such a certain entry is retired when the project saves the
// same name again.
//
// One name, several entries, best first: the project's registered one; the conversation's own window's workspace; of
// certain old ones, that of the workspace with a window in the chat's folder, then the latest changed; last, the other
// entries of the workspace found by folder (`manta-agents` among them). The folder orders certain entries for every
// caller, so the secrets card shows the one the agent gets.
//
// A background task gets no more than before: the entries of the workspace it runs in, plus the project's own when that
// workspace is the project's or Manta's, or (a workspace of no project) when the secret was saved in it.
//
// Entries saved under Manta's own workspace (`manta-agents`) are the exception: it holds every project's chats and nothing
// says whose they are, so only work that belongs to no project gets them. A project is told to have it saved again; the
// stored entry stays.
//
// A handed-off task with a shell (its record says `secretTools`), and every task asking from a machine, is judged by its
// record instead: shared entries, its conversation's own, and its project's that are certainly its own. No workspace counts.
// Its project secrets are written under its own session folder, the only place its command rules open. A machine gets
// values only through `machineFiles`, and nothing is written on the box for it.

import { readdir, readFile, rm } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { homedir } from "node:os";
import { secretsRoot } from "../shared/paths.mjs";
import { hasShell } from "./autonomy.mjs";
import {
  findShareable,
  isValidKey,
  isValidProject,
  listSecrets,
  loadSecrets,
  materializedPath,
  provideSecret,
  resolveSecret,
  saveSecrets,
  setSecret,
  TASK_PROJECT_DIR,
  visibleSecrets,
} from "./secrets.mjs";
import { resolveWorkspace } from "./peers.mjs";
import { MANTA_WORKSPACE } from "./workspaceConversation.mjs";
import { BOX_ID } from "./knowledge/identity.mjs";

const UNPLACED =
  "Couldn't tell which project this conversation belongs to, so nothing was saved. Save it for this conversation or for every session instead.";
const NOT_A_PROJECT = `"${MANTA_WORKSPACE}" holds Manta's own chats of every project, so a secret can't be saved for it. Pick a project.`;

const isAgents = (name) => typeof name === "string" && name.toLowerCase() === MANTA_WORKSPACE;
/** An entry saved under Manta's own workspace, before secrets were filed under projects. */
const isSharedWorkspaceEntry = (s) => s.scope === "project" && !s.registered && isAgents(s.project);
const saveAgain = (key) =>
  `"${key}" is an older secret saved under Manta's shared workspace, so no project can use it. Ask the user to save it again for this project.`;
const noSecret = (key) => `No secret named "${key}" is available to this session.`;
const PLAIN_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Does the task's ruleset (the server's form, last match wins) let it call `tool`? */
const allowsTool = (rules, tool) => (rules ?? []).findLast((r) => [tool, "*"].includes(r.permission) && ["*", "**"].includes(r.pattern))?.action === "allow";
const stripDeleted = (path) => String(path ?? "").replace(/ \(deleted\)$/, "");

/**
 * @param {object} deps
 * @param {(sessionID: string) => Promise<{kind: string, project?: string}>} deps.projectScope  agents.mjs `projectScope`
 * @param {(task: {project?: object, parentDirectory: string}) => Promise<{kind: string, project?: string}>} deps.taskScope  agents.mjs `taskScope`
 * @param {() => Promise<object[]>} deps.listWorkspaces  the box's tmux listing
 * @param {() => Promise<{projects?: object[]}>} deps.configGet  the stored workspace → folder links
 * @param {{ lookup(folder: string): Promise<object|null>, list(): Promise<object[]> }} deps.registry  read-only
 * @param {(sessionID: string) => Promise<{state: string, session?: object}>} deps.readSession
 * @param {(sessionID: string) => Promise<boolean>} deps.isJob  is this session a background task or a routine run
 * @param {(sessionID: string) => Promise<object|null>} [deps.taskOfSession]  the newest task record whose session it is
 * @param {(runKey: string) => Promise<object|null>} [deps.taskOfRun]  the running task whose machine run it is
 * @param {(job: object) => Promise<string|null>} [deps.taskProject]  agents.mjs `taskProject`
 */
export function createSecretAccess({
  projectScope,
  taskScope,
  listWorkspaces,
  configGet,
  registry,
  readSession,
  isJob,
  taskOfSession = async () => null,
  taskOfRun = async () => null,
  taskProject,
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

  /**
   * `certain(name, slug)`: can `name` only mean that project? It must be exactly a workspace's name; other spellings and
   * folder names only count against. Closing a workspace or removing a project doesn't end its claim on a name: every
   * project folder the registry knows counts. A project whose folders aren't known could be meant by any name, so then
   * nothing is certain.
   */
  async function certainty(linked) {
    const claims = new Map(); // name → the projects that could mean it (null: something spelled so belongs to no project)
    const claim = (name, slug) => {
      const at = name.toLowerCase();
      claims.set(at, (claims.get(at) ?? new Set()).add(slug));
    };
    for (const l of linked) {
      claim(l.name, l.slug);
      if (l.folder && l.folder !== home) claim(basename(l.folder), l.slug);
    }
    const workspaces = new Set(linked.map((l) => l.name));
    let untold = false;
    for (const p of [...(await registry.list()), ...(await registry.removed())]) {
      if (p.canonicalId === BOX_ID) continue;
      const byPath = [p.canonicalId, ...(p.aliases ?? [])].filter((id) => id?.startsWith("path:")).map((id) => id.slice(5));
      const folders = [...(p.paths ?? []), ...byPath];
      if (folders.length === 0) untold = true;
      for (const folder of folders) claim(basename(folder), p.slug);
    }
    return (name, slug) => {
      const of = claims.get(String(name).toLowerCase());
      return !untold && !isAgents(name) && workspaces.has(name) && of?.size === 1 && of.has(slug);
    };
  }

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

  /** `rank(entry)` (see secrets.mjs) for work of this project (`scope`) in this workspace (`at`: how it was found). */
  async function ranking({ linked, scope, at, near, workspace, background }) {
    const slug = scope.kind === "project" ? scope.project : null;
    const certain = await certainty(linked);
    const link = linked.find((l) => l.name === workspace)?.slug ?? null;
    /** Does this conversation get its project's `entry`? A task only through the workspace it runs in. */
    const reaches = (s) =>
      !background || (!!workspace && (isAgents(workspace) || (link ? link === slug : !!s.workspaces?.includes(workspace))));
    return (s) => {
      if (s.registered) return slug && s.project === slug && reaches(s) ? 0 : null;
      const own = !!workspace && s.project === workspace;
      if (isAgents(s.project) && scope.kind !== "all") return null;
      if (own && at.matchedBy === "session") return 1;
      if (slug && !background && certain(s.project, slug)) return s.project === near ? 1 : 2;
      return own ? 3 : null;
    };
  }

  /**
   * What `sessionID` gets: `rank(entry)` and where a "this project" save goes (`target`, null when the project can't be
   * told). `byDirectory`: the agent's tools also reach the workspace holding a window in the session's own folder, as they
   * did before (the folder is read on the box).
   */
  async function accessFor(sessionID, { byDirectory = false, offBox = false } = {}, known = null) {
    const { live, linked } = known ?? (await links());
    if (!sessionID) return { rank: () => null, target: null, workspace: null };
    const task = await taskOfSession(sessionID);
    if (task && (offBox || task.secretTools)) return taskAccess(task, linked);
    if (offBox) return { rank: () => null, target: null, workspace: null };
    const read = await readSession(sessionID);
    const directory = read?.state === "found" ? read.session?.directory : undefined;
    // the folder gives access only with `byDirectory`; `near` only orders what the caller gets anyway
    const at = resolveWorkspace(live, sessionID, byDirectory ? directory : undefined);
    const near = resolveWorkspace(live, sessionID, directory)?.project?.tmuxSession ?? null;
    const workspace = at?.project?.tmuxSession ?? null;
    const scope = await projectScope(sessionID);
    const slug = scope.kind === "project" ? scope.project : null;
    const background = await isBackground(sessionID);
    const rank = await ranking({ linked, scope, at, near, workspace, background });
    let target = null;
    if (slug) target = { project: slug, registered: true };
    // deliberately no project (home, Manta's folders): a workspace of the user's still keeps its own, as before
    else if (scope.kind === "all" && at?.matchedBy === "session" && !isAgents(workspace)) target = { project: workspace };
    return { rank, target, workspace: at?.matchedBy === "session" ? workspace : null, inProject: !!slug };
  }

  async function taskAccess(task, linked) {
    const slug = await taskProject(task);
    const certain = await certainty(linked);
    const rank = (s) => {
      if (s.registered) return slug && s.project === slug ? 0 : null;
      return slug && certain(s.project, slug) ? 1 : null;
    };
    return { rank, target: slug ? { project: slug, registered: true } : null, workspace: null, inProject: !!slug, task };
  }

  /** Where a task's file of `entry` goes: a project secret under the task's own session folder. */
  const taskPath = (sessionID) => (entry, root) => {
    if (entry.scope !== "project") return materializedPath(entry, root);
    if (!PLAIN_ID.test(sessionID)) throw new Error("that session id can't name a folder");
    return join(root, "sessions", sessionID, TASK_PROJECT_DIR, entry.key);
  };

  /** The same, for a read: when it can't be worked out the caller still gets shared and conversation secrets. */
  async function readAccess(sessionID, options, known) {
    try {
      return { ...(await accessFor(sessionID, options, known)) };
    } catch (e) {
      warn(`[secrets] couldn't tell the project of session ${sessionID}: ${e?.message ?? e}`);
      return { rank: () => null, target: null, workspace: null };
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

  /**
   * For each project entry, the workspaces whose pick in Settings would replace it (`setSecret` below): the project's for
   * an entry that is certainly its own, else the workspace of the same name when it belongs to no project.
   */
  async function replacements(linked) {
    const certain = await certainty(linked);
    const slugs = [...new Set(linked.map((l) => l.slug).filter(Boolean))];
    return (entry) => {
      const slug = entry.registered ? entry.project : slugs.find((s) => certain(entry.project, s));
      const picks = slug ? linked.filter((l) => l.slug === slug) : linked.filter((l) => l.name === entry.project && !l.slug);
      return picks.map((l) => l.name);
    };
  }

  async function list({ sessionID, all = false, byDirectory = false, offBox = false } = {}) {
    const { known, nameOf } = await gather();
    const rank = all ? null : (await readAccess(sessionID, { byDirectory, offBox }, known)).rank;
    const metas = listSecrets({ sessionID, project: rank, includeAll: all, nameOf }, { load });
    if (!all) return metas;
    let replacedBy;
    try {
      replacedBy = await replacements(known.linked);
    } catch (e) {
      warn(`[secrets] couldn't tell which saves replace which secret: ${e?.message ?? e}`);
      return metas;
    }
    const byId = new Map(load().map((s) => [s.id, s]));
    return metas.map((m) => (m.scope === "project" ? { ...m, replaceableFrom: replacedBy(byId.get(m.id)) } : m));
  }

  /** `offBox`: asked for a task on a machine. Nothing is written here: its machine fetches the value. */
  async function provide({ key, sessionID, byDirectory = false, offBox = false }) {
    const access = await readAccess(sessionID, { byDirectory, offBox });
    const pathOf = access.task ? taskPath(sessionID) : materializedPath;
    let result;
    if (offBox) {
      if (!access.task) return { ok: false, error: noSecret(key) };
      const entry = isValidKey(key) ? resolveSecret(load(), key, sessionID, access.rank) : null;
      result = entry ? { ok: true, path: pathOf(entry, dir ?? secretsRoot()), key: entry.key, hint: entry.hint ?? "" } : { ok: false, error: noSecret(key) };
    } else result = await provideSecret({ key, sessionID, project: access.rank, pathOf, ...(dir ? { dir } : {}) }, { load });
    if (!result.ok && access.inProject && load().some((s) => s.key === key && isSharedWorkspaceEntry(s))) {
      return { ...result, error: saveAgain(key) };
    }
    if (!result.ok && !access.target && /^No secret named/.test(result.error)) {
      return { ...result, error: `${result.error} Couldn't tell which project this conversation belongs to, so it may be missing project secrets.` };
    }
    return result;
  }

  /** A save named by project (Settings, a script: no conversation): the workspace or slug picked, filed under its project. */
  async function namedTarget(name) {
    if (isAgents(name)) return { error: NOT_A_PROJECT };
    const { linked } = await links();
    const picked = linked.find((l) => l.name === name);
    const slug = picked ? picked.slug : (await registry.list()).find((p) => p.slug === name)?.slug;
    return { target: slug ? { project: slug, registered: true } : { project: name }, workspace: picked?.name ?? null, linked };
  }

  async function set(input) {
    const i = input ?? {};
    let target = {};
    let workspace = null;
    let linked = null;
    if (i.scope === "project") {
      // from a conversation, the project is the box's to decide: a `project` sent along is ignored
      if (i.sessionID) {
        const known = await links();
        const access = await accessFor(i.sessionID, {}, known);
        [target, workspace, linked] = [access.target ?? { error: UNPLACED }, access.workspace, known.linked];
      } else if (isValidProject(i.project)) {
        const named = await namedTarget(i.project);
        if (named.error) return { ok: false, error: named.error };
        ({ target, workspace, linked } = named);
      } else target = { project: null };
      if (target.error) return { ok: false, error: target.error };
    }
    // saving a name the project already has replaces it, older entries that are certainly the project's included
    let retires;
    if (target.registered) {
      const certain = await certainty(linked);
      retires = (s) => certain(s.project, target.project);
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
        workspace,
        retires,
      },
      { load, save, publish, ...(dir ? { dir } : {}) },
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
    // nothing else by that name: a project's chat is told why the old one isn't offered
    if (/^No project or conversation secret/.test(found.error) && scope.kind === "project" && secrets.some((s) => s.key === key && isSharedWorkspaceEntry(s))) {
      return { error: saveAgain(key) };
    }
    return found.entry ? { ...found, projectName: nameOf(found.entry) } : found;
  }

  /**
   * The project secret files a task is given, as paths under the secrets folder (`projects/<project>/<key>`): what its
   * permission rules open (autonomy.mjs `jobRules`). Asked before the task's session exists, so from what its record will
   * say: the `workspace` its window goes in, and its `project` or else the folder it was asked from. The same ranking
   * `secret_provide` then answers it with (a task, matched by its own window).
   */
  async function taskFiles({ workspace, project, parentDirectory }) {
    const { linked } = await links();
    const scope = await taskScope({ project, parentDirectory });
    const rank = await ranking({ linked, scope, at: { matchedBy: "session" }, near: workspace, workspace, background: true });
    return visibleSecrets(load(), null, rank)
      .filter((m) => m.scope === "project")
      .map((m) => `projects/${m.project}/${m.key}`);
  }

  /**
   * What the lock lets a command of this conversation open, as paths under the secrets folder: the shared files, and what
   * `secret_provide` gives it and each conversation above it, up to the task or chat it belongs to. `checked` false: that
   * couldn't be worked out, so shared only.
   */
  async function lockFiles(sessionID) {
    // the list names the files: an entry whose names aren't valid ones names none
    const all = load().filter(
      (s) => isValidKey(s.key) && (s.scope !== "project" || isValidProject(s.project)) && (s.scope !== "session" || PLAIN_ID.test(s.sessionID)),
    );
    const fileOf = (entry) => materializedPath(entry, ".");
    const shared = all.filter((s) => s.scope === "shared").map(fileOf);
    const files = new Set(shared);
    try {
      const known = sessionID ? await links() : null;
      let id = sessionID;
      for (let depth = 0; id && depth < 8; depth += 1) {
        const read = await readSession(id);
        if (read?.state !== "found") throw new Error(`session ${id} can't be read`);
        const { rank, task } = await accessFor(id, { byDirectory: true }, known);
        // a handed-off task's project secrets are the copies under its own session folder, where `provide` writes them
        const pathOf = task ? taskPath(id) : materializedPath;
        for (const m of visibleSecrets(all, id, rank)) if (m.scope !== "shared") files.add(pathOf(m, "."));
        id = (await isJob(id)) ? null : read.session?.parentID;
      }
    } catch (e) {
      warn(`[secrets] couldn't check what session ${sessionID} may use: ${e?.message ?? e}`);
      return { checked: false, shared, files: shared };
    }
    return { checked: true, shared, files: [...files] };
  }

  /** At server start: the copies of those entries written for a project's work before it stopped getting them. */
  async function removeSharedWorkspaceFiles() {
    const projects = join(dir ?? secretsRoot(), "projects");
    let names;
    try {
      names = await readdir(projects);
    } catch (e) {
      if (e?.code === "ENOENT") return;
      throw e;
    }
    for (const name of names.filter(isAgents)) await rm(join(projects, name), { recursive: true, force: true });
  }

  /**
   * For the machine of run `runKey`, the files as the box would have them: `[{ path, value }]`, `path` under the secrets
   * folder. Without a `key`: the shared ones whose file is on the box now. With one: that secret, only if the task's rules
   * let it ask. The task is the box's record of the run; a session or project that isn't its own is refused.
   */
  async function machineFiles({ runKey, sessionID, projectId, key }) {
    const task = await taskOfRun(runKey);
    if (!task || task.childSessionID !== sessionID) throw new Error("no running task of the box has that run and session");
    const own = await taskProject(task);
    if (own && own !== projectId) throw new Error("that run is not for the task's project");
    // no rules on the record: nothing says the task may have any
    if (!task.permission?.length || !hasShell(task.permission)) return [];
    const root = dir ?? secretsRoot();
    if (key === undefined) {
      const files = [];
      for (const entry of load().filter((s) => s.scope === "shared" && isValidKey(s.key))) {
        try {
          files.push({ path: entry.key, value: await readFile(materializedPath(entry, root), "utf8") });
        } catch (e) {
          if (e?.code !== "ENOENT") throw e;
        }
      }
      return files;
    }
    if (!allowsTool(task.permission, "secrets_provide")) throw new Error(noSecret(key));
    const access = await readAccess(sessionID, { offBox: true });
    const entry = isValidKey(key) ? resolveSecret(load(), key, sessionID, access.rank) : null;
    if (!entry) throw new Error(noSecret(key));
    return [{ path: relative(root, taskPath(sessionID)(entry, root)), value: entry.value }];
  }

  /** Removes the project secrets written for tasks that no longer run: `running(sessionID)`. */
  async function sweepTaskCopies(running) {
    const sessions = join(dir ?? secretsRoot(), "sessions");
    let ids;
    try {
      ids = await readdir(sessions);
    } catch (e) {
      if (e?.code === "ENOENT") return;
      throw e;
    }
    for (const id of ids) {
      if (!(await running(id))) await rm(join(sessions, id, TASK_PROJECT_DIR), { recursive: true, force: true });
    }
  }

  return { list, provide, set, find, taskFiles, lockFiles, removeSharedWorkspaceFiles, machineFiles, sweepTaskCopies };
}
