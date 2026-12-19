// goPinAsk.mjs — work on a model the user picked by hand that stopped on OpenCode Go's weekly or monthly limit asks the user what to do.
// Spec docs/superpowers/specs/2026-12-18-pinned-go-model-at-limit-ask.md (item #99; the user's answer: "Ask the user before switching each time").
//
// What this is: ONE question per stopped piece of work and limit episode, written by the box (never a model), stored in the question store
// (`taskQuestions.captureBox`: Needs you and the chat cards show it, the settle check never touches it), and carried out by the box when the
// user answers: "Run it on <model>" continues THAT work on that model (the agent's own model setting is never written), "Wait for the reset"
// changes nothing. Nothing here ever switches a model without an answer.
//
// Pure decisions (`shouldAsk`, `buildQuestion`, `decideAnswer`) plus `createGoPinAsk`, dependency-injected so every seam is a fake in tests.

export const GO_PROVIDER = "opencode-go";
/** A limit that lifts within this is a pause, not the "fails for days" problem: no question (the 5-hour window can never qualify). */
export const MIN_WAIT_MS = 5 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
const EPISODE_MS = 3_600_000; // a reset time read from the meter and from a refusal differ by seconds: one episode
const SUGGESTIONS_MAX = 2;

export const WAIT_LABEL = "Wait for the reset";
/** FR-009 / US-7: what the lead reads in the result of a task the user is being asked about. */
export const USER_ASKED_LINE = "The user is asked whether to run it on another model; don't relaunch it on another model yourself.";

/** The words a refusal uses for the work: a task, or a conversation. */
const wordsFor = (kind) =>
  kind === "chat"
    ? {
        gone: "That conversation no longer exists.",
        ranAgain: "This conversation is already running again; nothing was sent.",
        reset: "Go's limit has reset; this conversation can run on its own model again.",
        lapsed: "The conversation ran again on its own",
      }
    : {
        gone: "That task no longer exists; ask in a chat instead.",
        ranAgain: "This task is already running again; nothing was started.",
        reset: "Go's limit has reset; this task is running on its own model again.",
        lapsed: "The task ran again on its own",
      };
const RECOMMENDED = " (Recommended)";
const RECOMMENDED_RE = /\s*\(\s*recommended\s*\)\s*$/i;

/** "opencode-go/gpt-6-luna" → true. A model the user chose is always a `provider/model` string. */
export const isGoModel = (model) => typeof model === "string" && model.startsWith(`${GO_PROVIDER}/`);

/** The limit episode a reset time belongs to (null: the reset time is unknown). */
export const episodeOf = (resetsAt) => (Number.isFinite(resetsAt) ? Math.round(resetsAt / EPISODE_MS) * EPISODE_MS : null);

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/**
 * FR-001: does this stop earn a question? `limit` is the shared limit fact (`providerLimits`): `{ limited, resetsAt, window }`.
 * @returns {{ ask: true, window: "weekly"|"monthly"|null } | { ask: false, why: string }}
 */
export function shouldAsk({ model, handPicked, limit, now }) {
  if (!isGoModel(model)) return { ask: false, why: "not an OpenCode Go model" };
  if (handPicked !== true) return { ask: false, why: "Auto routing chose the model" };
  if (!limit?.limited) return { ask: false, why: "Go is not at a limit" };
  if (limit.window === "session") return { ask: false, why: "the 5-hour window" };
  if (Number.isFinite(limit.resetsAt) && limit.resetsAt - now <= MIN_WAIT_MS) return { ask: false, why: "the limit lifts within 5 hours" };
  const window = limit.window === "weekly" || limit.window === "monthly" ? limit.window : Number.isFinite(limit.resetsAt) && limit.resetsAt - now > 7 * DAY_MS ? "monthly" : null;
  return { ask: true, window };
}

/**
 * FR-004: the card. `suggestions`: `[{ key: "provider/model", name }]`, best first. The recommended option is the first suggestion when the reset is more
 * than 24 hours away (or unknown), else the wait.
 * @returns {{ questions: object[], choices: {label: string, model: string}[], waitLabel: string }}
 */
