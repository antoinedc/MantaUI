// The delegate engine's session-read deps over a production opencode client `oc`, shared by the sandboxed smoke and e2e
// scripts that run the real delegate engine against the real pinned OpenCode binary.
export function ocReadDeps(oc) {
  return {
    readSession: (sid) => oc.readSession(sid),
    listActiveIds: () => oc.listActiveSessionIds(),
    listChildSessions: (sid) => oc.listChildSessions(sid),
    listRawTimeline: (sid, o) => oc.listRawTimeline(sid, o),
    listInbox: (sid) => oc.listInbox(sid),
  };
}
