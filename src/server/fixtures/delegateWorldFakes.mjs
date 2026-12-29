// fixtures/delegateWorldFakes.mjs — the in-memory fakes the delegate test worlds (delegateReconcile, delegateLostRuns,
// delegateV2, delegateV2Jobs) share: the jobs store, tmux window bookkeeping, opencode session reads, and the
// say/finish helpers of a world. Each world keeps the fakes that differ (windows, git, launches) in its own file.

/** A jobs store over the `jobs` array: structured copies in and out, nothing published, the clock from `state.now`. */
export function jobStoreFakes({ jobs, state }) {
  return {
    load: async () => jobs.map((j) => structuredClone(j)),
    save: async (next) => {
      jobs.splice(0, jobs.length, ...next.map((j) => structuredClone(j)));
    },
    publish: () => {},
    now: () => state.now,
  };
}

/** One tmux project (`proj`) listing the live `windows`. */
export function listProjectsFake({ windows, cwd }) {
  return async () => [{ tmuxSession: "proj", defaultCwd: cwd, windows: windows.map((x) => ({ ...x })) }];
}

/** Owner stamps and window kills recorded on `calls`; a killed window leaves `windows`. */
export function windowFakes({ calls, windows, state }) {
  return {
    // (given `state`: new windows too, numbered from `state.nextWindow`)
    ...(state
      ? {
          newWindow: async (i) => {
            calls.window.push(i);
            const idx = state.nextWindow++;
            windows.push({ index: idx, opencodeSessionId: i.existingSessionId, paneCurrentPath: i.cwd });
            return { sessionId: i.existingSessionId, windowIndex: idx };
          },
        }
      : {}),
    stampOwner: async (...a) => calls.stamp.push(a),
    killWindow: async (i) => {
      calls.kill.push(i);
      const at = windows.findIndex((x) => x.index === i.windowIndex);
      if (at !== -1) windows.splice(at, 1);
    },
  };
}

/** opencode session reads over the `sessions` map; `fail.readSession` / `fail.listChildren` make them throw. */
export function sessionReadFakes({ sessions, active, fail }) {
  return {
    readSession: async (sid) => {
      if (fail.readSession) throw fail.readSession;
      const s = sessions.get(sid);
      return s ? { state: "found", session: structuredClone(s) } : { state: "missing" };
    },
    listActiveIds: async () => {
      if (fail.listActive) throw fail.listActive;
      return [...active];
    },
    listChildSessions: async (sid) => {
      if (fail.listChildren) throw fail.listChildren;
      return [...sessions.values()].filter((s) => s.parentID === sid).map((s) => structuredClone(s));
    },
  };
}

/** Where a job's result and side effects go: recorded on `calls`, messages read from the `messages` map. */
export function sinkFakes({ calls, messages }) {
  return {
    postSynthetic: async (sid, body) => void calls.synth.push({ sid, body }),
    listMessages: async (sid) => messages.get(sid) ?? [],
    clearProgress: async () => {},
    openCommandWindows: () => [],
    abortSession: async (sid) => void calls.abort.push(sid),
  };
}

/** The session reads and moves of a launch in a real checkout, over the `sessions` map; nothing is running. */
export function checkoutSessionFakes(sessions) {
  return {
    moveSession: async (id, directory) => { sessions.get(id).directory = directory; },
    readSession: async (id) => sessions.has(id) ? { state: "found", session: sessions.get(id) } : { state: "missing" },
    listActiveIds: async () => [], listChildSessions: async () => [], listInbox: async () => [],
  };
}

/** `say` (the child's last assistant text) and `finish` (a child session ended with `outcome`). */
export function sayAndFinish({ messages, sessions, active, state }) {
  return {
    say(sid, text) {
      messages.set(sid, [{ info: { role: "assistant" }, parts: [{ type: "text", text }] }]);
    },
    finish(sid, outcome, idleAt = state.now) {
      const s = sessions.get(sid);
      s.outcome = outcome;
      s.time = { ...(s.time ?? {}), idle: idleAt };
      active.delete(sid);
    },
  };
}

/** Raw timeline and inbox reads over the `timelines` / `inboxes` maps (a missing session reads as empty). */
export function timelineFakes({ timelines, inboxes }) {
  return {
    listRawTimeline: async (sid, { type } = {}) => (timelines.get(sid) ?? []).filter((r) => !type || r.type === type),
    listInbox: async (sid) => inboxes.get(sid) ?? [],
  };
}

/** Session, timeline and inbox reads of a world where no read fails and no job has children. */
export function quietReadFakes({ sessions, active, timelines, inboxes }) {
  return {
    ...sessionReadFakes({ sessions, active, fail: {} }),
    listChildSessions: async () => [],
    ...timelineFakes({ timelines, inboxes }),
  };
}

/** The in-memory collections every delegate test world starts from: the parent chat's session and window, nothing else yet. */
export function worldMaps({ parent, repo }) {
  return {
    sessions: new Map([[parent, { id: parent, directory: repo, agent: "build" }]]),
    active: new Set(),
    inboxes: new Map(),
    timelines: new Map(),
    messages: new Map(),
    windows: [{ index: 0, opencodeSessionId: parent, paneCurrentPath: repo }],
  };
}
