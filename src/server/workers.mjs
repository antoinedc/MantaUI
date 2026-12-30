// Tasks on Freestyle machines, as the server sees them (docs/proposals/v3-briefs/M1-F-split.md): starts the coordinator's process,
// passes `/worker/v1` through to it, and joins the job engine (`remote`), the session host and the server's own readers to it. Off (no
// `workers.json` saying `enabled: true` and no saved key, no task on a machine): nothing starts, no timer runs, no file is written.
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startCoordinator } from "../coordinator/link/client.mjs";
import { FILE_HEADER, SESSIONS_HEADER } from "../coordinator/link/common.mjs";
import { createSessionHost } from "../coordinator/link/sessionHost.mjs";
import { createLocalWorker } from "./localWorker.mjs";
import { createRemoteJobs, within } from "../coordinator/runs/remoteJobs.mjs";
import { createStartTracker, serverState } from "../coordinator/runs/serverState.mjs";
import { createWorkerSettings, OWN_ACCOUNT, recipeOf } from "../coordinator/runs/settings.mjs";
import { serverOnlyRoot, statePath } from "../shared/paths.mjs";
import { scratchDir } from "./dataVolume.mjs";
import { describeBuild } from "../cli/manta.mjs";
import { CREDENTIALS_PATH } from "./claudeAuth.mjs";
import { readClaudeCredentialsFile, readCodexEntryFile } from "./accounts.mjs";
import { extractAccountId } from "./codexRefresh.mjs";
import { createAgentPublisher, REMOTE_CALL_CONFIG } from "./agentPublish.mjs";
import { isDirectLoopbackRequest } from "./accountsRoute.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { isQuestionForm } from "../shared/opencodeV2.mjs";
import { readOpencodeConfig } from "./providers.mjs";
import { readFreestyleSandbox } from "./sandboxes.mjs";
import { resolveRoute } from "./modelRoute.mjs";
import { listOpencodeModels } from "./opencodeAdmin.mjs";
import { readLiveCodexEntry, readProviderApiKeyOrThrow, readProviderOAuthToken } from "./opencode.mjs";
import { createFreestyleLimits } from "./freestyleLimits.mjs";

const PLUGIN = fileURLToPath(new URL("../coordinator/runs/plugin.mjs", import.meta.url));
const OWN_PLUGIN = fileURLToPath(new URL("../coordinator/runs/ownPlugin.mjs", import.meta.url));
const ASK_AGAIN_MS = 30_000; // one question reaches the server by its live event and by the link's own event
const LOGIN_FILE_CHECK_MS = 5000;
const SERVER_FACTS_MS = 5000;
const SETTINGS_WAIT_MS = 5000; // how long a save of a limit waits for the coordinator to take it

/** Test seam, as `opencode.mjs`'s `_setApiBase`: the fake Freestyle's plugin, a local forge remote, a public address, a way in once started. */
let testOverrides = {};
export function _setWorkerTestOverrides(next) {
  testOverrides = next ?? {};
}

const isWorkerPath = (path) => path === "/worker/v1" || path.startsWith("/worker/v1/");
const runRoot = (key) => key.slice(0, key.lastIndexOf(":"));
const runAttempt = (key) => Number(key.slice(key.lastIndexOf(":") + 1));
const onMachine = (job) => job.place?.on === "machine";
/** On another computer (not the local worker's). */
const offBox = (job) => onMachine(job) && !job.place.local;
const newestAttempt = (jobs) => jobs.reduce((a, b) => (runAttempt(b.place.key) > runAttempt(a.place.key) ? b : a));

/**
 * The server's own fetch of a project's forge, for a machine that asks: a second publisher that takes a folder, with its own bare
 * copies. → `(directory) => { repo, branch }`. The forge login stays here.
 */
export function createForgeFetch({ git, copiesDir, storePath, allowLocalRemotes = false }) {
  const publisher = createAgentPublisher({
    git,
    copiesDir,
    store: { read: async () => readJsonSync(storePath, null), write: (s) => writeJsonAtomic(storePath, JSON.stringify(s)) },
    sessionDirectory: (directory) => directory,
    forge: {}, // fetch only
    allowLocalRemotes,
  });
  return async (directory) => {
    const res = await publisher.fetch({ sessionID: directory });
    if (!res.ok) throw new Error(res.message);
    const config = allowLocalRemotes ? [] : REMOTE_CALL_CONFIG;
    const out = await git(["--git-dir", res.copyPath, ...config, "ls-remote", "--symref", "origin", "HEAD"], { timeoutMs: 120_000, env: { GIT_TERMINAL_PROMPT: "0" } });
    const branch = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(String(out?.stdout ?? ""))?.[1];
    if (!branch) throw new Error("the remote names no default branch");
    return { repo: res.copyPath, branch };
  };
}

