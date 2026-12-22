// The three pings (work modes S3; round 9 §3, docs/superpowers/specs/2026-12-18-work-modes-round-9.md). Nothing else pings.
//
//   decision   "<Project> needs you" · the question. The first decision of a project pings at once; the ones that follow inside DECISION_WINDOW_MS of a ping are held and sent as ONE ping:
//              "<Project> · 2 decisions need you" (a lone follow-up is "<Project> needs you"). So a project pings at most once per window, and a blocked job never waits for its first ping.
//   artifact   "Ready: <title>" · "<Project> · text to paste". Several of one request inside ARTIFACT_WINDOW_MS are ONE ping: "Ready: 6 files for <request>".
//   failure    "<Project>: a check failed" · "<task> didn't finish. Nobody has picked it up." (the caller waits FAILURE_WAIT_MS first, and asks the store). Several of one project
//              in one scan are ONE ping: "<Project> · 3 checks failed".
//
// An artifact is held until its window closes, so that "several" can be counted and so that one opened or dismissed meanwhile never pings at all; a decision that follows another waits
// for the window to close for the same reason (answered or settled meanwhile = never sent).
// While `viewing(project)` says the person is looking at that project, nothing for it is sent: it stays HELD and is looked at again every RECHECK_MS, and goes out the moment they
// are not looking (unless it was answered, opened or picked up meanwhile). A ping already sent or dropped for an id is never sent again.
// Pure: the clock, the timers, the sending and the presence are injected. What is held when the box restarts is lost (the Home card and the Ready row stay).

export const DECISION_WINDOW_MS = 2 * 60_000;
export const ARTIFACT_WINDOW_MS = 5 * 60_000;
export const FAILURE_WAIT_MS = 10 * 60_000;
/** A ping held back because the person is looking at its project is looked at again this often. */
export const RECHECK_MS = 30_000;
const HANDLED_KEEP_MS = 6 * 3_600_000;
const BODY_LINES = 3;

const KIND_DETAIL = Object.freeze({ text: "text to paste", link: "link to open", file: "file to download", report: "report to read" });
const KIND_PLURAL = Object.freeze({ text: "texts", link: "links", file: "files", report: "reports" });

/** "Envie needs you" / "Envie · 2 decisions need you". */
export const decisionTitle = (name, n) => (n === 1 ? `${name} needs you` : `${name} · ${n} decisions need you`);
/** "Ready: TestFlight notes" / "Ready: 6 files for Instagram templates" (no "for" when the request's words aren't known). */
export function artifactTitle(items, requestTitle) {
  if (items.length === 1) return `Ready: ${items[0].title}`;
  const kinds = new Set(items.map((i) => i.kind));
  const noun = kinds.size === 1 ? (KIND_PLURAL[[...kinds][0]] ?? "items") : "items";
  return `Ready: ${items.length} ${noun}${requestTitle ? ` for ${requestTitle}` : ""}`;
}
/** "Envie · text to paste" / "Envie". */
export const artifactBody = (name, items) => (items.length === 1 && KIND_DETAIL[items[0].kind] ? `${name} · ${KIND_DETAIL[items[0].kind]}` : name);
/** "Ronda: a check failed" · "<task> didn't finish. Nobody has picked it up." */
export const failureWords = (name, title) => ({ title: `${name}: a check failed`, body: `${title} didn't finish. Nobody has picked it up.` });
/** Several failures of one project: "Envie · 3 checks failed" · the first titles, then "Nobody has picked them up." */
export const failuresWords = (name, titles) => ({ title: `${name} · ${titles.length} checks failed`, body: `${titles.slice(0, BODY_LINES).join("\n")}\nNobody has picked them up.` });

/**
 * What a newly recorded artifact asks of the pings, or null when it asks nothing: only one made for the person (their request, or a delivery to them) and not already seen
 * counts; a file an agent made for its own use (a log, a review screenshot) never pings. Its request is what "at most one per request" counts by; an artifact of none falls back to
 * its task, then its conversation, then itself.
 * The writer can say how it pings (`ping`): `false` = never (a routine whose notify setting is `never`), or `{ title, requestKey }` = the words and the grouping it wants. A routine's report
 * says its routine's name ("Ready: Daily pulse") and groups by the routine, so two runs inside the window are one ping.
 * @param {{ row: { id: string, project: string, title: string, kind: string, source?: string, itemId?: string }, requestId?: string|null, sessionId?: string|null, forUser: boolean, seen: boolean,
 *   ping?: false | { title?: string, requestKey?: string } }} recorded
 */
export function artifactPingOf({ row, requestId = null, sessionId = null, forUser, seen, ping }) {
  if (!forUser || seen || ping === false) return null;
  return { id: row.id, project: row.project, requestKey: ping?.requestKey ?? requestId ?? row.itemId ?? sessionId ?? row.id, title: ping?.title ?? row.title, kind: row.kind };
}

