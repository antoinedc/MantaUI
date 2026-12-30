// What the job engine is given as `deps.remote` (docs/proposals/v3-briefs/M1-F-split.md, seam 2), on top of the link client (seam 1).
import { permissionKeyToV2 } from "../../shared/opencodeV2.mjs";
import { placeOnServer, placeRun, UNSAFE_SERVER } from "./placement.mjs";
import { rankServers, takesFollowUp, TAKES_NEW } from "./serverState.mjs";
import { recipeOf } from "./settings.mjs";
import { createKeptWork } from "../../server/keptWork.mjs";
import { ACQUIRE_MS } from "../machines/machines.mjs";

/** The home folder of the worker's user on a machine (scripts/worker/snapshot/provision.sh). */
export const MACHINE_HOME = "/home/manta-worker";
/** How long the coordinator has to say something: is a project ready, is there room, which servers. */
const FACTS_MS = 45_000;
/** A whole launch: preparing the task (6-17 s on a loaded box, Dec 2026) and then its machine's own wait (`ACQUIRE_MS`, machines.mjs). */
const LAUNCH_MS = FACTS_MS + ACQUIRE_MS;
/** A launch that goes to the user's own server: making its workspace there may take 2 minutes (`ownPlugin.mjs`). */
const SERVER_LAUNCH_MS = 150_000;
const CEILING_MS = 2 * 3600_000;
const STALL_MS = 15 * 60_000;
const READ_MS = 8000;
const ASK_MS = 2000;
/** New limits may also go to the machine's provider. */
const LIMITS_MS = 30_000;
/** A route's login changes with no word to us (the engine on the box renews it by itself): it is read again this often. */
const ROUTE_CHECK_MS = 60_000;
const underLimits = ({ machines, spentUsd, blocked }, s) => !blocked && machines < s.maxMachines && spentUsd < s.dailyUsd;

/** `asked`, or a throw after `ms`: the link's calls have no time limit of their own. */
export function within(asked, ms) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("the coordinator did not answer in time")), ms)));
  return Promise.race([asked, late]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());

/** A server as a launch names it to the coordinator, with the user's number of tasks when there is one. */
const thereOf = ({ id, address, maxTasks }) => ({ id, address, ...(maxTasks ? { maxTasks } : {}) });

/** `job.place.key` names the run: the task's first job id and the attempt. */
const runOf = (key) => ({ jobId: key.slice(0, key.lastIndexOf(":")), attempt: Number(key.slice(key.lastIndexOf(":") + 1)) });

/** A home path as both names a machine knows it by: its own home, and the box's, which leads there. */
function spellings(pattern, home) {
  const rest = pattern === home || pattern.startsWith(`${home}/`) ? pattern.slice(home.length) : /^(~|\$HOME)(?=\/|$)/.test(pattern) ? pattern.replace(/^(~|\$HOME)/, "") : null;
  if (rest === null) return [pattern];
  return [...new Set([...(pattern.startsWith(home) ? [] : [pattern]), MACHINE_HOME + rest, home + rest])];
}

/**
 * The box's ruleset in the engine's own form, every rule about its home in both spellings, the task's checkout open under the
 * project's path too, the subagent tool denied (last match wins).
 */
export function machineRules(permission, home, project) {
  return [
    ...(permission ?? []).flatMap((r) => (r.pattern === "**" ? ["*"] : spellings(String(r.pattern), home)).map((resource) => ({ action: permissionKeyToV2(String(r.permission)), resource, effect: r.action }))),
    ...(project ? [project, `${project}/*`].map((resource) => ({ action: "external_directory", resource, effect: "allow" })) : []),
    { action: "subagent", resource: "*", effect: "deny" },
  ];
}

/**
 * The box's definition as the agent file OpenCode reads on the machine (JSON is YAML; the permission rules keep their order). The box's
 * home is rewritten wherever it is named, so the skill paths in the prompt exist there.
 */
function machineDefinition({ prompt, ...meta }, home) {
  const homePath = new RegExp(`(?<![\\w.-])${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\.\\w)`, "g");
  return `---\n${JSON.stringify(meta)}\n---\n${prompt}`.replace(homePath, MACHINE_HOME);
}

