// When a line is checked (spec 2026-12-28-lines-sort-themselves §2.4) and the writing of what was found (§2.7). An event only names
// candidates; `tick`, run by the asks sweep, looks at those that are ready. No timer of its own.
import { isWaiting } from "../text.mjs";
import { askOfSession, checkKey as key } from "../work.mjs";
import { buildPacket, hashOf, lineFamily } from "./packet.mjs";
import { NO_CARD, byRules, method as versionA } from "./method.mjs";

const QUIET_MS = 60_000; // since the line's last event
const APART_MS = 10 * 60_000; // between two calls for one line
const PASS_MS = 2 * 60 * 60_000; // the pass for missed events
const LIMIT_MS = 60_000; // for one check, the retry included
export const CALLS_A_DAY = 150;
const TRIES = 3; // per hash
const URGENT = new Set(["merge", "answer", "date"]);
const DAY_KEY = "ask:checkDay";

export function createChecker({
  on, handle, store, work, factsOf, generate, modelFor, rules, lineProjects, thread, readMessage, replyOf, isRunning, listInbox, publish,
  tieLoose, held = () => new Map(), method = versionA, limitMs = LIMIT_MS, now = Date.now, warn = console.warn,
}) {
  const due = new Map(); // line → {at: its last event, urgent}
  const overSeen = new Set(); // waits already named as over
  let passed = null;
  let chain = Promise.resolve();

  const saved = (k) => store.saved(k)?.value;
  const keep = (k, v) => store.save(k, "", v);
  const openLines = async () => (await lineProjects()).flatMap((p) => store.openAsks(p, -1));
  const live = (sid) => thread(sid).liveSessionId;
  const leaderOf = (a) => live(a.work_session ?? work.mainOf(a.home_session));

  /** Returns at once. `reason` lifts the 10-minute wait for a merge, an answer or a date. */
  function note(askIds, reason = "event") {
    if (!on) return;
    for (const id of askIds) {
      const a = id && store.survivor(id);
      if (a) due.set(a.id, { at: now(), urgent: URGENT.has(reason) || !!due.get(a.id)?.urgent });
    }
  }

  /** A turn ended: its own line, or every open line that main conversation leads. */
  async function noteSession(sessionID, reason = "turn") {
    if (!on) return;
    const own = askOfSession(store, thread, sessionID);
    if (own) return note([own.id], reason);
    note((await openLines()).filter((a) => !a.work_session && live(work.mainOf(a.home_session)) === sessionID).map((a) => a.id), reason);
  }

  /** The leading conversation is idle with nothing queued, and no message of the project is still being read. */
  async function free(a) {
    if (held().has(a.id)) return false; // a question on one of its work items waits for the user: looked at once it is settled
    if (store.pendingReadings(now() - PASS_MS).some((r) => r.project_slug === a.project_slug)) return false;
    const sid = leaderOf(a);
    if (work.outbox.list().some((e) => e.lines?.includes(a.id) || (e.kind === "prompt" && e.ask === a.id))) return false;
    return !(await isRunning(sid)) && !(await listInbox(sid)).length;
  }

  const usedToday = () => {
    const day = new Date(now()).toISOString().slice(0, 10);
    return saved(DAY_KEY)?.day === day ? saved(DAY_KEY) : { day, n: 0 };
  };
  /** One call of the day's allowance; false when it is used up, said once. */
  function spend() {
    const used = usedToday();
    if (used.n >= CALLS_A_DAY) {
      if (!used.said) warn(`[asks] ${CALLS_A_DAY} line checks today: the rest wait until tomorrow`);
      keep(DAY_KEY, { ...used, said: true });
      return false;
    }
    keep(DAY_KEY, { ...used, n: used.n + 1 });
    return true;
  }

  async function packetOf(a, facts) {
    const words = [];
    for (const m of facts.messages) words.push(await readMessage(m.sessionId, m.id));
    const others = (await openLines()).filter((x) => x.project_slug === a.project_slug && x.id !== a.id).map((x) => ({ ask: x.id, title: x.title }));
    return buildPacket({
      facts, words, others,
      reply: await replyOf(leaderOf(a), a.work_session ? null : facts.messages.at(-1)?.id),
      rules: await rules(a.project_slug),
      today: new Date(now()).toISOString().slice(0, 10),
    });
  }

  /** The model's answer to the packet, checked, with one retry. Throws with the reasons; null when the day's calls are used up. */
  async function ask(a, packet) {
    const signal = AbortSignal.timeout(limitMs);
    const late = new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error(`no answer within ${limitMs / 1000} s`))));
    late.catch(() => {});
    const model = await Promise.race([modelFor(leaderOf(a), method.model), late]);
    let problems = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!spend()) return null;
      const out = await Promise.race([generate({ instruction: method.build(packet, problems), model, signal }), late]);
      const text = typeof out === "string" ? out : out.text;
      problems = method.check(text, packet);
      if (!problems.length) return text;
    }
    throw new Error(problems.join("; "));
  }

  /** What `store.update` of these columns does to the facts, so the checker's own write doesn't wake it. */
  const after = (facts, patch) => hashOf({
    ...facts,
    needs: patch.needs_text,
    wait: patch.wait_text ? { text: patch.wait_text, until: patch.wait_until, ref: patch.wait_ref, over: false } : null,
  });
  const cleared = { needs_text: null, wait_text: null, wait_until: null, wait_at: null, wait_ref: null };

  /** Everything a check read that can change without a transaction of ours, as it stands in the store. */
  const stamp = (id) => JSON.stringify([
    store.ask(id), lineFamily(store, id).map((x) => [store.messagesOf(x), store.linksOfAsk(x)]),
    store.pendingReadings(0).length,
  ]);

  async function apply(a, verdict, { facts, hash }) {
    const before = stamp(a.id);
    // Read again after the call: a message that arrived meanwhile, or a changed fact, and nothing is written.
    if (!(await free(a)) || (await factsOf(a.id)).hash !== hash) return false;
    const done = verdict.do === "done"
      ? await work.plans.finish({ ask: a.id, result: verdict.result, sessionID: a.work_session ?? work.mainOf(a.home_session) })
      : null;
    const record = { version: method.version, state: verdict.do, at: now(), ...(verdict.do === "needs" ? { needs: verdict.action } : {}) };
    const written = handle.tx(() => {
      if (stamp(a.id) !== before) return false;
      if (done) {
        done.commit();
        store.event(a.id, "closed", { by: "box", facts: verdict.facts, words: verdict.words, version: method.version });
        keep(key(a.id), { ...record, hash });
        return true;
      }
      const patch = verdict.do === "needs" ? { ...cleared, needs_text: verdict.action }
        : verdict.do === "waiting" ? { ...cleared, wait_text: verdict.text, wait_until: verdict.until, wait_ref: verdict.ref, wait_at: now() }
        : cleared;
      const changes = verdict.do !== "ask" || facts.needs || facts.wait;
      if (changes) store.update(a.id, patch);
      const pick = verdict.do === "ask" ? { pick: verdict.reason, ...(verdict.reason === NO_CARD ? { card: true } : {}) } : {};
      keep(key(a.id), { ...record, hash: changes ? after(facts, patch) : hash, ...pick });
      return true;
    });
    if (!written) return false;
    publish({ kind: "asks.changed", payload: { project: a.project_slug } });
    if (done) await work.pump();
    return true;
  }

  /** One candidate. False: not yet, keep it. */
  async function look(id, urgent) {
    const a = store.ask(id);
    if (!a || a.state !== "open" || a.merged_into || !(await lineProjects()).includes(a.project_slug)) return true;
    if (!(await free(a))) return false;
    const read = await factsOf(id);
    const last = saved(key(id));
    if (last?.hash === read.hash || (last?.failed === read.hash && last.tries >= TRIES)) return true;
    const running = !!a.work_session && (await isRunning(live(a.work_session)));
    if (byRules(read.facts, running)) return true;
    // "Needs you" stands until there is a newer fact: the first look at it only notes where it stands.
    const newer = [...read.facts.messages, ...read.facts.tasks, ...read.facts.merges, ...read.facts.items, ...read.facts.deliveries, ...read.facts.cards].some((f) => f.at > a.updated_at);
    if (read.facts.needs && !newer && last?.needs !== read.facts.needs) {
      keep(key(id), { hash: read.hash, needs: read.facts.needs, version: method.version, state: "needs", at: now() });
      return true;
    }
    if (!urgent && last?.called && now() - last.called < APART_MS) return false;
    if (usedToday().n >= CALLS_A_DAY) return spend(); // false, said once: the line waits
    try {
      const packet = await packetOf(a, read.facts);
      const text = await ask(a, packet);
      if (text === null) return false;
      keep(key(id), { ...last, called: now() });
      if (await apply(a, method.decide(text, packet, read.facts), read)) keep(key(id), { ...saved(key(id)), called: now() });
    } catch (e) {
      warn(`[asks] couldn't check ${id}: ${e?.message ?? e}`);
      keep(key(id), { ...last, called: now(), failed: read.hash, tries: last?.failed === read.hash ? last.tries + 1 : 1 });
    }
    return true;
  }

  /** `fn` for each line; one that can't be read is said and left, the others go on. */
  async function each(lines, fn) {
    for (const a of lines) {
      try {
        await fn(a);
      } catch (e) {
        warn(`[asks] couldn't check ${a.id}: ${e?.message ?? e}`);
      }
    }
  }

  /** Waits that ended: a task, a line, a merge or a date. Each is named once. */
  const overWaits = (lines) => each(lines.filter((x) => x.wait_text), async (a) => {
    const mark = `${a.id}:${a.wait_at}`;
    if (overSeen.has(mark) || (isWaiting(a, now()) && !a.wait_ref)) return;
    if (!(await factsOf(a.id)).facts.wait?.over) return;
    overSeen.add(mark);
    note([a.id], "date");
  });

  /** Everything ready, one call at a time per project; then one pick-up for the lines that are left to their conversation. */
  async function run() {
    const lines = await openLines();
    if (passed === null || now() - passed >= PASS_MS) {
      passed = now();
      for (const sid of new Set(lines.filter((a) => !a.work_session).map((a) => live(work.mainOf(a.home_session))))) await tieLoose(sid);
      // at the pass nothing just happened, so nothing is waited for
      for (const a of lines) if (!due.has(a.id)) due.set(a.id, { at: now() - QUIET_MS, urgent: false });
    }
    await overWaits(lines);
    const byProject = new Map();
    for (const [id, c] of due) {
      if (now() - c.at < QUIET_MS) continue;
      const project = store.ask(id)?.project_slug;
      byProject.set(project, [...(byProject.get(project) ?? []), [id, c]]);
    }
    await Promise.all([...byProject.values()].map(async (list) => {
      for (const [id, c] of list) {
        try {
          if ((await look(id, c.urgent)) && due.get(id) === c) due.delete(id);
        } catch (e) {
          warn(`[asks] couldn't check ${id}: ${e?.message ?? e}`);
        }
      }
    }));
    await offer();
  }

  /** Lines to pick up: kept with the line's check until the pick-up takes them, so a refused one is offered again. */
  async function offer() {
    const waiting = (await openLines()).filter((a) => saved(key(a.id))?.pick);
    const still = [];
    await each(waiting, async (a) => {
      const last = saved(key(a.id));
      // the line changed since: it is checked again instead
      if ((await factsOf(a.id)).hash === last.hash) still.push({ line: a, reason: last.pick });
      else keep(key(a.id), { ...last, pick: undefined });
    });
    if (!still.length) return;
    await work.pickUp(still);
    for (const { line } of still) {
      const x = store.ask(line.id);
      if (x.gave_up || x.picks >= 2 || (x.picks ?? 0) > (line.picks ?? 0)) keep(key(line.id), { ...saved(key(line.id)), pick: undefined });
    }
  }

  const tick = () => (on ? (chain = chain.catch(() => {}).then(run)) : Promise.resolve());

  return { note, noteSession, tick };
}