/**
 * @param {{ send: (payload: object) => void|Promise<void>, viewing?: (project: string|null) => boolean,
 *   requestTitle?: (requestKey: string) => string|null, now?: () => number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout,
 *   log?: (line: string) => void, warn?: (...a: any[]) => void }} deps
 */
export function createPings({ send, viewing = () => false, requestTitle = () => null, now = Date.now, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t), log = () => {}, warn = console.warn }) {
  const handled = new Map(); // id → when it was sent, dropped or withdrawn: never pinged again
  const decisions = new Map(); // project ("" = none) → { name, items: Map(id → item), timer, windowEnd }: windowEnd is when the last ping went + DECISION_WINDOW_MS
  const artifacts = new Map(); // request key → { project, name, items: Map(id → item), timer }
  const failureBatches = new Map(); // project ("" = none) → { name, items: Map(runId → item), timer }

  const prune = () => {
    const t = now();
    for (const [id, at] of handled) if (t - at > HANDLED_KEEP_MS) handled.delete(id);
    for (const [key, d] of decisions) if (d.items.size === 0 && !d.timer && d.windowEnd <= t) decisions.delete(key);
  };
  const emit = async (payload) => {
    try { await send(payload); } catch (e) { warn(`[pings] couldn't send the ${payload.kind} ping:`, e?.message ?? e); }
  };
  const seeing = (project) => { try { return project != null && viewing(project) === true; } catch { return false; } };
  const schedule = (fn, ms) => { const t = setTimer(fn, ms); t?.unref?.(); return t; };
  const arm = (state, fn, ms) => { if (state.timer) clearTimer(state.timer); state.timer = schedule(() => { state.timer = null; void fn(); }, ms); };
  const done = (items) => { for (const i of items) handled.set(i.id ?? i.runId, now()); };

  async function flushDecisions(key) {
    const state = decisions.get(key);
    if (!state) return;
    const items = [...state.items.values()];
    if (!items.length) return;
    const proj = key || null;
    if (seeing(proj)) { log(`[pings] decision project=${key || "-"} n=${items.length} held=viewing`); arm(state, () => flushDecisions(key), RECHECK_MS); return; }
    state.items.clear();
    done(items);
    state.windowEnd = now() + DECISION_WINDOW_MS; // (set before the send, so a decision arriving while it goes out is a follow-up)
    const one = items.length === 1 ? items[0] : null;
    log(`[pings] decision project=${key || "-"} n=${items.length}`);
    await emit({
      kind: "decision", title: decisionTitle(state.name, items.length), body: items.slice(0, BODY_LINES).map((i) => i.text).join("\n"),
      sessionId: items[0].sessionId ?? null, tag: `decision-${key || "box"}`, project: proj, projectName: state.name,
      target: { kind: "decision", key: items[0].cardKey ?? null },
      ...(one?.extras ?? {}), // a lone ask keeps what it can be answered with from the notification (requestId, actions, answers)
    });
  }

  async function flushArtifacts(requestKey) {
    const batch = artifacts.get(requestKey);
    if (!batch) return;
    const items = [];
    for (const i of batch.items.values()) {
      let ready = true;
      try { ready = i.isReady() !== false; } catch { /* can't tell: announce it */ }
      if (ready) items.push(i);
      else { handled.set(i.id, now()); batch.items.delete(i.id); } // opened or dismissed meanwhile: nothing to announce
    }
    if (!items.length) { artifacts.delete(requestKey); return; }
    if (seeing(batch.project)) { log(`[pings] artifact request=${requestKey} n=${items.length} held=viewing`); arm(batch, () => flushArtifacts(requestKey), RECHECK_MS); return; }
    artifacts.delete(requestKey);
    done(items);
    log(`[pings] artifact request=${requestKey} n=${items.length}`);
    await emit({
      kind: "artifact", title: artifactTitle(items, items.length > 1 ? requestTitle(requestKey) : null), body: artifactBody(batch.name, items),
      sessionId: null, tag: `artifact-${requestKey}`, project: batch.project, projectName: batch.name,
      target: { kind: "artifact", id: items[0].id },
    });
  }

  async function flushFailures(key) {
    const batch = failureBatches.get(key);
    if (!batch) return false;
    const items = [];
    for (const i of batch.items.values()) {
      let open = true;
      try { open = i.isOpen() !== false; } catch { /* can't tell: announce it */ }
      if (open) items.push(i);
      else { handled.set(i.runId, now()); batch.items.delete(i.runId); } // retried, asked about or picked up while it was held: nobody needs telling
    }
    if (!items.length) { failureBatches.delete(key); return false; }
    if (seeing(key || null)) { log(`[pings] failure project=${key || "-"} n=${items.length} held=viewing`); arm(batch, () => flushFailures(key), RECHECK_MS); return false; }
    failureBatches.delete(key);
    done(items);
    log(`[pings] failure project=${key || "-"} n=${items.length}`);
    const first = items[0];
    await emit({
      kind: "failure", ...(items.length === 1 ? failureWords(batch.name, first.title) : failuresWords(batch.name, items.map((i) => i.title))), sessionId: null,
      tag: items.length === 1 ? `failure-${first.runId}` : `failure-${key || "box"}-${first.runId}`, project: key || null, projectName: batch.name,
      target: { kind: "failure", itemId: first.itemId, number: first.number, runId: first.runId },
    });
    return true;
  }

  return {
    /**
     * A decision now waits for the person. `id` is the ask's own id (idempotent: asked twice is one); `cardKey` is the Home card it opens; `sessionId` the chat it was asked in
     * (where a click on the banner lands in the old shell and on the phone); `extras` rides along only when it ends up the only decision of its ping.
     * The first decision of a project goes out at once; one that comes within DECISION_WINDOW_MS of a ping waits for the window to close, with the others.
     */
    decision({ id, project, projectName, text, sessionId = null, cardKey = null, extras = null }) {
      prune();
      if (typeof id !== "string" || !id || handled.has(id)) return false;
      const key = project || "";
      let state = decisions.get(key);
      if (state?.items.has(id)) return false;
      if (!state) { state = { name: projectName || "Manta", items: new Map(), timer: null, windowEnd: 0 }; decisions.set(key, state); }
      state.items.set(id, { id, text: String(text ?? "").trim() || "A decision is waiting for you.", sessionId, cardKey, extras });
      if (!state.timer) {
        const wait = state.windowEnd - now();
        if (wait > 0) arm(state, () => flushDecisions(key), wait);
        else void flushDecisions(key);
      }
      return true;
    },
    /** A held ask now reads differently (Manta settled part of its card): the ping still to come says and opens what is left. Nothing already sent is sent again. */
    update({ id, text, cardKey }) {
      for (const state of decisions.values()) {
        const held = state.items.get(id);
        if (held) state.items.set(id, { ...held, text: String(text ?? "").trim() || held.text, cardKey });
      }
    },
    /** The ask was answered, dismissed, settled or went away: it never pings (and a project with nothing held drops its timer). */
    withdraw(id) {
      for (const state of decisions.values()) {
        if (!state.items.has(id)) continue;
        state.items.delete(id);
        if (state.items.size === 0 && state.timer) { clearTimer(state.timer); state.timer = null; }
      }
      handled.set(id, now());
    },
    /** An artifact for the person was recorded (the caller sends only those that are for them and unseen). `isReady()` says whether it still waits unopened when the ping falls due. */
    artifact({ id, project, projectName, requestKey, title, kind, isReady = () => true }) {
      prune();
      if (typeof id !== "string" || !id || handled.has(id) || !requestKey) return false;
      let batch = artifacts.get(requestKey);
      if (batch?.items.has(id)) return false;
      if (!batch) {
        batch = { project: project || null, name: projectName || project || "Manta", items: new Map(), timer: null };
        artifacts.set(requestKey, batch);
        arm(batch, () => flushArtifacts(requestKey), ARTIFACT_WINDOW_MS);
      }
      batch.items.set(id, { id, title: String(title ?? "").trim() || "A new file", kind, isReady });
      return true;
    },
    /**
     * Failures nobody picked up for FAILURE_WAIT_MS (the caller checked), of ONE project, from one scan: one ping, once per run. `runs[].isOpen()` says whether each is still
     * unpicked when it goes out (it may be held while the person looks at the project). Returns whether a ping went out now.
     */
    async failures({ project, projectName, runs }) {
      prune();
      const key = project ?? "";
      let batch = failureBatches.get(key);
      for (const r of runs) {
        if (typeof r?.runId !== "string" || !r.runId || handled.has(r.runId) || batch?.items.has(r.runId)) continue;
        if (!batch) { batch = { name: projectName || project || "Manta", items: new Map(), timer: null }; failureBatches.set(key, batch); }
        batch.items.set(r.runId, { runId: r.runId, title: String(r.title ?? "").trim() || "A task", itemId: r.itemId ?? null, number: r.number ?? null, isOpen: r.isOpen ?? (() => true) });
      }
      if (!batch || batch.timer) return false; // (a held batch is looked at by its own timer)
      return flushFailures(key);
    },
    /** What is held (test hook). */
    held() {
      const n = (m) => [...m.values()].reduce((c, b) => c + b.items.size, 0);
      return { decisions: n(decisions), artifacts: n(artifacts), failures: n(failureBatches) };
    },
    stop() {
      for (const m of [decisions, artifacts, failureBatches]) { for (const b of m.values()) if (b.timer) clearTimer(b.timer); m.clear(); }
      handled.clear();
    },
  };
}