/** Takes the token, and every header value of a route (with and without its "Bearer "), out of a message. */
const redact = (message, login) =>
  [login?.token, ...Object.values(login?.headers ?? {}).flatMap((v) => [v, v.replace(/^\w+ /, "")])].reduce((m, secret) => (secret ? m.replaceAll(secret, "[login]") : m), String(message));
/** Claude's login is the box's seat; every other model goes by a route of its own (`modelRoute.mjs`). */
const isClaude = (model) => model.providerID === "anthropic";
/** Where a login goes; "" for Claude's one address. */
const addressOf = (login) => `${login.domain ?? ""}${login.path ?? ""}`;

/**
 * deps: link (the link client), engine() → { remoteResult, remoteProgress, remoteWaiting, remoteUsage }, settings() → workers.json or
 * null, home (this box's), projectOf(directory) → slug, author(directory) → { name, email }, git(directory, args) → stdout,
 * loginFor(job, model) → { token } for Claude, else a route (`modelRoute.mjs`), onLoginChange(listener) (called when a login on the box was renewed), liveRuns() → the records of
 * the running tasks on machines, packFor(job, slug) → packSources, the box's agent definition included (a throw: not sent),
 * question({ ask }) and conv(event) (the server's handlers of those two link events), keyOfSession(sessionId) → that task's newest `place.key`, or null,
 * servers() → the user's own servers as they are
 * now, [{ id, address, addedAt, readings, state, reason?, maxTasks? }] (`serverState.mjs`), started(serverId, ok) (a launch sent there started,
 * or failed to).
 */
