// ===== Fleet and Needs you — pure view logic (docs/superpowers/specs/2026-11-28-fleet-redesign.md §3) =====
//
// Everything the Fleet page and the Needs you page decide that has no DOM in it: how tasks group, what a status says, which
// number the sidebar shows, what a banner says, what a card's recommendation line reads. The components stay thin.

import type { AgentChange, FleetAskedBy, FleetOutcome, FleetSub, FleetTask, NeedsYou, NeedsYouReview, TaskQuestion } from "../../shared/types";
import { formatClockTime, formatTimerDuration } from "../chatUtils";
import { relativeAgo } from "../jobProgress";
import { buildProjectsOverview as buildOverview, changeTodo as sharedChangeTodo, decisionsOf, itemWaitTitle, projectFactualLine as factualLine } from "../../shared/fleetProjects.mjs";
export const FLEET_VIEW_KEY = "manta:fleet:view";

const isPaused = (t: Pick<FleetTask, "status">): boolean => t.status === "paused-by-you";

/** A row's identity: its own key (a chat row's session, a task row's job), else its job id (an older box sends job rows only). */
export const rowKey = (t: { key?: string; jobId: string }): string => t.key || t.jobId;

/** An agent's name when the team list doesn't have it (yet): the lead reads "Manta", anything else its slug. */
export const fallbackAgentName = (slug: string): string => (slug === "manta" ? "Manta" : slug);

// ---- status ----

export type StatusView = { label: string; tone: "ok" | "idle"; sub: string | null };

export type BadgeTone = "ok" | "bad" | "cut" | "neutral";
export function endedBadge(outcome: FleetOutcome): { label: string; tone: BadgeTone } {
  switch (outcome) {
    case "done":
      return { label: "Ended", tone: "ok" };
    case "didnt-finish":
      return { label: "Didn’t finish", tone: "bad" };
    case "interrupted":
      return { label: "Interrupted", tone: "cut" };
    case "stopped":
      return { label: "Stopped by you", tone: "neutral" };
  }
}

/** "asked by you" / "asked by Manta in <chat>" / "a routine" — Details only, never on a row. */
export function askedByText(by: FleetAskedBy, chatName: string | null, agentName?: string): string {
  if (by.by === "you") return "asked by you";
  if (by.by === "routine") return "a routine";
  if (by.by === "agent-chat") return `asked by ${agentName || "your agent"} in your conversation`;
  return chatName ? `asked by Manta in ${chatName}` : "asked by Manta";
}

// ---- Needs you ----

/** The finished tasks that ended on a decision. An older box still sends "branch ready to merge" reviews: they are not items. */
export const decisionReviews = (data: Pick<NeedsYou, "reviews"> | null | undefined): NeedsYouReview[] => (data?.reviews ?? []).filter((r) => r.endedBlocked === true);

/** Decisions block (a change waiting for a click, a task that ended on a decision, an agent asking in its own conversation before it starts anything); a task's open questions never do. */
export function needsCounts(data: NeedsYou | null | undefined): { decisions: number; questions: number } {
  if (!data) return { decisions: 0, questions: 0 };
  return { decisions: data.changes.length + decisionReviews(data).length + (data.chatQuestions?.length ?? 0) + (data.itemWaits?.length ?? 0), questions: data.questions.length };
}

/** The title of a change item: what the user is asked to approve. */
export function changeTodo(change: Pick<AgentChange, "kind" | "agentName" | "origin">): string {
  return sharedChangeTodo(change);
}

// ---- reads that went stale ----

export const lastUpdateLabel = (at: number | null | undefined): string | null => (at == null ? null : formatClockTime(at) || null);

export type ReadBanner = { tone: "warn" | "bad"; title: string; text: string; action: "Try now" | "Try again" };

// ---- Projects overview (spec 2026-11-29-fleet-projects-overview.md): the pure builder is shared with the box ----
export const buildProjectsOverview = buildOverview;
export const projectFactualLine = factualLine;

/** "Updated just now" / "Updated 9 minutes ago" / "Updated 2 hours ago" / "Updated 3 days ago": the age of a project's summary, in full words. */
export function updatedLabel(writtenAt: number, now: number): string {
  const age = now - writtenAt;
  if (!Number.isFinite(age) || age < 60_000) return "Updated just now";
  const n = (value: number, unit: string) => `Updated ${value} ${unit}${value === 1 ? "" : "s"} ago`;
  const minutes = Math.floor(age / 60_000);
  if (minutes < 60) return n(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return n(hours, "hour");
  return n(Math.floor(hours / 24), "day");
}

/** "reported 3 minutes ago": the age of the evidence behind a project's outcome sentence, in lowercase words (it sits in parentheses after the sentence). */
export const reportedLabel = (at: number, now: number): string => updatedLabel(at, now).replace(/^Updated /, "reported ");

// ---- the decisions card: the first block of Projects ----

/** How many decisions the card lists; the rest are counted in "and N more" and reached through Review all. */
export const DECISIONS_VISIBLE = 5;
