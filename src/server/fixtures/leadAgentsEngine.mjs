// An agents engine for tests and probes of the lead (the topic tools, phase 3c): the real engine over real template folders, with stand-ins for
// everything that is not under test (the delegate, tmux, the project registry, the user's settings). Not a test file.
import { createAgentsEngine } from "../agents.mjs";
import { MODES } from "../../shared/autonomyShared.mjs";
import { fakeConfigWriter } from "./agentConfigFake.mjs";

/** `oc`: opencode (real module pointed at a sandbox, or a fake); `jobSessionState`: the delegate's answer about a session; `topicsLead`: the topics engine's project-chat lookup (omit = no topics). */
export function createLeadAgentsEngine({ root, home, templatesDir, oc, jobSessionState = async () => "none", topicsLead, retryDelayMs = 0, ...more }) {
  return createAgentsEngine({
    root,
    home,
    templatesDir,
    oc,
    jobSessionState,
    retryDelayMs,
    editConfig: fakeConfigWriter({ cfg: { agent: {} }, edits: [], reloads: 0 }),
    reload: async () => ({ ok: true, reloaded: true }),
    log: { warn: () => {} },
    delegate: { startJob: async () => ({ ok: false }), startJobWithApproval: async () => ({ ok: false }), loadRecords: async () => [], loadRecordsStrict: async () => [], settleSeat: async () => ({ ok: true }) },
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: { identify: async () => null, list: async () => [], get: async () => null, lookup: async () => null },
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => [],
    syncState: { refreshNow: async () => {} },
    ...(topicsLead ? { topicsLead } : {}),
    ...more,
  });
}
