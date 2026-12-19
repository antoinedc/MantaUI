// The work-modes shell's own page state (UI build plan §3: `wmView`). null = no page of the new shell is open: a conversation (or one of today's full-pane pages: Team, Schedules, Settings)
// is on screen. Home (P1), Team and one agent's page (P7), and a project's page (P2): its Overview, or its Conversation or File explorer, which are today's chat panel and Explorer under the
// project's own top bar; its Artifacts tab (P3) is a page of the new shell like Overview, and the global Artifacts screen (P3) is `{ page: "artifacts" }`. Sessions (P5) adds its tab here. Schedules (P8) is the list `{ page: "schedules" }` and one schedule's page `{ page: "schedule", id }`.

export type ProjectTab = "overview" | "conversation" | "artifacts" | "files";

/** Overview and Artifacts are pages of the new shell; Conversation and File explorer are today's chat panel and Explorer, so they need the project's window. */
export const tabNeedsWindow = (tab: ProjectTab): boolean => tab === "conversation" || tab === "files";

export type WmView = null | { page: "home" } | { page: "team" } | { page: "artifacts" } | { page: "schedules" } | { page: "schedule"; id: string } | { page: "agent"; slug: string } | { page: "project"; slug: string; tab: ProjectTab };