/**
 * An agent's OpenCode definition as this box has it now (the config block agents.mjs compiles, its prompt file read), for the machine
 * that runs its task; null for the built-in one. Throws when it isn't there: the task then runs on the box.
 */
export async function agentDefinition(agent, { readConfig = readOpencodeConfig } = {}) {
  const block = (await readConfig()).agent?.[agent];
  // the engine's built-in agent needs no definition, unless this box gives it a prompt of its own
  if (agent === "build" && !block?.prompt) return null;
  const file = /^\{file:(.+)\}$/.exec(block?.prompt ?? "")?.[1];
  const prompt = file
    ? await readFile(file, "utf8").catch((e) => {
        throw new Error(`the compiled prompt of "${agent}" can't be read (${e.code ?? e.message})`);
      })
    : block?.prompt;
  if (!prompt?.trim()) throw new Error(`the box has no definition of "${agent}"`);
  return { description: block.description, mode: block.mode, permission: block.permission, prompt };
}

const without = (o, keys) => (o && typeof o === "object" ? Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k))) : o);
const FOLDER_FIELDS = ["location", "directory"];

/**
 * A machine's event without the folders it wrote itself: a session's folder, and so the project whose knowledge it may see, comes from the
 * coordinator's record. (A tool's own `location` stays: a running command's output is asked for with it, of the machine.)
 */
function withoutFolders({ location, properties, ...evt }) {
  if (evt.data && typeof evt.data === "object") {
    evt.data = without(evt.data, FOLDER_FIELDS);
    for (const k of ["info", "session"]) if (evt.data[k]) evt.data[k] = without(evt.data[k], FOLDER_FIELDS);
  }
  return location && String(evt.type).startsWith("session.tool.") ? { ...evt, location } : evt;
}

/**
 * deps, all read at call time: oc (opencode.mjs), engine() (the delegate engine), records() (the job records), git(args, opts),
 * copiesDir, registry() (the knowledge registry, opened), seats() (the seat assigner), onAccounts(listener) → unsubscribe,
 * publicUrl(), boxId(), api (this server's loopback address), releaseRoot, onEvent(raw) (the opencode event pump),
 * resync(sessionIds) (the re-read after a stream reconnect), hasForm(formID), onAccountRefused(why) (the Freestyle account said no).
 */