export function buildQuestion({ who, taskTitle, project, conversation = false, modelName, window, resetsAt, suggestions, formatTime, now }) {
  const reset = Number.isFinite(resetsAt) ? formatTime(resetsAt) : null;
  const limitWords = window ? `Go's ${window} limit` : "Go's usage limit";
  const until = reset ? `until ${reset}` : "until Go's limit resets";
  const model = `OpenCode Go · ${modelName}`;
  const text = conversation
    ? `This conversation's model, ${model}, is at ${limitWords} ${until}. Continue on another model now, or wait?`
    : `${who ? `${who}'s task` : "The task"} “${oneLine(taskTitle)}”${project ? ` (${project})` : ""} stopped: its model, ${model}, is at ${limitWords} ${until}. Run it on another model now, or wait?`;
  const waitLabel = reset ? `${WAIT_LABEL} (${reset})` : WAIT_LABEL;
  const recommendSwitch = !Number.isFinite(resetsAt) || resetsAt - now > DAY_MS;
  const choices = suggestions.map((s) => ({ label: `Run it on ${s.name}`, model: s.key }));
  const options = [...choices.map((c, i) => ({ label: `${c.label}${recommendSwitch && i === 0 ? RECOMMENDED : ""}`, description: c.model })), { label: `${waitLabel}${recommendSwitch ? "" : RECOMMENDED}`, description: "Nothing changes: the work runs on its own model after the reset." }];
  return { questions: [{ question: text, options, multiple: false }], choices, waitLabel };
}

/**
 * FR-006 / FR-007: what the user's answer means. Picked labels are matched against the card's own choices; anything else typed is a model name
 * (matched by the caller). The wait label, with or without its "(Recommended)" mark, is a wait.
 * @returns {{ kind: "wait" } | { kind: "switch", model: string } | { kind: "typed", text: string }}
 */
export function decideAnswer(action, answer) {
  const picked = oneLine((Array.isArray(answer?.[0]) ? answer[0] : []).join(", ")).replace(RECOMMENDED_RE, "");
  const choice = (action?.choices ?? []).find((c) => c.label === picked);
  if (choice) return { kind: "switch", model: choice.model };
  if (picked === action?.waitLabel || picked.startsWith(WAIT_LABEL)) return { kind: "wait" };
  return { kind: "typed", text: picked };
}

/**
 * @param {object} deps
 * @param {{ captureBox: Function }} deps.questions  the question store
 * @param {(model: string) => ({limited: boolean, resetsAt?: number, window?: string|null, roomAt?: number})} deps.limitOfModel  the shared limit fact
 * @param {(ctx: {agentSlug?: string|null, project?: string|null}) => Promise<string[]>} deps.suggest  Auto's choices for this work with every Go model left out, best first ("provider/model")
 * @param {(key: string) => string} deps.nameOf  the name a person reads for "provider/model"
 * @param {(text: string) => Promise<string>} deps.resolveModel  a typed model name → "provider/model" among the usable models; throws a sentence when none matches
 * @param {{ job: Function, row: Function, chat: Function }} deps.switchers  `(id, model) => Promise<{ok: boolean, error?: string}>`: continue the stopped work (a task, a limit-parked row, a conversation) on a model
 * @param {(work: {kind: string, id: string}) => Promise<"stopped"|"moved-on"|"gone">} deps.workState  is the work still stopped on its limit
 * @param {(ms: number) => string} deps.formatTime
 * @param {() => number} [deps.now]
 * @param {{ info?: Function, warn?: Function }} [deps.log]
 */
