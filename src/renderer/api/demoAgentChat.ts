// The agents' own conversations in the demo (`?demo&desktop&state=work-chat&wmagents`): Manta's (the lead) and Dev's (a specialist's), windows of the agents' tmux session, both showing the work-chat
// transcript. The rail's Manta row opens Manta's; `&wmagents=dev` makes it open Dev's instead (a specialist's window is listed nowhere else, and the app opens it from tasks and notifications). They are what the window-chrome check (`scripts/visual/wm-chrome-electron.cjs`) drives to see the lead chat and an
// agent conversation: the same ChatPanel as a project's Conversation tab, under the header those conversations have ("Profile", "New conversation" for the lead). Served only with `wmagents`.

import type { AgentInfo, Project } from "../../shared/types.js";
import { AGENTS_TMUX_SESSION } from "../agentDispatch.js";
import { demoAgentList } from "./demoAgents.js";

export const WM_AGENT_CHAT = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmagents");

const SES_MANTA = "ses_demo_manta_chat";
const SES_DEV = "ses_demo_dev_chat";
/** The sessions that answer with the conversation (the demo serves a transcript for the active session only). */
export const AGENT_CHAT_SESSIONS: ReadonlySet<string> = new Set([SES_MANTA, SES_DEV]);

const home = (slug: string) => `/home/demo/.manta/agents/${slug}/home`;

/** The agents' tmux session: one window per conversation (every conversation runs in its agent's home folder, which is what makes a window an agent's). */
export const demoAgentsTmux: Project = {
  tmuxSession: AGENTS_TMUX_SESSION,
  defaultCwd: home("manta"),
  attached: false,
  windows: [
    { index: 0, name: "MantaUI – coordinator", active: false, paneCurrentPath: home("manta"), opencodeSessionId: SES_MANTA },
    { index: 1, name: "Reader timeouts", active: false, paneCurrentPath: home("dev"), opencodeSessionId: SES_DEV },
  ],
};

/** The two conversations as `opencode:list-sessions` lists them (the header's title). */
export const demoAgentChatSessionList = [
  { id: SES_MANTA, slug: "mantaui-coordinator", title: "MantaUI – coordinator", directory: home("manta"), time: { created: 1_699_900_000_000, updated: 1_699_999_000_000 } },
  { id: SES_DEV, slug: "reader-timeouts", title: "Reader timeouts", directory: home("dev"), time: { created: 1_699_900_000_000, updated: 1_699_998_000_000 } },
] as never[];

/** The window `agentsOpenChat` opens: Manta's, or Dev's with `&wmagents=dev`. */
const OPENS_DEV = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("wmagents") === "dev";

export const demoAgentChatApi = {
  agentsList: (): Promise<AgentInfo[]> => Promise.resolve(demoAgentList),
  agentsOpenChat: () => Promise.resolve({ tmuxSession: AGENTS_TMUX_SESSION, windowIndex: OPENS_DEV ? 1 : 0 }),
};
