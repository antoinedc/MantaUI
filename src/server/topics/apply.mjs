// apply.mjs — the migration, applied on update (consolidated work, spec §7 and §13). When a plan run has finished, its saved plan is written into the topic
// tables (stage 2's `store.applyRun`) and the facts the rest of the box reads are derived from it. This makes NO model call and deletes, renames, moves or
// edits nothing outside the topic store: no session, message, window, request, job, routine, schedule or handoff record is touched, and nothing is posted.
//
// Decisions (spec §13): the founder's rows win (a membership whose reason is not "migration" is never overwritten); a project chat, once chosen, is never
// re-chosen by a later plan (`project_thread` is insert-only; its live session only follows the handoff chain); a unit that fell back to the deterministic
// plan is applied as planned and improves at a later re-plan.

export function createApply({ core, d }) {
  const { live } = core;
  const store = d.store;
  let busy = null;

  /**
   * The migration is applied ONCE. A run that has begun to be applied (and was not undone) is the only one ever applied again — to resume its
   * unapplied units after a crash; later plans are never written. Before any run was applied: the newest finished one that was not undone.
   */
  const runToApply = () => store.appliedRun() ?? store.latestRun({ finishedOnly: true });

  /** The facts derived from the units of an applied run: job links, notes, which chats leave the sidebar. */
  function derive(run) {
    const touched = new Set();
    const roles = [];
    const threads = new Map(live.threads().map((t) => [t.project, t]));
    for (const u of store.unitsOfRun(run.runId, { state: "applied" })) {
      const plan = u.plan;
      if (!plan || plan.kind === "thread") continue;
      const thread = plan.project ? threads.get(plan.project) : null;
      for (const t of plan.topics ?? []) {
        for (const w of t.work ?? []) if (w.jobId) live.linkJob(w.jobId, t.id, w.endedAt ?? t.startedAt ?? core.now());
        live.saveNote(t.id, { asked: t.outcome?.asked ?? null, whereItStood: t.conclusion || t.whereItStood || null });
        const key = live.topic(t.id)?.threadKey;
        if (key) touched.add(key);
      }
      // a chat whose messages now live in a project's topics stops being a row, unless it is the project chat or its work spans several projects
      if (thread && plan.disposition === "sorted" && (plan.topics ?? []).length > 0 && (plan.projects?.length ?? 1) <= 1 && plan.root !== thread.key) {
        for (const sid of plan.sessions ?? []) roles.push({ sessionId: sid, project: plan.project });
      }
    }
    if (roles.length) live.replaceRoles(roles, run.runId);
    return touched;
  }

  /** The live session of each project chat follows its handoff chain. */
  function followHandoffs() {
    const touched = [];
    for (const t of live.threads()) {
      const end = core.endOfChain(t.liveSessionId);
      if (end !== t.liveSessionId) {
        live.setLiveSession(t.key, end);
        touched.push(t.key);
      }
    }
    return touched;
  }

  /**
   * A project chat's own sessions are not "sources" of topics: its whole-conversation topics become explicit member messages instead, so the chat can
   * keep going with plain messages after them. Reads the (few) human messages through the bounded history reader; a read that fails leaves the
   * source row for the next pass.
   */
  async function materializeLineage(runId) {
    let n = 0;
    for (const thread of live.threads()) {
      for (const sid of core.lineageOf(thread)) {
        const src = live.sourceOfSession(sid);
        if (!src) continue;
        let read;
        try {
          read = await d.messagesOf?.(sid);
        } catch (e) {
          core.warnOnce(`apply:read:${sid}`, "[topics] a project chat's first messages couldn't be read:", e?.message ?? e);
          continue;
        }
        if (!read?.complete) continue;
        const list = read.sessions?.[sid] ?? [];
        const why = (await core.personTest())(list);
        for (const m of list) if (!why.get(m.id)) live.addMigrationRow({ sessionId: sid, messageId: m.id, topicId: src.topic_id, at: m.at, runId });
        live.deleteSource(sid);
        n++;
      }
    }
    return n;
  }

  /**
   * Apply the latest finished plan if it has units not yet applied. Idempotent: a run whose units are all applied does nothing.
   * @returns {Promise<{ applied: number, failed: number, runId: string|null }>}
   */
  function applyLatest() {
    if (busy) return busy;
    busy = (async () => {
      await null; // the guard is set before this body can finish
      try {
        store.ensure();
        live.ensure();
        const run = runToApply();
        if (!run) return { applied: 0, failed: 0, runId: null };
        const needed = store.unitsOfRun(run.runId, { state: "planned" }).length > 0 || !live.applied(run.runId);
        let res = { applied: 0, failed: [] };
        let touched = new Set();
        if (needed) {
          res = store.applyRun(run.runId, { at: core.now() });
          touched = derive(run);
        }
        for (const k of followHandoffs()) touched.add(k);
        await materializeLineage(run.runId);
        if (needed) live.markApplied(run.runId, core.now());
        if (touched.size) live.touchThreads([...touched]);
        return { applied: res.applied, failed: res.failed.length, runId: run.runId };
      } catch (e) {
        core.warnOnce(`apply:${e?.message}`, "[topics] the sorting couldn't be applied:", e?.message ?? e);
        return { applied: 0, failed: 0, runId: null };
      } finally {
        busy = null;
      }
    })();
    return busy;
  }

  /** What the session tree needs: chats that leave the sidebar, and the project chats themselves. */
  function roleFacts() {
    const threads = live.threads();
    const lineage = new Set(threads.flatMap((t) => [...core.lineageOf(t)]));
    const projects = new Set(threads.map((t) => t.project));
    const topicSources = new Set(live.roleSessions().filter((r) => projects.has(r.project_slug) && !lineage.has(r.session_id)).map((r) => r.session_id));
    return { topicSources, projectChats: new Set(threads.map((t) => core.effectiveLive(t))) };
  }

  return { applyLatest, roleFacts, followHandoffs };
}