export function createGoPinAsk({ questions, limitOfModel, suggest, nameOf, resolveModel, switchers, workState, formatTime, now = () => Date.now(), log = console }) {
  const line = (work, episode, outcome, extra = "") => log.info?.(`[go-pin-ask] work=${work.kind}:${work.id} episode=${episode == null ? "unknown" : new Date(episode).toISOString()} ${outcome}${extra ? ` ${extra}` : ""}`);

  /**
   * The work stopped on Go's limit: ask, once. `w`: `{ work: {kind: "job"|"row"|"chat", id}, conversation?, model, handPicked, limit, who, agentSlug, agentName, taskTitle, project,
   * owner, rootJobId?, jobId?, parentSessionID }`. Never throws: a failure is a warning line and the work waits as it always did.
   * @returns {Promise<{ asked: boolean, exists?: boolean, why?: string, id?: string }>} `asked`: a question was written now; `exists`: one was already open for this work and episode
   */
  async function ask(w) {
    try {
      const decision = shouldAsk({ model: w.model, handPicked: w.handPicked, limit: w.limit, now: now() });
      if (!decision.ask) return { asked: false, why: decision.why };
      const keys = [...new Set((await suggest({ agentSlug: w.agentSlug ?? null, project: w.project ?? null })).filter((k) => typeof k === "string" && k.includes("/") && !isGoModel(k)))].slice(0, SUGGESTIONS_MAX);
      const episode = episodeOf(w.limit.resetsAt);
      if (keys.length === 0) {
        line(w.work, episode, "skipped", "no other model can run it");
        return { asked: false, why: "no other model can run the work" };
      }
      const card = buildQuestion({
        who: w.who,
        taskTitle: w.taskTitle,
        project: w.project,
        conversation: w.conversation === true,
        modelName: nameOf(w.model),
        window: decision.window,
        resetsAt: w.limit.resetsAt,
        suggestions: keys.map((key) => ({ key, name: nameOf(key) })),
        formatTime,
        now: now(),
      });
      const out = await questions.captureBox({
        questions: card.questions,
        action: { kind: "switch-model", provider: GO_PROVIDER, episode, resetsAt: Number.isFinite(w.limit.resetsAt) ? w.limit.resetsAt : null, model: w.model, work: { kind: w.work.kind, id: w.work.id }, suggestions: keys, choices: card.choices, waitLabel: card.waitLabel },
        owner: w.owner,
        rootJobId: w.rootJobId ?? "",
        jobId: w.jobId ?? "",
        parentSessionID: w.parentSessionID,
        agentSlug: w.agentSlug ?? null,
        agentName: w.agentName,
        project: w.project ?? null,
        taskName: w.taskTitle,
      });
      if (out.error) {
        log.warn?.(`[go-pin-ask] couldn't store the question for ${w.work.kind}:${w.work.id}: ${out.error}`);
        return { asked: false, why: out.error };
      }
      if (out.created) line(w.work, episode, "created", `model=${w.model}`);
      return { asked: out.created, exists: !out.created, id: out.id, ...(out.created ? {} : { why: "already asked in this episode" }) };
    } catch (e) {
      log.warn?.(`[go-pin-ask] asking about ${w.work?.kind}:${w.work?.id} failed (the work waits for the reset as before): ${e?.message ?? e}`);
      return { asked: false, why: "the question couldn't be written" };
    }
  }

  /** The question store's `carryOut`: do what the answer says. A refusal is one plain sentence (the card shows it); a raw error goes to the log. */
  async function carryOut(q, answer) {
    const action = q.action;
    const { work, episode } = action;
    const decided = decideAnswer(action, answer);
    if (decided.kind === "wait") {
      line(work, episode, "answered-wait");
      return { ok: true, delivery: "none" };
    }
    let model = decided.kind === "switch" ? decided.model : null;
    try {
      if (!model) {
        try {
          model = await resolveModel(decided.text);
        } catch (e) {
          line(work, episode, "refused", "typed model not matched");
          return { ok: false, error: String(e?.message ?? e) }; // the matcher's own sentence: `No model matched "<text>". Closest models: …`
        }
        if (isGoModel(model)) {
          line(work, episode, "refused", "typed model is on Go");
          return { ok: false, error: `${nameOf(model)} is on OpenCode Go too, and Go is at its limit. Pick a model from another provider.` };
        }
      }
      // the work must still be stopped on this limit: an answer after the reset, or after it ran again, launches nothing
      const state = await workState(work);
      const words = wordsFor(work.kind);
      if (state === "gone") {
        line(work, episode, "refused", "work gone");
        return { ok: false, error: words.gone };
      }
      const limit = limitOfModel(action.model);
      const reset = limit.limited === false && Number.isFinite(limit.roomAt) ? true : Number.isFinite(action.resetsAt) && action.resetsAt <= now();
      if (state === "moved-on" || reset) {
        line(work, episode, "refused", state === "moved-on" ? "work ran again" : "limit reset");
        return { ok: false, error: reset && state !== "moved-on" ? words.reset : words.ranAgain };
      }
      const out = await switchers[work.kind](work.id, model);
      if (!out?.ok) {
        line(work, episode, "refused", `launch refused (${oneLine(out?.error)})`);
        return { ok: false, error: typeof out?.error === "string" && out.error ? out.error : "The task couldn't be started on that model." };
      }
      line(work, episode, "answered-switch", `to=${model}`);
      return { ok: true, delivery: "continue" };
    } catch (e) {
      log.warn?.(`[go-pin-ask] carrying out the answer for ${work.kind}:${work.id} failed: ${e?.message ?? e}`);
      return { ok: false, error: "Couldn't start the task on that model; the box logged why. Try again, or ask in a chat." };
    }
  }

  /** The store's `stale`: why this open question is no longer worth asking (null: still is). Unknown proves nothing. */
  async function stale(q) {
    const { work, episode } = q.action;
    const state = await workState(work);
    let why = null;
    if (state === "moved-on" || state === "gone") why = wordsFor(work.kind).lapsed;
    else {
      const limit = limitOfModel(q.action.model);
      if (limit.limited === false && Number.isFinite(limit.roomAt)) why = "Go's limit has reset";
      else if (Number.isFinite(q.action.resetsAt) && q.action.resetsAt <= now()) why = "Go's limit has reset";
    }
    if (why) line(work, episode, "lapsed", why);
    return why;
  }

  return { ask, carryOut, stale };
}
