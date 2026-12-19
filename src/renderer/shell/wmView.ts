// The work-modes shell's own page state (UI build plan §3: `wmView`). null = no page of the new shell is open: a conversation (or one of today's full-pane pages: Team, Schedules, Settings)
// is on screen. Home (P1), Team and one agent's page (P7), and a project's page (P2): its Overview, or its Conversation or File explorer, which are today's chat panel and Explorer under the
// project's own top bar. Artifacts (P3) and Sessions (P5) add their tabs here.

export type ProjectTab = "overview" | "conversation" | "files";

export type WmView = null | { page: "home" } | { page: "team" } | { page: "agent"; slug: string } | { page: "project"; slug: string; tab: ProjectTab };
