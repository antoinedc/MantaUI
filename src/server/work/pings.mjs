// The three pings (work modes S3; round 9 §3, docs/superpowers/specs/2026-12-18-work-modes-round-9.md). Nothing else pings.
//
//   decision   "<Project> needs you" · the question. Several of one project inside DECISION_WINDOW_MS are ONE ping: "<Project> · 2 decisions need you".
//   artifact   "Ready: <title>" · "<Project> · text to paste". Several of one request inside ARTIFACT_WINDOW_MS are ONE ping: "Ready: 6 files for <request>".
//   failure    "<Project>: a check failed" · "<task> didn't finish. Nobody has picked it up." (the caller waits FAILURE_WAIT_MS first, and asks the store).
//
// A decision or an artifact is held until its window closes, so that "several" can be counted and so that one answered, opened or settled meanwhile never pings at all.
// Nothing is sent while `viewing(project)` says the person is looking at that project, whenever the ping falls due. A ping already sent or dropped for an id is never sent again.
// Pure: the clock, the timers, the sending and the presence are injected. A decision or artifact held when the box restarts is lost (the Home card and the Ready row stay).

export const DECISION_WINDOW_MS = 2 * 60_000;
export const ARTIFACT_WINDOW_MS = 5 * 60_000;
export const FAILURE_WAIT_MS = 10 * 60_000;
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

/**
 * What a newly recorded artifact asks of the pings, or null when it asks nothing: only one made for the person (their request, or a delivery to them) and not already seen
 * counts; a file an agent made for its own use (a log, a review screenshot) never pings, and neither does a routine's report (a person's request it is not; the routine's own notify
 * setting says whether it pings). Its request is what "at most one per request" counts by; an artifact of none falls back to
 * its task, then its conversation, then itself.
 * @param {{ row: { id: string, project: string, title: string, kind: string, source?: string, itemId?: string }, requestId?: string|null, sessionId?: string|null, forUser: boolean, seen: boolean }} recorded
 */
export function artifactPingOf({ row, requestId = null, sessionId = null, forUser, seen }) {
  if (!forUser || seen || row.source === "routine") return null;
  return { id: row.id, project: row.project, requestKey: requestId ?? row.itemId ?? sessionId ?? row.id, title: row.title, kind: row.kind };
}

/**
 * @param {{ send: (payload: object) => void|Promise<void>, viewing?: (project: string|null) => boolean,
 *   requestTitle?: (requestKey: string) => string|null, now?: () => number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout,
 *   log?: (line: string) => void, warn?: (...a: any[]) => void }} deps
 */