export function createRemoteJobs({ link, engine, settings, home, projectOf, author, git, loginFor, onLoginChange, liveRuns, packFor, question, conv, keyOfSession, servers = async () => [], started = () => {}, launchMs = LAUNCH_MS, askMs = ASK_MS, routeCheckMs = ROUTE_CHECK_MS, wait = sleep, log = console.log }) {
  const factsMs = Math.min(launchMs, FACTS_MS);
  const branchOf = (job) => job.branch ?? `${job.name}-${runOf(job.place.key).jobId}`;
  /** serverId → the runs on their way there, which its readings don't count yet. */
  const placing = new Map();
  /** A list that can't be had is no server: the task goes as it would without one. */
  const seen = () =>
    within(Promise.resolve().then(servers), factsMs).catch((e) => {
      log(`[workers] the servers can't be asked about: ${e?.message ?? e}`);
      return [];
    });
  /**
   * A server's `room` for this run. With the user's number, the places taken or being taken there count against it: `taken` (the
   * coordinator's) and the launches on their way, each run once.
   */
  const roomFor = (view, { room, taken = [] }, key) => {
    if (!view.maxTasks) return room;
    const held = new Set([...taken, ...(placing.get(view.id) ?? [])]);
    held.delete(key);
    return Math.max(0, Math.min(room, view.maxTasks - held.size));
  };
  const place = (serverId, key) => placing.set(serverId, (placing.get(serverId) ?? new Set()).add(key));
  const commitHere = (dir, sha) => git(dir, ["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false);
  /** For a commit of a saved state: false only when git says it isn't there (exit 1). Any other failure is no answer, and throws. */
  const objectHere = (dir, sha) => git(dir, ["cat-file", "-e", sha]).then(() => true, (e) => (/^git exited 1:/.test(e?.message) ? false : Promise.reject(e)));

  /** `work` again, with growing pauses, until it succeeds or is no longer wanted. */
  async function retry(what, work, wanted = () => true, hide = String) {
    for (let pause = 1000; wanted(); pause = Math.min(pause * 2, 60_000)) {
      try {
        return void (await work());
      } catch (e) {
        log(`[workers] ${what}: ${hide(e?.message ?? e)}`);
        await wait(pause);
      }
    }
  }

  // ---- the logins of the live runs ----
  /** key → { job, model, given: the last login its machine was given (as JSON), at: its address (unknown for a run from before a restart), want, sent, busy } */
  const runs = new Map();
  const ended = new Set();
  const end = (key) => (ended.add(key), runs.delete(key));
  const track = (key, job, model, login) => void (ended.has(key) || runs.set(key, { job, model, given: JSON.stringify(login), at: login && addressOf(login), want: 0, sent: 0, busy: false }));

  /** An unreadable login's own error may quote it: it is not passed on. */
  async function currentLogin(job, model) {
    let login;
    try {
      login = await loginFor(job, model);
    } catch (e) {
      // (`stays`: why this model can't go to a machine, which names no secret)
      throw new Error(e?.stays ? e.message : "the login can't be read");
    }
    if (!login?.token && !login?.headers) throw new Error("there is no login");
    return login;
  }

  /** Sends the run the newest login until it has it or has ended; one at a time, so an older one never lands last. */
  async function renew(key) {
    const run = runs.get(key);
    if (!run) return;
    run.want++;
    if (run.busy) return;
    run.busy = true;
    const live = () => runs.get(key) === run;
    let login;
    while (live() && run.sent < run.want) {
      await retry(
        `run ${key}: its new login is not there yet`,
        async () => {
          const asked = run.want;
          login = await currentLogin(run.job, run.model);
          const given = JSON.stringify(login);
          // the running engine keeps the config it started with: a new credential never goes to the old address, nor the rule to a new one
          if (run.at !== undefined && addressOf(login) !== run.at) {
            if (!run.moved) log(`[workers] run ${key}: its model's address changed, so its machine keeps the login it has`);
            run.moved = true;
          } else if (given !== run.given) {
            await link.login({ key, ...login });
            run.given = given;
          }
          run.sent = asked;
        },
        live,
        (m) => redact(m, login),
      );
    }
    run.busy = false;
  }

  let changes = 0;
  function renewAll() {
    for (const key of runs.keys()) void renew(key);
    // the runs from before a restart of this server are only in the job records
    const change = ++changes;
    return retry(
      "the running tasks can't be read for a new login",
      async () => {
        for (const job of await liveRuns()) {
          const key = job.place.key;
          if (runs.has(key)) continue;
          track(key, job, job.launch.model);
          void renew(key);
        }
      },
      () => change === changes,
    );
  }
  onLoginChange(() => void renewAll());
  // (Claude's login file is watched; an unchanged route is not sent again)
  setInterval(() => {
    for (const [key, run] of runs) if (!isClaude(run.model) && !run.busy) void renew(key);
  }, routeCheckMs).unref();

  /** Gives the run up: the task goes to the box (or fails to start), and nothing of it may reach the job later. */
  const giveUp = (key) => retry(`run ${key}: not abandoned yet`, () => link.abandon(key));

  // ---- what the link sends only once ----
  async function read(path, lists) {
    const to = link.engine();
    if (!to) throw new Error("the coordinator is not reachable");
    const res = await fetch(`http://127.0.0.1:${to.port}/engine${path}`, { headers: to.headers, signal: AbortSignal.timeout(READ_MS) });
    if (!res.ok) throw new Error(`coordinator ${path} ${res.status}`);
    const body = await res.json();
    if (!lists.every((name) => Array.isArray(body[name]))) throw new Error(`coordinator ${path}: unexpected answer`);
    return body;
  }

  let connects = 0;
  let heard = new Set(); // sessions whose status was passed on since the last connect, live ones included: what is read is older

  async function readQuestions() {
    const { questions, permissions } = await read("/_remote/pending", ["questions", "permissions"]);
    for (const [kind, bodies] of [["question", questions], ["permission", permissions]]) {
      for (const body of bodies) await question({ ask: { askId: body.id, kind, body } });
    }
  }

  /** `done`: the sessions whose waiting messages are dealt with, kept over retries. */
  async function readSessions(done) {
    const { sessions } = await read("/_remote/sessions", ["sessions"]);
    for (const s of sessions) {
      if (heard.has(s.id)) continue;
      await conv({ kind: "status", status: { id: s.id, parentID: s.parentID, state: s.running && !s.closed ? "busy" : "idle" } });
      heard.add(s.id);
    }
    let failed;
    for (const s of sessions) {
      if (s.closed || done.has(s.id)) continue;
      try {
        const { data } = await read(`/api/session/${encodeURIComponent(s.id)}/inbox`, ["data"]);
        const key = data.length ? await keyOfSession(s.id) : null;
        if (key) await handlers.waiting({ key });
        done.add(s.id);
      } catch (e) {
        failed = e; // the others are still read
      }
    }
    if (failed) throw failed;
  }

  function connected() {
    const connect = ++connects;
    const wanted = () => connect === connects;
    heard = new Set();
    const done = new Set();
    void renewAll(); // a login that was on its way when the server stopped
    return Promise.all([
      retry("the open questions are not read", readQuestions, wanted),
      retry("the run states and waiting messages are not read", () => readSessions(done), wanted),
    ]);
  }

  /** For `startCoordinator`'s handlers. A throw leaves a result or a usage row unacknowledged, so it comes again. */
  const handlers = {
    result: async (key, result) => {
      end(key);
      return engine().remoteResult(result.jobId, result.attempt, result);
    },
    usage: async (row) => engine().remoteUsage(`${row.jobId}:${row.attempt}`, row),
    rescued: async (key, news) => engine().remoteRescued(key, news),
    progress: async ({ key, progress }) => engine().remoteProgress(runOf(key).jobId, progress),
    health: async ({ key, health }) => engine().remoteHealth(key, health),
    waiting: async ({ key }) => engine().remoteWaiting(runOf(key).jobId),
    question: async (event) => question(event),
    conv: async (event) => {
      if (event.kind === "status") heard.add(event.status.id);
      return conv(event);
    },
    connected,
  };

  /**
   * `work(late, longer)` within the time limit; `late()` says the answer was already given, `longer()` gives a launch that goes to the
   * user's own server its own limit, counted from the same start. Never throws.
   */
  async function inTime(key, work) {
    let over = false;
    let timer;
    let give;
    const begun = Date.now();
    // the server the run was sent to, until that attempt's end is counted: once
    const there = {
      server: null,
      end(ok) {
        if (this.server) started(this.server, ok);
        this.server = null;
      },
    };
    const timeout = new Promise((resolve) => (give = () => ((over = true), there.end(false), resolve({ accepted: false, why: "no machine in time" }))));
    timer = setTimeout(give, launchMs);
    const longer = () => {
      if (over) return;
      clearTimeout(timer);
      timer = setTimeout(give, begun + SERVER_LAUNCH_MS - Date.now());
    };
    const flight = work(() => over, longer, there);
    let answer;
    try {
      answer = await Promise.race([flight, timeout]);
    } catch (e) {
      answer = { accepted: false, why: String(e?.message ?? e) };
    } finally {
      clearTimeout(timer);
    }
    if (!answer.accepted) {
      log(`[workers] run ${key} is not on a machine: ${answer.why}`);
      end(key);
      // Always, also with nothing submitted: the same key may have been submitted before a restart. Not waited for: the answer is due
      // now. A submission still on its way is abandoned again once it lands. A key is used once, so this never reaches a newer round.
      const again = () => giveUp(key);
      void giveUp(key);
      if (over) void flight.then(again, again);
    }
    return answer;
  }

  /**
   * The user's own servers, asked before Freestyle → `{ on: "machine", server, score, passed }` or `{ on: "box", why }`; null without
   * a server. The ready ones are asked in FR-11's order, and the first with the project prepared and a place takes the task.
   * `claim`: a launch, which holds its place under the user's number from here on; `toServer` lets it go.
   */
  async function onServer(job, slug, baseExists, views, { claim = false } = {}) {
    if (!views.length) return null;
    const facts = { reachable: true, walls: true, snapshotReady: true, room: 1, baseExists };
    const could = placeOnServer(job, facts);
    if (could.on !== "machine") return could;
    if (!slug) return { on: "box", why: "the folder is not a project" };
    const passed = views.filter((v) => v.state !== TAKES_NEW).map((v) => `${v.id}: ${v.reason ?? v.state}`);
    const route = !isClaude(job.launch.model);
    for (const view of rankServers(views.filter((v) => v.state === TAKES_NEW).map((v) => ({ ...v, placing: placing.get(v.id)?.size ?? 0 })))) {
      const there = thereOf(view);
      const scored = `${view.id} (score ${view.score.toFixed(2)})`;
      try {
        const [{ ready }, capacity] = await within(Promise.all([link.prepare({ projectId: slug, repoDir: job.parentDirectory, server: there }), link.capacity(slug, route ? { ...there, route } : there)]), factsMs);
        // (nothing against the server: it takes Claude until it has updated itself)
        if (route && !capacity.routes) {
          passed.push(`${scored}: its release takes Claude only until it updates itself`);
          continue;
        }
        const placed = placeOnServer(job, { ...facts, snapshotReady: ready, room: roomFor(view, capacity, job.place?.key) });
        if (placed.on === "machine") {
          // (no await since the count: two launches can't both take the last place)
          if (claim && view.maxTasks) place(view.id, job.place.key);
          return { on: "machine", server: there, scored, passed };
        }
        passed.push(`${scored}: ${placed.why}`);
      } catch (e) {
        passed.push(`${scored}: did not answer: ${e?.message ?? e}`);
      }
    }
    return { on: "box", why: `no server: ${passed.join("; ")}` };
  }

  /** `answer`, a submission to the server a launch chose: the place it held is let go, however it ends. */
  const toServer = (job, server, answer) => answer.finally(() => placing.get(server.id)?.delete(job.place.key));

  /** A launch that started on a server: its one line (a refused one is said by `inTime`). */
  async function sentTo(job, placed, answer) {
    const result = await answer;
    if (result.accepted) log(`[workers] run ${job.place.key} goes to server ${placed.scored}${placed.passed.length ? `; passed over: ${placed.passed.join("; ")}` : ""}`);
    return result;
  }

  async function submit(job, slug, { model, agent, permission, baseSha, text, kept }, late, longer, attemptThere, own = null) {
    const { jobId, attempt } = runOf(job.place.key);
    // (a launch asked again after a restart may name a server for a task of Freestyle's: it stays where it is, within today's limit)
    if (own && (await link.holder(jobId)) !== "freestyle") longer();
    const s = settings();
    const directory = job.parentDirectory;
    const branch = branchOf(job);
    // (a server's task runs the setup its prepared copy recorded: the coordinator puts it in. A follow-up of a Freestyle task may
    // name a server too, and keeps the project's own)
    const setup = recipeOf(s, slug)?.setup ?? "true";
    // the record's own: the engine finds the round in the conversation by it
    const messageId = job.launch?.messageId ?? `msg_${jobId}_${attempt}`;
    const params = {
      kind: "job",
      // (a task that came back to a machine after a round on the box starts a conversation of its own)
      convId: job.place.conv ?? `job-${jobId}`,
      projectId: slug,
      workdir: { source: "bundle", localPath: directory, branch, baseSha, setup, author: await author(directory), ...(kept ? { kept } : {}) },
      session: {
        id: job.childSessionID,
        agent,
        model: `${model.providerID}/${model.modelID}${model.variant ? `#${model.variant}` : ""}`,
        ruleset: machineRules(permission, home, directory),
        prompt: { messageId, text },
        ...(job.title ? { title: job.title } : {}),
        ...(job.parentSessionID ? { parentId: job.parentSessionID } : {}),
      },
      limits: { ceilingMs: job.ceilingMs ?? CEILING_MS, stallMs: STALL_MS },
      credMode: "edge",
    };
    const login = await currentLogin(job, model);
    const sources = await packFor(job, slug);
    const defined = sources?.definition ? { ...sources, definition: { name: agent, text: machineDefinition(sources.definition, home) } } : sources;
    // (a route's `config` is how the machine's engine knows the model: it holds no secret, and is scanned with the rest)
    const packSources = defined && { ...defined, commands: true, attached: job.attachedFiles ?? [], ...(login.config ? { config: login.config } : {}) };
    if (late()) return { accepted: false, why: "no machine in time" };
    track(job.place.key, job, model, login);
    let res;
    // `refuse` tells the coordinator to keep a follow-up off that server
    if (own && !own.refuse) {
      attemptThere.server = own.id;
      place(own.id, job.place.key);
    }
    try {
      res = await link.submit({ jobId, attempt, params, login, packSources, ...(own ? { server: own } : {}) });
    } catch (e) {
      attemptThere.end(false);
      throw new Error(redact(e?.message ?? e, login));
    } finally {
      if (own) placing.get(own.id)?.delete(job.place.key);
    }
    // (refused, or no room there: not a start that failed)
    if (!res.ok) attemptThere.server = null;
    else attemptThere.end(true);
    if (!res.ok) return { accepted: false, why: redact(`${res.code}: ${res.error}`, login) };
    void renew(job.place.key); // it may have changed while the machine was being made or woken
    return { accepted: true, sessionId: job.childSessionID, fresh: res.fresh === true };
  }

  const keptWork = createKeptWork({ git: async ([, dir, ...args]) => ({ stdout: await git(dir, args) }) });
  /** What an earlier round left uncommitted, as the box saved it (`workdir.kept`); undefined without one. Throws when git can't be asked. */
  async function savedWork(dir, taskId) {
    const saved = await keptWork.find(dir, taskId);
    if (!saved || !(await objectHere(dir, saved.sha)) || !(await objectHere(dir, saved.head))) return undefined;
    return { sha: saved.sha, head: saved.head };
  }

  let answering = true; // one log line per change

  return {
    /** Is any machine open to a task now (under the machine and daily limits)? Which task is `room`'s question. */
    async free() {
      const views = await seen();
      for (const view of views.filter((v) => v.state === TAKES_NEW)) {
        try {
          if (roomFor(view, await within(link.capacity(undefined, { id: view.id, address: view.address }), askMs)) > 0) return true;
        } catch (e) {
          log(`[workers] the server can't be asked for room: ${e?.message ?? e}`);
        }
      }
      if (views.length && settings()?.enabled !== true) return false;
      try {
        const open = underLimits(await within(link.capacity(), askMs), settings());
        if (!answering) log("[workers] the coordinator answers again");
        answering = true;
        return open;
      } catch (e) {
        if (answering) log(`[workers] the coordinator can't be asked for a free machine: ${e?.message ?? e}`);
        answering = false;
        return false;
      }
    },

    /**
     * Before a queued task is taken out of its line for a machine: is there one for it now? → "yes", "no" (not this task) or
     * "full" (none for any). `launch` still decides; what only it knows (the routed model, the base commit) is taken as fine here.
     */
    async room(job) {
      const s = settings();
      const slug = await projectOf(job.parentDirectory);
      const model = job.launch?.model ?? { providerID: "anthropic" };
      const views = await seen();
      const own = await onServer(job, slug, true, views);
      // a model no machine can reach would be taken out of its line, and refused, on every pass
      const reachable = async () => isClaude(model) || currentLogin(job, model).then(() => true, () => false);
      if (own?.on === "machine") return (await reachable()) ? "yes" : "no";
      // (a full or silent server holds up no line: the task runs on the box)
      if (own && s?.enabled !== true) return "no";
      const asTask = { ...job, launch: { model }, continues: null };
      const listed = placeRun(asTask, { settings: s, projectId: slug, snapshotReady: true, machines: 0, spentUsd: 0, baseExists: true });
      if (listed.on !== "machine") return "no";
      if (!(await reachable())) return "no";
      // a launch waits for this answer
      const asked = Promise.all([link.prepare({ projectId: slug, repoDir: job.parentDirectory }), link.capacity(slug)]);
      const [{ ready }, capacity] = await within(asked, factsMs);
      // "full" holds the whole line: not when only this project's machine is too large for what is left of the day
      if (!underLimits(capacity, s)) {
        // (an own server may turn only other providers' tasks down: such a task must not stop the line before a Claude task it takes)
        if (!isClaude(model) && views.length) return "no";
        return underLimits(await within(link.capacity(), factsMs), s) ? "no" : "full";
      }
      return ready ? "yes" : "no";
    },

    async launch(job, { model, agent, prompt, permission, baseCommit }) {
      const { fresh: _, ...answer } = await inTime(job.place.key, async (late, longer, there) => {
        const directory = job.parentDirectory;
        const slug = await projectOf(directory);
        const options = { model, agent, permission, baseSha: baseCommit, text: prompt };
        const asTask = { ...job, launch: { ...job.launch, model } };
        const own = await onServer(asTask, slug, await commitHere(directory, baseCommit), await seen(), { claim: true });
        if (own?.on === "machine") return sentTo(job, own, toServer(job, own.server, submit(job, slug, options, late, longer, there, own.server)));
        if (own && settings()?.enabled !== true) return { accepted: false, why: own.why };
        const listed = recipeOf(settings(), slug);
        const [ready, capacity, baseExists] = await Promise.all([
          listed ? link.prepare({ projectId: slug, repoDir: directory }) : { ready: false },
          link.capacity(slug),
          commitHere(directory, baseCommit),
        ]);
        const placed = placeRun(asTask, { settings: settings(), projectId: slug, snapshotReady: ready.ready, ...capacity, baseExists });
        if (placed.on !== "machine") return { accepted: false, why: own && own.why !== placed.why ? `${own.why}; ${placed.why}` : placed.why };
        return submit(job, slug, options, late, longer, there);
      });
      return answer;
    },

    async nextRound(job, { text }) {
      return inTime(job.place.key, async (late, longer, there) => {
        if (job.onBox) return { accepted: false, why: "the lead kept it on the box" };
        const directory = job.parentDirectory;
        const slug = await projectOf(directory);
        const branch = branchOf(job);
        // the round starts from what was delivered, so a new machine has it; a commit whose upload failed is not here
        const tip = await git(directory, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]).then((o) => o.trim(), async () => (job.endHead && (await commitHere(directory, job.endHead)) ? job.endHead : job.baseSha));
        // (a read-only task has no files of its own. A failed look is not "nothing saved": the round would start without them)
        let kept;
        try {
          if (job.isolation !== "none") kept = await savedWork(directory, runOf(job.place.key).jobId);
        } catch (e) {
          return { accepted: false, why: `its saved files can't be read: ${e?.stderr?.trim() || e?.message || e}` };
        }
        const options = { model: job.launch.model, agent: job.agent, permission: job.permission, baseSha: tip, text, kept };
        const views = await seen();
        // the follow-up is judged by whoever holds the task's workspace
        const holder = views.length ? await link.holder(runOf(job.place.key).jobId) : null;
        if (holder && holder !== "freestyle") {
          const view = views.find((v) => v.id === holder);
          if (!view) return { accepted: false, why: "its server was removed" };
          const why = takesFollowUp(view) ? null : view.reason === "not_isolated" ? UNSAFE_SERVER : `its server takes no task now (${view.reason ?? view.state})`;
          return submit(job, slug, options, late, longer, there, { ...thereOf(view), ...(why ? { refuse: why } : {}) });
        }
        // nobody holds it any more: placed as a new task would be
        const own = holder ? null : await onServer(job, slug, await commitHere(directory, tip), views, { claim: true });
        if (own?.on === "machine") return sentTo(job, own, toServer(job, own.server, submit(job, slug, options, late, longer, there, own.server)));
        if (!recipeOf(settings(), slug)) return { accepted: false, why: own?.why ?? "the project is not listed" };
        return submit(job, slug, options, late, longer, there);
      });
    },

    /** Does a machine or server still have a workspace of the task? Throws when that can't be asked. */
    holds: async (jobId) => (await within(link.holder(jobId), askMs)) !== null,

    /** Is a launch on its way to that server? */
    placing: (serverId) => Boolean(placing.get(serverId)?.size),

    stop: async (job) => void (await link.stop(job.place.key)),
    /** Throws unless the run has the new limits, its machine's own time cap included. */
    async limits(job, limits) {
      const res = await within(link.limits(job.place.key, limits), LIMITS_MS);
      if (!res.ok) throw new Error(res.error);
    },
    pause: async (job) => void (await link.pause(job.place.key)),
    remove: async (job) => void (await link.remove(job.place.key)),

    handlers,
  };
}
