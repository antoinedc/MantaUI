// The work-modes shell's own page state (UI build plan §3: `wmView`). null = no page of the new shell is open: a conversation (or one of today's full-pane pages: Team, Schedules, Settings)
// is on screen. Home (P1), Team and one agent's page (P7); the project page (P2) and Artifacts (P3) add theirs here.

export type WmView = null | { page: "home" } | { page: "team" } | { page: "agent"; slug: string };