export function createPings({ send, viewing = () => false, requestTitle = () => null, now = Date.now, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t), log = () => {}, warn = console.warn }) {
  const handled = new Map(); // id → when it was sent, dropped or withdrawn: never pinged again
  const decisions = new Map(); // project ("" = none) → { name, items: Map(id → item), timer }
  const artifacts = new Map(); // request key → { project, name, items: Map(id → item), timer }

  const prune = () => { const t = now(); for (const [id, at] of handled) if (t - at > HANDLED_KEEP_MS) handled.delete(id); };
  const keep = (list, id) => { handled.set(id, now()); list.items.delete(id); };
  const emit = async (payload) => {
    try { await send(payload); } catch (e) { warn(`[pings] couldn't send the ${payload.kind} ping:`, e?.message ?? e); }
  };
  const seeing = (project) => { try { return project != null && viewing(project) === true; } catch { return false; } };
  const schedule = (fn, ms) => { const t = setTimer(fn, ms); t?.unref?.(); return t; };

  async function flushDecisions(project) {
    const batch = decisions.get(project);
    if (!batch) return;
    decisions.delete(project);
    const items = [...batch.items.values()];
    for (const i of items) handled.set(i.id, now());
    if (!items.length) return;
    const proj = project || null;
    if (seeing(proj)) { log(`[pings] decision project=${project || "-"} n=${items.length} suppressed=viewing`); return; }
    const one = items.length === 1 ? items[0] : null;
    log(`[pings] decision project=${project || "-"} n=${items.length}`);
    await emit({
      kind: "decision", title: decisionTitle(batch.name, items.length), body: items.slice(0, BODY_LINES).map((i) => i.text).join("\n"),
      sessionId: one?.sessionId ?? null, tag: `decision-${project || "box"}`, project: proj, projectName: batch.name,
      target: { kind: "decision", key: items[0].cardKey ?? null },
      ...(one?.extras ?? {}), // a lone ask keeps what it can be answered with from the notification (requestId, actions, answers)
    });
  }

  async function flushArtifacts(requestKey) {
    const batch = artifacts.get(requestKey);
    if (!batch) return;
    artifacts.delete(requestKey);
    const items = [...batch.items.values()].filter((i) => { try { return i.isReady() !== false; } catch { return true; } }); // opened or dismissed meanwhile: nothing to announce
    for (const i of batch.items.values()) handled.set(i.id, now());
    if (!items.length) return;
    if (seeing(batch.project)) { log(`[pings] artifact request=${requestKey} n=${items.length} suppressed=viewing`); return; }
    log(`[pings] artifact request=${requestKey} n=${items.length}`);
    await emit({
      kind: "artifact", title: artifactTitle(items, items.length > 1 ? requestTitle(requestKey) : null), body: artifactBody(batch.name, items),
      sessionId: null, tag: `artifact-${requestKey}`, project: batch.project, projectName: batch.name,
      target: { kind: "artifact", id: items[0].id },
    });
  }

  return {
    /**
     * A decision now waits for the person. `id` is the ask's own id (idempotent: asked twice is one); `cardKey` is the Home card it opens;
     * `extras` rides along only when it ends up the only decision of its ping.
     */
    decision({ id, project, projectName, text, sessionId = null, cardKey = null, extras = null }) {
      prune();
      if (typeof id !== "string" || !id || handled.has(id)) return false;
      const key = project || "";
      let batch = decisions.get(key);
      if (batch?.items.has(id)) return false;
      if (!batch) {
        batch = { name: projectName || "Manta", items: new Map(), timer: null };
        decisions.set(key, batch);
        batch.timer = schedule(() => void flushDecisions(key), DECISION_WINDOW_MS);
      }
      batch.items.set(id, { id, text: String(text ?? "").trim() || "A decision is waiting for you.", sessionId, cardKey, extras });
      return true;
    },
    /** The ask was answered, dismissed, settled or went away: it never pings (and an empty batch drops its timer). */
    withdraw(id) {
      for (const [key, batch] of decisions) {
        if (!batch.items.has(id)) continue;
        keep(batch, id);
        if (batch.items.size === 0) { clearTimer(batch.timer); decisions.delete(key); }
      }
      if (!handled.has(id)) handled.set(id, now());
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
        batch.timer = schedule(() => void flushArtifacts(requestKey), ARTIFACT_WINDOW_MS);
      }
      batch.items.set(id, { id, title: String(title ?? "").trim() || "A new file", kind, isReady });
      return true;
    },
    /** A failure nobody picked up for FAILURE_WAIT_MS (the caller checked): sent now, once per run. */
    async failure({ runId, project, projectName, title, itemId = null, number = null }) {
      prune();
      if (typeof runId !== "string" || !runId || handled.has(runId)) return false;
      handled.set(runId, now());
      if (seeing(project ?? null)) { log(`[pings] failure run=${runId} suppressed=viewing`); return false; }
      log(`[pings] failure run=${runId} project=${project ?? "-"}`);
      const words = failureWords(projectName || project || "Manta", String(title ?? "").trim() || "A task");
      await emit({ kind: "failure", ...words, sessionId: null, tag: `failure-${runId}`, project: project ?? null, projectName: projectName || project || null, target: { kind: "failure", itemId, number, runId } });
      return true;
    },
    /** What is held (test hook). */
    held() { return { decisions: [...decisions.values()].reduce((n, b) => n + b.items.size, 0), artifacts: [...artifacts.values()].reduce((n, b) => n + b.items.size, 0) }; },
    stop() { for (const b of decisions.values()) clearTimer(b.timer); for (const b of artifacts.values()) clearTimer(b.timer); decisions.clear(); artifacts.clear(); handled.clear(); },
  };
}
