// notcovered.mjs — WHY a surface has no case. inventory.mjs asks this for every surface without one; "UNEXPLAINED" fails the suite
// (so does the inventory test), which means a channel, route or event added to an app later needs either a case or a rule here.
// A rule is a reason a person can check, never "later": what would have to exist for a case to be possible.

const is = (...ids) => (s) => ids.includes(s.id);
const starts = (p) => (s) => s.id.startsWith(p);

const RULES = [
  // ---- /rpc channels that reach outside the sandbox ------------------------------------------------------------------------
  [is("rpc:forge:clone-start", "rpc:forge:device-start", "rpc:forge:device-poll"), "reaches github.com (the device sign-in and git clone): a real network call to a third party, which the suite never makes"],
  [is("rpc:opencode:restart"), "restarts the chat backend (opencode) the whole suite is talking to; the cases after it would lose their sessions"],
  [is("rpc:server:update-apply"), "runs the box's self-update script, which replaces the server being tested"],
  [(s) => s.id === "rpc:voice:transcribe" || s.id.includes("/api/voice"), "needs a paid speech-to-text provider (Groq); no scripted stand-in exists for it"],
  [(s) => s.id === "rpc:voice:status", "voice mode is off unless the box turns it on; the window's side is tested in src/renderer/App.voice.test.tsx against a fake box"],

  // ---- /events frames the box publishes only inside a flow the suite cannot start ------------------------------------------------
  [is("event:accounts.moved", "event:accounts.updated"), "published when a subscription seat is added or moved; the sandbox has no signed-in provider seat (signing in needs the provider's own site)"],
  [is("event:agentChange"), "published by the agent-change flow (agent_change / agent_propose), which runs a trial on a real model"],
  [is("event:stream/transcriptStale"), "published for a transcript the box rewrote under a reader (a revert), which the scripted model can't start"],
  [is("event:stream/questions", "event:stream/attention"), "since #1934 the box takes a question over within seconds and the turn goes on, so a question held open inside a turn (what these frames announce) is a race the suite can't hold still; the question itself is chat-question's"],
  [is("event:artifacts.changed", "event:needs.context", "event:work.changed"), "hints that a list changed; published from flows (a delivered artifact, a context text, an item that moved) that need a summary-model run or a tracked task"],
  [is("event:page.changes"), "published when a write changes what is kept on a page; a page artifact needs the deliver call below, which the sandbox chat can't make; covered by src/server/work/pageChanges.test.mjs"],
  [is("http:POST /api/artifacts/deliver", "http:POST /api/agents/project-remove", "http:POST /api/agent/question-withdraw"), "the box accepts these only from the running tool call of a chat it can verify; the scripted chat isn't enrolled in the project registry"],
  [is("http:POST /api/agent/fetch", "http:POST /api/agent/merge", "http:POST /api/agent/publish"), "the box accepts these only from the chat's running git tool call, and they then act on a real forge with the owner's credentials, which the sandbox has none of; covered by src/server/agentGitRoute.test.mjs"],
  [is("http:POST /api/asks"), "the box accepts it only from the running `ask` call of a chat whose project is in asks.trialProjects, which is empty on the sandbox box"],
  [is("http:POST /api/asks/line"), "the box accepts it only from the running `ask_line` call of a chat whose project is in asks.lineProjects, which is empty on the sandbox box; covered by src/server/asks/lineTool.test.mjs"],
  [is("event:stream/commandExecuted"), "GAP: published when the box's command correlator matches opencode's own command event to the user message; the sandbox ran the command (its reply is asserted in chat-command) but the correlation frame was not produced with the scripted model — to investigate before U7 reimplements the correlator"],
  [is("event:usage-stopped.updated"), "published when a conversation is stopped by a provider usage limit, which the scripted model cannot raise"],
  [is("event:desktopNotify"), "published only while a desktop app is connected and present (desktop-presence), which the sandbox has not"],
  [is("event:stream/subagent.child"), "GAP: mirrors a sub-agent's own streamed messages to the parent; the scripted sub-agent answers in one step and the sandbox box published stream/subagent and stream/childSession only (chat-subagent records those)"],
  [is("event:usage.alert"), "published when a provider's real usage crosses 90 % / the limit; the sandbox has no provider usage numbers"],
  [is("event:handoff"), "published while an auto-handoff runs, which needs the cold-cache summary run of a real model"],
  [is("event:screenshot"), "the desktop app's own OS screenshot hook relays it through its main process; manta-server never emits it"],
  [is("event:serverUpdateAvailable", "event:serverUpdateProgress", "event:serverUpdateFailed"), "published only by the update poller and the self-update, which need a newer release to exist"],
  [is("event:upgrade"), "published only while the box migrates its chat engine (the K3 upgrade), which needs a prior-generation install"],
  [is("event:usage.updated", "event:usage-stopped.needs-attention", "event:provider-health.needs-attention"), "published by the usage / provider-health pollers from the providers' own usage endpoints, which need a connected subscription"],
  [is("event:stream/autoRename"), "published after the box names a chat with a summary-model run (not scripted by the mock)"],
  [is("event:stream/optimizer.compacted"), "published by the cache optimizer's background compaction (cold cache plus a background-budget grant)"],
  [is("event:stream/planMode"), "published when the plan agent enters or leaves plan mode (needs the plan agent's own flow)"],
  [is("event:stream/retry", "event:stream/sessionError"), "need a provider error or a rate limit; the scripted model cannot be made to fail on demand"],
  [is("event:stream/truncation"), "published for a transcript longer than the box's view window (hundreds of messages)"],
  [is("event:asks.changed"), "published when a finished line of the list is first seen; the sandbox box has no project in asks.lineProjects, so it has no line; covered by src/server/asks/lines.test.mjs"],
  [is("event:servers.changed"), "published when a server joins, changes state or is removed, which needs a second machine that joins the box as root; covered by src/server/serversApi.test.mjs over the box's real list"],
];

export const notCoveredReason = (surface) => {
  for (const [test, why] of RULES) if (test(surface)) return why;
  return null;
};
