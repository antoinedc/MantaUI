// The box's own decision ping (notify by judgment §3.6): only for what no chat can judge, a turn frozen on a permission or an unstored question, and a question in a project with no
// open chat. Every other notification is a chat's choice (`notify`).
//
//   "<Project> needs you" · the question. The first decision of a project pings at once; the ones that follow inside DECISION_WINDOW_MS of a ping are held and sent as ONE ping:
//   "<Project> · 2 decisions need you" (a lone follow-up is "<Project> needs you"). So a project pings at most once per window, and a blocked job never waits for its first ping.
//
// A decision that follows another waits for the window to close (answered or settled meanwhile = never sent).
// While `viewing(project)` says the person is looking at that project, nothing for it is sent: it stays HELD and is looked at again every RECHECK_MS, and goes out the moment they
// are not looking (unless answered meanwhile). An id whose ping went out is never sent again; one that was withdrawn is refused only until it is open again (`reopen`); one whose
// send failed can be handed in again.
// Pure: the clock, the timers, the sending and the presence are injected. What is held when the box restarts is lost (the caller keeps what must survive it).

export const DECISION_WINDOW_MS = 2 * 60_000;
/** A ping held back because the person is looking at its project is looked at again this often. */
export const RECHECK_MS = 30_000;
const HANDLED_KEEP_MS = 6 * 3_600_000;
const BODY_LINES = 3;

/** "Envie needs you" / "Envie · 2 decisions need you". */
export const decisionTitle = (name, n) => (n === 1 ? `${name} needs you` : `${name} · ${n} decisions need you`);

/**
 * @param {{ send: (payload: object) => unknown, viewing?: (project: string|null) => boolean, onSent?: (items: object[]) => void, now?: () => number, setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout, log?: (line: string) => void, warn?: (...a: any[]) => void }} deps
 *   `send` answers `{unreached:true}` when nobody got it; `onSent` is told the decisions of a ping that went out.
 */
