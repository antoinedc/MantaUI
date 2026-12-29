// The parts of a tracked launch's test world that delegateStopTracked, requests/liveBinding and requests/launchFailures share: a real git
// project, the box's built-in agents over a real engine, the ask in the lead chat and a tool call as the box sees it while it runs.
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODES } from "../../shared/autonomyShared.mjs";
import { createAgentsEngine } from "../agents.mjs";
import { createDelegateEngine } from "../delegate.mjs";
import { git } from "../requests/snapshots.mjs";
import { fakeConfigWriter } from "./agentConfigFake.mjs";

export const SLUG = "pilot-1234567890";
export const author = ["-c", "user.name=Test", "-c", "user.email=test@test.invalid"];

/** `<root>/project`: a repository with `file` committed; `beforeCommit(project)` may add more. */
export async function pilotProject(root, file, text, beforeCommit) {
  const project = join(root, "project");
  await git(root, ["init", "-q", "-b", "main", project]);
  await writeFile(join(project, file), text);
  await beforeCommit?.(project);
  await git(project, ["add", "."]);
  await git(project, [...author, "commit", "-qm", "start"]);
  return project;
}

/** The folders of a box under `root`, its built-in agents copied into `templates`. */
export async function pilotBox(root) {
  const home = join(root, "home"), templates = join(root, "templates");
  await mkdir(templates, { recursive: true });
  for (const slug of ["dev", "manta", "architect"]) await cp(fileURLToPath(new URL(`../agentTemplates/${slug}`, import.meta.url)), join(templates, slug), { recursive: true });
  return { home, agentRoot: join(home, ".manta", "agents"), templates };
}

/** The reads and side effects of a launch that these worlds script the same way: the lead's window on `project`, real git, a silent tmux. */
export const pilotLaunchFakes = ({ project, messages }) => ({
  listProjects: async () => [{ tmuxSession: "pilot", windows: [{ index: 0, opencodeSessionId: "lead", paneCurrentPath: project }] }],
  configGet: async () => ({ chatAutoAllow: true }), autonomyPolicy: async () => MODES.balanced,
  listModels: async () => [], gitRun: async (args) => ({ stdout: await git(args[1], args.slice(2)) }),
  listMessages: async (id) => messages.get(id) ?? [], clearProgress: async () => {},
  postSynthetic: async () => {}, stampOwner: async () => {}, killWindow: async () => {}, getWindowOption: async () => "job",
});

/** The delegate engine over a world's `deps`, the lead's session, and that box's agents engine on top; `pendingModel` is what an agent whose file names no model runs on. */
export async function pilotEngines({ box, project, deps, sessions, delivery }) {
  const delegate = createDelegateEngine(deps);
  sessions.set("lead", { id: "lead", directory: project });
  const pilot = { slug: SLUG, displayName: "Pilot", paths: [project] };
  const agents = createAgentsEngine({ root: box.agentRoot, templatesDir: box.templates, home: box.home,
    editConfig: fakeConfigWriter({ cfg: { agent: {} }, edits: [], reloads: 0 }), reload: async () => ({ ok: true }), retryDelayMs: 0,
    oc: { listMessages: deps.listMessages, readSession: deps.readSession, listQuestions: async () => [] },
    delegate, requestDelivery: delivery, tmux: { listProjects: deps.listProjects },
    registry: { identify: async () => ({ slug: SLUG }), lookup: async () => ({ slug: SLUG }), get: async () => pilot, list: async () => [pilot] },
    configGet: deps.configGet, autonomyPolicy: deps.autonomyPolicy, jobSessionState: async () => "none", log: { warn: () => {} },
    pendingModel: async () => "anthropic/claude-haiku-4-5",
  });
  await agents.init();
  return { delegate, agents };
}

/** The user's one message in the lead chat, `ask`, classified as a new request: its source span and the classified row. */
export function askInLead(store, ask, title) {
  const source = { userMessageId: "human", start: 0, end: ask.length, quote: ask };
  store.enroll({ sessionId: "lead", projectSlug: SLUG, enabled: true });
  store.reserveHuman({ sessionId: "lead", messageId: "human", text: ask, createdAt: 10 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  const [classified] = store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: ask.length, quote: ask }, title }] });
  return { source, classified };
}

/** `call(tool, sessionID, args)`: the body a running tool sends, with the assistant message holding that tool part added to `messages`. */
export const runningCalls = (messages, nextSeq) => (tool, sessionID, args) => {
  const seq = nextSeq();
  const body = { ...args, sessionID, messageID: `message-${seq}`, callID: `call-${seq}` };
  const part = { type: "tool", tool, callID: body.callID, state: { status: "running", input: args, time: { start: 11 } } };
  messages.set(sessionID, [...(messages.get(sessionID) ?? []), { info: { id: body.messageID, role: "assistant", agent: "build", time: { created: 11 } }, parts: [part] }]);
  return body;
};
