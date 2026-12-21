// The work-modes shell's own page state (UI build plan §3: `wmView`). null = no page of the new shell is open: a conversation (or one of today's full-pane pages: Team, Schedules, Settings)
// is on screen. Home (P1), Team and one agent's page (P7), and a project's page (P2): its Overview, or its Conversation or File explorer, which are today's chat panel and Explorer under the
// project's own top bar; its Artifacts tab (P3) is a page of the new shell like Overview, and the global Artifacts screen (P3) is `{ page: "artifacts" }`. Its Sessions tab (P5) is a page of the
// new shell too: the list, or one session opened from it (`session`): an agent's read-only view (a page of the shell) or a terminal (today's terminal, full height, under a bar of its own).
// Schedules (P8) is the list `{ page: "schedules" }` and one schedule's page `{ page: "schedule", id }`; with `run` it is that run's report page (the Schedules page with a run selected), and `back` is the page it
// was opened from (the back link returns there). With `settings` it is the routine's settings page ("Change it…"): `run`, when there is one, is the report it was opened from (its "← Report" goes back to it).

export type ProjectTab = "overview" | "conversation" | "artifacts" | "sessions" | "files";

/** A session opened from the Sessions tab. An agent session is told by its row's key (the box's `agents:tasks` read says the rest, and stays fresh); a terminal is a tmux window. */
export type SessionTarget =
  | {
      kind: "agent";
      key: string;
      /** A run's session opened from its report page: the session to read where the box's Sessions list no longer has its row (it lists today's only), what to call it, and where back goes. */
      run?: { sessionId: string; title: string; back: PageBack };
    }
  | { kind: "terminal"; tmuxSession: string; windowIndex: number };

/** Where the back link of a page leads: the page the person came from, and what the link says ("Home", "Ronda"). */
export type PageBack = { label: string; view: WmView };

/** Overview, Artifacts and Sessions are pages of the new shell; Conversation and File explorer are today's chat panel and Explorer, so they need the project's window. */
export const tabNeedsWindow = (tab: ProjectTab): boolean => tab === "conversation" || tab === "files";

export type WmView = null | { page: "home" } | { page: "team" } | { page: "artifacts" } | { page: "schedules" } | { page: "schedule"; id: string; run?: string; back?: PageBack; settings?: true } | { page: "agent"; slug: string; /** Open on this tab of the profile (a research report's "Open entry" opens the Research tab). Absent: the Overview. */ tab?: "research" } | { page: "project"; slug: string; tab: ProjectTab; session?: SessionTarget };