export function createPings({ send, viewing = () => false, onSent = () => {}, now = Date.now, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t), log = () => {}, warn = console.warn }) {
  const sent = new Map(); // id → when its ping went (or is going) out: never pinged again
  const withdrawn = new Map(); // id → when it was answered or went away: refused until it is open again
  const decisions = new Map(); // project ("" = none) → { name, items: Map(id → item), timer, windowEnd }: windowEnd is when the last ping went + DECISION_WINDOW_MS

  const prune = () => {
    const t = now();
    for (const map of [sent, withdrawn]) for (const [id, at] of map) if (t - at > HANDLED_KEEP_MS) map.delete(id);
    for (const [key, d] of decisions) if (d.items.size === 0 && !d.timer && d.windowEnd <= t) decisions.delete(key);
  };
  const emit = async (payload) => {
    try { return !(await send(payload))?.unreached; } catch (e) { warn(`[pings] couldn't send the ${payload.kind} ping:`, e?.message ?? e); return false; }
  };
  const seeing = (project) => { try { return project != null && viewing(project) === true; } catch { return false; } };
  const schedule = (fn, ms) => { const t = setTimer(fn, ms); t?.unref?.(); return t; };
  const arm = (state, fn, ms) => { if (state.timer) clearTimer(state.timer); state.timer = schedule(() => { state.timer = null; void fn(); }, ms); };
  const remove = (id) => {
    for (const state of decisions.values()) {
      if (!state.items.delete(id)) continue;
      if (state.items.size === 0 && state.timer) { clearTimer(state.timer); state.timer = null; }
    }
  };

  async function flushDecisions(key) {
    const state = decisions.get(key);
    if (!state) return;
    for (const i of state.items.values()) {
      let wanted = true;
      try { wanted = i.isWanted() !== false; } catch { /* can't tell: announce it */ }
      if (!wanted) state.items.delete(i.id); // a chat notified the user of it meanwhile
    }
    const items = [...state.items.values()];
    if (!items.length) return;
    const proj = key || null;
    if (seeing(proj)) { log(`[pings] decision project=${key || "-"} n=${items.length} held=viewing`); arm(state, () => flushDecisions(key), RECHECK_MS); return; }
    state.items.clear();
    for (const i of items) sent.set(i.id, now()); // (before the send: the same id handed in while it goes out is refused)
    state.windowEnd = now() + DECISION_WINDOW_MS; // (set before the send, so a decision arriving while it goes out is a follow-up)
    const one = items.length === 1 ? items[0] : null;
    const boxed = items.filter((i) => i.extras?.source === "no-chat").map((i) => i.id);
    log(`[pings] decision project=${key || "-"} n=${items.length}`);
    const out = await emit({
      kind: "decision", title: decisionTitle(state.name, items.length), body: items.slice(0, BODY_LINES).map((i) => i.text).join("\n"),
      sessionId: items[0].sessionId ?? null, tag: `decision-${key || "box"}`, project: proj, projectName: state.name,
      target: { kind: "decision", key: items[0].cardKey ?? null },
      ...(boxed.length ? { cards: boxed } : {}),
      ...(items[0].extras?.source ? { source: items[0].extras.source } : {}),
      ...(one?.extras ?? {}), // a lone ask keeps what it can be answered with from the notification (requestId, actions, answers, answerRef, confirm)
      ...(items.some((i) => i.extras?.timeSensitive) ? { timeSensitive: true } : {}),
    });
    if (!out) { for (const i of items) sent.delete(i.id); return; }
    try { onSent(items); } catch (e) { warn("[pings] couldn't record what was sent:", e?.message ?? e); }
  }

  return {
    /**
     * A decision now waits for the person. `id` is the ask's own id (idempotent: asked twice is one); `cardKey` is the Home card it opens; `sessionId` the chat it was asked in
     * (where a click on the banner lands in the old shell and on the phone); `extras` rides along only when it ends up the only decision of its ping; `isWanted()` is asked
     * when the ping falls due. The first decision of a project goes out at once; one that comes within DECISION_WINDOW_MS of a ping waits for the window to close, with the others.
     */
    decision({ id, project, projectName, text, sessionId = null, cardKey = null, extras = null, isWanted = () => true }) {
      prune();
      if (typeof id !== "string" || !id || sent.has(id) || withdrawn.has(id)) return false;
      const key = project || "";
      let state = decisions.get(key);
      if (state?.items.has(id)) return false;
      if (!state) { state = { name: projectName || "Manta", items: new Map(), timer: null, windowEnd: 0 }; decisions.set(key, state); }
      state.items.set(id, { id, text: String(text ?? "").trim() || "A decision is waiting for you.", sessionId, cardKey, extras, isWanted });
      if (!state.timer) {
        const wait = state.windowEnd - now();
        if (wait > 0) arm(state, () => flushDecisions(key), wait);
        else void flushDecisions(key);
      }
      return true;
    },
    /** The ask was answered, dismissed, settled or went away: it does not ping (and a project with nothing held drops its timer). */
    withdraw(id, sessionId = null) {
      // (another chat's answer: a task machine writes the ids in its events)
      if (sessionId && [...decisions.values()].some((s) => { const of = s.items.get(id)?.sessionId; return of && of !== sessionId; })) return;
      remove(id);
      withdrawn.set(id, now());
    },
    /** These are open (again): one that was withdrawn can be handed in again. One whose ping went out stays refused. */
    reopen(ids) { for (const id of ids) withdrawn.delete(id); },
    /** Someone else judges it now (a chat opened): no longer held, and nothing is recorded about it. */
    release: remove,
    /** What is held (test hook). */
    held() {
      return [...decisions.values()].reduce((c, b) => c + b.items.size, 0);
    },
    stop() {
      for (const b of decisions.values()) if (b.timer) clearTimer(b.timer);
      decisions.clear();
      sent.clear();
      withdrawn.clear();
    },
  };
}
