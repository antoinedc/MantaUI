// What the e2e probes that drive the real delegate engine share: its deps over a sandboxed OpenCode (a real job store file and the real
// session reads; tmux is a stand-in list of `windows`). Not a test file.

import { MODES } from "../../src/server/autonomy.mjs";
import { ocReadDeps } from "./oc-read-deps.mjs";

/** `delegate` and `liveness`: the caller's own imports, made once its sandbox is up. */
export function probeEngineDeps({ oc, delegate, liveness, jobsFile, home, repo, windows }) {
  return {
    redactText: async (t) => t,
    load: () => delegate.loadJobs(jobsFile),
    save: (jobs) => delegate.saveJobs(jobs, jobsFile),
    publish: () => {},
    liveness,
    autonomyPolicy: async () => ({ ...MODES.balanced }),
    home,
    listProjects: async () => [{ tmuxSession: "probe", defaultCwd: repo, windows: windows.map((w) => ({ ...w, paneCurrentPath: repo })) }],
    newWindow: async ({ existingSessionId }) => {
      const index = 10 + windows.length;
      windows.push({ index, opencodeSessionId: existingSessionId });
      return { sessionId: existingSessionId, windowIndex: index };
    },
    killWindow: async () => {},
    stampOwner: async () => {},
    getWindowOption: async () => "job",
    clearProgress: async () => {},
    readProgress: async () => null,
    listMessages: (sid) => oc.listMessages(sid),
    abortSession: (sid) => oc.abortSession(sid),
    rejectQuestion: (a) => oc.rejectQuestion(a),
    listQuestions: (sid) => oc.listQuestions(sid),
    listPermissions: (sid) => oc.listPermissions(sid),
    ...ocReadDeps(oc),
    cancelInboxItem: (sid, id) => oc.cancelInboxItem(sid, id),
    createChildSession: (i) => oc.createSession(i),
    moveSession: (sid, dir) => oc.moveSession(sid, dir),
    sendChildPrompt: (i) => oc.sendPrompt(i),
    sessionExists: (sid) => oc.sessionExists(sid),
    deliver: async () => undefined,
    openCommandWindows: () => [],
    oc,
  };
}