export async function createWorkers({ oc, engine, records, git, copiesDir, registry, seats, onAccounts, publicUrl, boxId, api, releaseRoot, onEvent, resync, hasForm, askHolder = () => undefined, onAccountRefused = () => {}, ownServers = null, taskSecrets, settingsFile = statePath("workers.json"), log = console.log, start = startCoordinator }) {
  // Manta's own copy of the key (`ownFreestyleKey.mjs`), and beside it the one in use
  const keyCopy = join(serverOnlyRoot(), "freestyle-key");
  const read = createWorkerSettings({ file: settingsFile, absent: () => (existsSync(keyCopy) ? OWN_ACCOUNT : null), log });
  const enabled = () => read()?.enabled === true;
  const freestyleLimits = createFreestyleLimits({ file: settingsFile, keyCopy, log: (line) => log(`[workers] ${line}`) });
  // launches that failed to start on a server of the user's own: memory only
  const starts = createStartTracker();
  let listError = "";
  /** A list that can't be read counts as no server, and is said once: it must not stop the box, at its start or later. */
  const ownList = () => {
    try {
      return ownServers ? ownServers.list().filter((s) => s.address) : [];
    } catch (e) {
      if (listError !== e.message) log(`[workers] ${(listError = e.message)}`);
      return [];
    }
  };
  const machinesOn = () => enabled() || ownList().length > 0;
  // tasks already on a machine finish, also when workers were turned off before this start
  const busyAtBoot = async () => ((await records()) ?? []).some((j) => j.status === "running" && (offBox(j) || j.launchState === "placing"));
  const wantedAtBoot = machinesOn() || (await busyAtBoot());
  const version = (await describeBuild(releaseRoot)).version;

  let link = null;
  let withMachines = false;
  let withOwn = false;
  let jobs = null;
  let host = null; // the session host, with the sessions that went back to the box taken out
  let unsubscribe = null;
  let watched = null;
  let sentSettings = "";
  let sending = Promise.resolve(true); // whether the coordinator took what was sent last
  /** Sessions whose machine launch was refused or given up: they are this box's, whatever the coordinator once said of them. */
  const boxed = new Set();
  const asked = new Map(); // ask id → when it was passed on

  /** Set while the box's own engine is asked about a session: no machine's session host takes that request. */
  const ofBox = new AsyncLocalStorage();
  async function boxSession(sessionId) {
    const { state } = await ofBox.run(true, () => oc.readSession(sessionId));
    if (state === "unknown") throw new Error(`opencode can't say whose session ${sessionId} is`);
    return state === "found";
  }

  const limits = (s) => ({ projects: s?.projects ?? {}, maxMachines: s?.maxMachines, dailyUsd: s?.dailyUsd });

  /** A question or permission request of a machine's task takes the box's own path, as if its event had just arrived. */
  async function question({ ask }) {
    const now = Date.now();
    for (const [id, at] of asked) if (now - at > ASK_AGAIN_MS) asked.delete(id);
    // an id another task holds is ignored: a machine writes its own ids, and an answer must reach the task that asked
    const holder = askHolder(ask.kind, ask.body.id);
    if (holder && holder !== ask.body.sessionID) return void log(`[workers] a ${ask.kind} of session ${ask.body.sessionID} has the id of another's: ignored`);
    if (asked.has(ask.askId)) return;
    if (ask.kind === "question" && (await hasForm(ask.body.id))) return;
    asked.set(ask.askId, now);
    if (ask.kind === "question") onEvent({ type: "form.created", data: { form: ask.body } });
    else onEvent({ type: "permission.asked", data: ask.body });
  }

  function liveEvent(evt) {
    const d = evt.data;
    if (boxed.has(d?.sessionID ?? d?.form?.sessionID ?? d?.info?.metadata?.sessionID)) return;
    if ((evt.type === "form.created" && isQuestionForm(d?.form)) || evt.type === "permission.asked") return; // `question` brings it once it is stored
    onEvent(withoutFolders(evt));
  }

  /** What was missed for these sessions is read again: the chats, then the questions nobody heard. */
  async function onResync(sessionIds) {
    const ids = sessionIds.filter((id) => !boxed.has(id));
    await resync(ids);
    for (const sid of ids) {
      for (const body of await oc.listQuestionForms(sid, { strict: true })) await question({ ask: { askId: body.id, kind: "question", body } });
      for (const body of await oc.listPermissions(sid)) await question({ ask: { askId: body.id, kind: "permission", body } });
    }
  }

  /** The newest ChatGPT login of the seat that serves the task's conversation on this box. Read only: only the box renews it. */
  async function chatgptLogin(job, model) {
    const seat = await seats().resolve("codex", job.childSessionID, job.parentSessionID, { model: model.modelID });
    if (!seat.live && !seat.credentialFile && seat.reason !== "no-seats") throw new Error("no seat can serve");
    const entry = seat.live || !seat.credentialFile ? await (testOverrides.liveCodex ?? readLiveCodexEntry)() : await readCodexEntryFile(seat.credentialFile);
    return entry && { access: entry.access, accountId: entry.accountId ?? extractAccountId({ access_token: entry.access }) };
  }

  /** Claude: the newest login of the seat that serves the task's conversation on this box. Any other model: its route from here. */
  async function loginFor(job, model) {
    if (model.providerID !== "anthropic") {
      const list = testOverrides.listModels ?? listOpencodeModels;
      // (as the task's folder has it, which the machine's engine works in; and as the box has it outside any project)
      const models = { models: () => list({ directory: job.parentDirectory }), outsideModels: () => list({ directory: homedir() }) };
      return resolveRoute(model, { ...models, apiKey: readProviderApiKeyOrThrow, oauthToken: readProviderOAuthToken, chatgpt: () => chatgptLogin(job, model), ...testOverrides.route });
    }
    const seat = await seats().resolve("claude", job.childSessionID, job.parentSessionID, { model: model.modelID });
    if (!seat.live && !seat.credentialFile && seat.reason !== "no-seats") throw new Error("no seat can serve");
    const creds = await readClaudeCredentialsFile(seat.live || !seat.credentialFile ? CREDENTIALS_PATH : seat.credentialFile);
    return { token: creds?.accessToken };
  }

  function onLoginChange(listener) {
    const accounts = onAccounts(listener);
    watched = () => listener();
    watchFile(CREDENTIALS_PATH, { interval: LOGIN_FILE_CHECK_MS, persistent: false }, watched);
    unsubscribe = () => (accounts(), unwatchFile(CREDENTIALS_PATH, watched));
  }

  /** The newest record of the task whose machine run is `key`'s. */
  const ofTask = async (key) => ((await records()) ?? []).filter((j) => onMachine(j) && runRoot(j.place.key) === runRoot(key));

  /** A usage row of an attempt that no record names any more (the task was resumed) lands on the task's newest round, once. */
  async function usage(key, row) {
    const mine = await ofTask(key);
    if (mine.some((j) => j.place.usageRows?.includes(row.id))) return;
    const rounds = mine.filter(offBox); // (the local worker's number is not a newer round)
    const to = mine.some((j) => j.place.key === key) || rounds.length === 0 ? key : newestAttempt(rounds).place.key;
    await engine().remoteUsage(to, row);
  }

  /** Every server the box lists, or null when the list can't be read: nothing may be forgotten for that. */
  function listedIds() {
    try {
      return ownServers?.ids() ?? null;
    } catch (e) {
      log(`[workers] ${e.message}`);
      return null;
    }
  }

  /** → `rows` (of `ownServers.list()`), each with what state it is in now: the one answer for placement and for the app's list. */
  async function serverViews(rows) {
    if (!rows.length) return [];
    let facts = {};
    if (ensure()) {
      try {
        facts = await within(link.ownServers(), SERVER_FACTS_MS);
      } catch (e) {
        log(`[workers] the coordinator can't be asked about the servers: ${e?.message ?? e}`);
      }
    }
    const now = Date.now();
    return rows.map((row) => {
      // (without the coordinator's answer nobody knows what work is only there: null, never "none")
      const { running = 0, unsaved = null, copies, lostAt } = facts[row.id] ?? {};
      return { ...row, running, unsaved, ...serverState(row, { now, running, lostAt, copies, startsUntil: starts.restingUntil(row.id) }) };
    });
  }

  /** → the running link, started now if it isn't, or null when a machine could not reach this box. */
  function ensure({ machines = true } = {}) {
    // the machines of the user's own servers are another plugin: the first server starts the coordinator again with it
    const own = ownList();
    const wantsOwn = own.length > 0 || existsSync(statePath("coordinator-own-servers.json"));
    if (link && (withMachines || !machines) && (withOwn || !wantsOwn)) return link;
    // a box only its own servers reach (over a tailnet) has the address they joined with
    const address = enabled() || wantedAtBoot || machines || wantsOwn ? (testOverrides.publicUrl ?? (publicUrl() || own[0]?.address)) : null;
    if (machines && !address) {
      log("[workers] this box has no address a machine can reach, so tasks run on the box");
      return null;
    }
    // started for the local worker alone, and machines are wanted now: started again with them (nothing it holds is lost)
    const before = link;
    unsubscribe?.();
    withMachines = !!address;
    withOwn = withMachines && wantsOwn;
    const url = address || api;
    const s = read();
    // without a path written by hand: the copy
    const keys = s?.keyFile ? { keyFile: s.keyFile } : { keyFile: keyCopy, usedKeyFile: `${keyCopy}.used` };
    sentSettings = JSON.stringify(limits(s));
    const sessions = createSessionHost({ engine: () => link?.engine() ?? null, onEvent: liveEvent, onResync });
    host = {
      ...sessions,
      owns: (id) => !ofBox.getStore() && !boxed.has(id) && sessions.owns(id),
      running: () => sessions.running().filter((id) => !boxed.has(id)),
    };
    const forge = createForgeFetch({ git, copiesDir, storePath: statePath("coordinator-forge.json"), allowLocalRemotes: testOverrides.allowLocalRemotes });
    const handlers = {};
    link = null;
    const startNow = () => start({
      config: {
        api,
        dbPath: statePath("coordinator.sqlite"),
        logDir: statePath("coordinator-logs"),
        tmpDir: statePath("coordinator-tmp"),
        // with a data volume, the files a task is prepared from are made there instead, and not in the system temp folder (dataVolume.mjs)
        scratchDir: scratchDir(),
        filesDir: statePath("coordinator-files"),
        // a kept machine may run an older release of this box
        accept: { min: "0.0.0", max: version },
        desired: { build: version, sha256: "0".repeat(64), url },
        ...(withMachines
          ? {
              plugin: testOverrides.plugin ?? (withOwn ? OWN_PLUGIN : PLUGIN),
              machines: { url, box: boxId(), home: homedir(), stateFile: statePath("coordinator-machines.json"), ...keys, releaseRoot, settings: limits(s), ...(withOwn ? { own: { servers: own.map(({ id, address }) => ({ id, address })), listed: listedIds() } } : {}), ...testOverrides.machines },
            }
          : {}),
        ...testOverrides.config,
      },
      handlers,
      fetchForge: forge,
      boxSession,
      runSecrets: ({ runKey, sessionId, projectId, name }) => {
        if (!taskSecrets) throw new Error("this server hands no secrets to machines");
        return taskSecrets({ runKey, sessionID: sessionId, projectId, key: name });
      },
      serverCommand: async ({ serverId, argv, stdin, file, timeoutMs }) => {
        if (!ownServers.reachable(serverId)) throw new Error("the server can't be reached");
        return ownServers.send(serverId, argv, stdin, { file, timeoutMs });
      },
    });
    link = startNow();
    before?.close().catch((e) => log(`[workers] the earlier coordinator did not close: ${e?.message ?? e}`));
    jobs = createRemoteJobs({
      link,
      engine: () => ({
        remoteResult: (...a) => engine().remoteResult(...a),
        remoteProgress: (...a) => engine().remoteProgress(...a),
        remoteHealth: (...a) => engine().remoteHealth(...a),
        remoteWaiting: (...a) => engine().remoteWaiting(...a),
        remoteUsage: usage,
        remoteRescued: (...a) => engine().remoteRescued(...a),
      }),
      settings: read,
      servers: () => serverViews(ownList()),
      started: (serverId, ok) => starts.started(serverId, ok),
      home: homedir(),
      projectOf: async (directory) => (await (await registry())?.lookup(directory))?.slug ?? null,
      author: async (directory) => {
        const value = async (name) => String((await git(["-C", directory, "config", name]))?.stdout ?? "").trim();
        return { name: await value("user.name"), email: await value("user.email") };
      },
      git: async (directory, args) => String((await git(["-C", directory, ...args]))?.stdout ?? ""),
      loginFor,
      onLoginChange,
      liveRuns: async () => ((await records()) ?? []).filter((j) => j.status === "running" && offBox(j)),
      packFor: async (job, slug) => ({ home: homedir(), agent: job.agent.replace(/^agent-/, ""), seat: `${slug}.md`, definition: await agentDefinition(job.agent) }),
      question,
      conv: (event) => sessions.conv(event),
      keyOfSession: async (sessionId) => {
        const mine = ((await records()) ?? []).filter((j) => offBox(j) && j.childSessionID === sessionId);
        return mine.length ? newestAttempt(mine).place.key : null;
      },
    });
    Object.assign(handlers, jobs.handlers, {
      // both: each reads its own part of what the link sends only once
      connected: (at) => {
        // a coordinator started again holds the limits of its first start: the ones in force are sent to it
        if (withMachines) {
          sentSettings = "";
          sendSettings();
        }
        return Promise.all([jobs.handlers.connected(at), sessions.connected(at)]);
      },
      run: ({ key, status }) => local?.ran(key, status),
      account: ({ why }) => onAccountRefused(why),
    });
    oc.setSessionHost(host);
    return link;
  }

  /**
   * The coordinator reads its limits once at its start: a change of the file is sent before the next placement.
   * → whether it took them.
   */
  function sendSettings() {
    const next = limits(read());
    const text = JSON.stringify(next);
    if (text === sentSettings) return sending;
    sentSettings = text;
    // a placement doesn't wait for it (it has 20 seconds); a failure is sent again with the next one
    sending = link.settings(next).then(
      () => true,
      (e) => {
        sentSettings = "";
        log(`[workers] the new settings did not reach the coordinator: ${e?.message ?? e}`);
        return false;
      },
    );
    return sending;
  }

  const UNREACHABLE = "this box has no address a machine can reach";
  /** An accepted session is the machine's at once: asked before its first status arrives, the box would not have it. */
  const claim = (res) => {
    if (!res.accepted) return res;
    boxed.delete(res.sessionId);
    if (!host.owns(res.sessionId)) host.conv({ kind: "status", status: { id: res.sessionId, state: "busy" } });
    return res;
  };
  const need = () => {
    if (!ensure()) throw new Error(UNREACHABLE);
    return jobs;
  };

  const local = createLocalWorker({
    settings: () => read()?.local,
    link: () => ensure({ machines: false }),
    engine,
    records,
    projectOf: async (directory) => (await (await registry())?.lookup(directory))?.slug ?? null,
    syncControls: (job) => oc.syncSessionControls(job.childSessionID, { model: job.launch.model, agent: job.agent }),
    url: api,
    version,
    releaseRoot,
    log,
    ...testOverrides.local,
  });

  /** `deps.remote` of the job engine. */
  const remote = {
    /** Is any machine open to a task now? */
    async free() {
      return machinesOn() && ensure() ? jobs.free() : false;
    },
    /** → "yes": a machine can take this task now; "no": not this task; "full": no machine for any. */
    async room(job) {
      if (!machinesOn() || !ensure()) return "full";
      sendSettings();
      return jobs.room(job);
    },
    async launch(job, options) {
      let why = machinesOn() ? null : "workers are off";
      if (!why && !ensure()) why = UNREACHABLE;
      if (why) {
        // the same key may have been submitted before a restart
        link?.abandon(job.place.key).catch((e) => log(`[workers] run ${job.place.key}: not abandoned: ${e?.message ?? e}`));
        boxed.add(job.childSessionID);
        return { accepted: false, why };
      }
      sendSettings();
      const res = await jobs.launch(job, options);
      if (!res.accepted) boxed.add(job.childSessionID);
      return claim(res);
    },
    async holds(jobId) {
      if (!ensure()) throw new Error(UNREACHABLE);
      return jobs.holds(jobId);
    },
    async nextRound(job, options) {
      if (!ensure()) return { accepted: false, why: UNREACHABLE };
      sendSettings();
      return claim(await jobs.nextRound(job, options));
    },
    stop: async (job) => need().stop(job),
    limits: async (job, limits) => need().limits(job, limits),
    pause: async (job) => need().pause(job),
    async remove(job) {
      need();
      // a running task whose machine is removed goes on the box under the same session: given up for good, also after a restart
      if (job.status !== "running") return jobs.remove(job);
      await link.abandon(job.place.key);
      boxed.add(job.childSessionID);
    },
  };

  /** Is this the coordinator's own call of the server's API, for a machine? */
  const fromMachine = (req) => Boolean(link) && isDirectLoopbackRequest(req) && link.authorizes(req);

  return {
    /** Every listed server as `serverViews` has it, `unsaved` as task titles (null: not known now). Throws when the list can't be read. */
    async servers() {
      if (!ownServers) return [];
      const views = await serverViews(ownServers.list());
      if (!views.some((v) => v.unsaved?.length)) return views;
      const mine = ((await records()) ?? []).filter(onMachine);
      const titleOf = (jobId) => {
        const of = mine.filter((j) => runRoot(j.place.key) === jobId);
        const job = of.length ? newestAttempt(of) : null;
        return job?.title || job?.name || "a task";
      };
      return views.map((v) => ({ ...v, unsaved: v.unsaved?.map(titleOf) ?? null }));
    },
    /** The sandbox providers as the app's list has them (`sandboxes.mjs`). Never throws. */
    async sandboxes() {
      return [
        await readFreestyleSandbox({
          settings: read,
          limits: freestyleLimits.state,
          settingsFileThere: () => existsSync(settingsFile),
          keyCopy,
          publicUrl: () => testOverrides.publicUrl ?? publicUrl(),
          stateFile: statePath("coordinator-machines.json"),
          live: async () => {
            if (!ensure()) throw new Error(UNREACHABLE);
            return link.capacity();
          },
          taskOf: async (runKey) => {
            const mine = (await ofTask(runKey)).filter((j) => j.place.key);
            if (!mine.length) return { title: "a task", project: "" };
            const job = newestAttempt(mine);
            return { title: job.title || job.name || "a task", project: job.project?.name || basename(job.parentDirectory ?? ""), paused: job.status === "paused" };
          },
          log: (line) => log(`[workers] ${line}`),
        }),
      ];
    },
    /**
     * One of Freestyle's limits, as the user sets it: saved, and the coordinator told at once. → `freestyleLimits.mjs`'s `set`,
     * with `notInUse` when the coordinator didn't take it in time.
     */
    async setFreestyleLimit(key, value) {
      const res = await freestyleLimits.set(key, value);
      // (what runs goes on: the limits are only asked when something new starts)
      if (!res.ok || !link || !withMachines) return res;
      const taken = sendSettings();
      // (with Freestyle turned off there is nothing to take it into use)
      if (!enabled()) return res;
      const inUse = await within(taken, testOverrides.settingsWaitMs ?? SETTINGS_WAIT_MS).catch(() => false);
      return inUse ? res : { ...res, notInUse: true };
    },
    /** Does a task run, or start, on that server? Throws when that can't be known. */
    async serverBusy(serverId) {
      if (!ensure()) throw new Error(UNREACHABLE);
      if (jobs.placing(serverId)) return true;
      return ((await within(link.ownServers(), SERVER_FACTS_MS))[serverId]?.running ?? 0) > 0;
    },
    /** A server's row went: the coordinator forgets what it keeps of it. Not running: it does at its next start. */
    async serversRemoved() {
      const ids = listedIds();
      if (link && withOwn && ids) await link.ownListed(ids);
    },
    keyCopy,
    /** The machines' settings in force: `workers.json`, or what a saved key turns on. */
    settings: read,
    /** The engine's `deps.remote`: nothing while workers are off and nothing was started. Read at every use. */
    remote: () => (withMachines || wantedAtBoot || machinesOn() ? remote : undefined),
    /** The engine's `deps.local`: the worker beside this server. */
    local: () => (local.wanted() ? local : undefined),
    /** Called once the server listens: with workers on, runs that survived a restart report to it from here on. */
    start() {
      if (wantedAtBoot) ensure();
      // one left running by an earlier server reports to this one from here on, or is switched off
      if (local.wanted()) void local.sweep().catch((e) => log(`[workers] the local worker at start: ${e?.message ?? e}`));
      testOverrides.started?.({ engine, registry });
    },
    /** `/worker/v1` goes to the coordinator, whose own token check decides. → false: not ours, the server's gates apply. */
    pipeHttp(req, res, path) {
      if (!link || !isWorkerPath(path)) return false;
      link.pipeHttp(req, res);
      return true;
    },
    pipeUpgrade(req, socket, head, path) {
      if (!link || !isWorkerPath(path)) return false;
      link.pipeUpgrade(req, socket, head);
      return true;
    },
    /** The coordinator's own calls of the server's API for a machine's tools: its token, the allowlisted routes, this machine only. */
    authorizes: fromMachine,
    /** Is this project listed for sandbox machines in the box's own settings? Shared knowledge sends a common page out only if so. */
    setUpForSandboxes: (projectId) => Boolean(recipeOf(read(), projectId)),
    /** The uploaded copy a machine's tool call names, to be read in place of the path in the call. Only on the coordinator's own call. */
    fileOf: (req) => (req.headers[FILE_HEADER] && fromMachine(req) ? decodeURIComponent(req.headers[FILE_HEADER]) : undefined),
    /** The sessions whose hosted pages a machine's call covers; undefined for the box's own calls, which cover all. */
    pageOwners: (req) => (fromMachine(req) ? new Set(String(req.headers[SESSIONS_HEADER] ?? "").split(",").filter(Boolean)) : undefined),
    /** Of these running sessions, the ones that run on this box. */
    localSessions: (ids) => (host ? ids.filter((id) => !host.owns(id)) : ids),
    /** Of these live task ids (a Set, taken from), the ones that run on this box. */
    boxTasks(ids, jobRecords) {
      for (const j of jobRecords) if (offBox(j)) ids.delete(j.id);
      return ids;
    },
    async close() {
      unsubscribe?.();
      await link?.close();
    },
  };
}
