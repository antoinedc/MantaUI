// What waits for the person, as Home's Needs you draws it (UI build plan row 2 and 6; round 5 §2, mockup `#needs`). Pure: the box's Needs-you read in, cards out.
//
// A DECISION is what the new card can answer in place: a question the work tracker holds (options, the recommended one, a typed answer), and a question a task asked
// with one choice to make. Everything else the box counts as waiting (a change the Architect proposes, a finished task's decision, a question in an agent's own
// conversation, a tracker hold the box can't take an answer for, a task question with several parts) stays what it is today and is answered on today's Needs you
// place: a row says what it is and opens where it is answered (`OtherAction`). Nothing the box counts goes missing from Home.

import type { ChatPermission, NeedsYou, NeedsYouItemWait, TaskQuestion } from "../../shared/types";
import { itemWaitAge, itemWaitDismissed, itemWaitNext, itemWaitQuestion, itemWaitSettled, isAnswerableWait } from "../agents/trackerView";
import { updatedLabel } from "../agents/fleetView";
import { changeTodo } from "../../shared/fleetProjects.mjs";

export type DecisionOption = {
  /** What the card shows. */
  label: string;
  /** What is sent: the tracker's option value, or the label the task's question was asked with (its "(Recommended)" suffix is the wire key). */
  value: string;
  description?: string;
  recommended: boolean;
};

export type Decision = {
  key: string;
  project: string | null;
  /** The one sentence asked. */
  title: string;
  /** A muted line under it ("#12 The item"), when the question is about a task of the project. */
  about: string | null;
  /** On a merge question: what changes for the user. */
  result?: string;
  /** "Asked 2 days ago by tech lead". */
  asked: string;
  at: number;
  options: DecisionOption[];
  /** Is "Something else" offered (the box refuses a typed answer for a choice of who sorts, which projects, …). */
  allowOwn: boolean;
  source: { kind: "wait"; wait: NeedsYouItemWait } | { kind: "question"; question: TaskQuestion };
  /** What `needs:context` is asked with, when the box named one (W5b); null: the decision has no Context panel. */
  contextKey: string | null;
  /** The words the box already has for it, shown as "The agent's own words" while its context isn't written: the hold's text, else the question. */
  own: string;
};

/** Where a row that the card can't answer leads (work/openNeed.ts runs it). */
export type OtherAction =
  /** A change the Architect proposes: the Team page lists it under "Waiting for your click". */
  | { kind: "team" }
  /** A question asked in an agent's own conversation: that conversation. */
  | { kind: "agent-chat"; slug: string }
  /** A tracker hold the card has no answer for: Manta's conversation in the project. */
  | { kind: "project-chat"; project: string | null }
  /** A task that ended needing a decision: the task's session. */
  | { kind: "job"; jobId: string }
  /** A chat's own window: where a task's question with several parts (or a multiple choice) shows its answer form, a question asked in one of the user's chats, a chat waiting for a permission. */
  | { kind: "session"; sessionId: string; /** when no window has the session (an agent's conversation that was closed): that agent's conversation */ fallbackSlug?: string };

/** Something waiting that the card can't answer; the row opens the place where it is answered. */
export type OtherNeed = { key: string; project: string | null; title: string; at: number; open: OtherAction };

const stripRecommended = (label: string) => label.replace(/\s*\(Recommended\)\s*$/i, "");
const isRecommended = (label: string) => /\(Recommended\)\s*$/i.test(label);

/** "Asked 2 days ago · still relevant, checked an hour ago" + "by Manta" → "Asked 2 days ago by Manta · still relevant, …": who asked goes right after when. */
export function askedLine(age: string, by: string): string {
  return by ? age.replace(/^([^·]*?)(\s*·|$)/, (_m, when: string, rest: string) => `${when.trimEnd()} by ${by}${rest ? ` ${rest.trimStart()}` : ""}`) : age;
}

/** The decision a tracker hold is, when the box sent what an inline answer needs; null otherwise. */
function waitDecision(w: NeedsYouItemWait, now: number, leadName: string): Decision | null {
  if (!isAnswerableWait(w)) return null;
  const labels = w.options ?? [];
  const values = w.optionValues ?? labels;
  const title = itemWaitQuestion(w);
  const itemTitle = w.number != null ? `#${w.number} ${w.title}` : w.title;
  return {
    key: `wait:${w.waitId}:${w.holdSeq}`,
    project: w.project,
    title,
    about: itemTitle && itemTitle !== title ? itemTitle : null,
    asked: askedLine(itemWaitAge(w, now), leadName),
    at: w.since,
    options: labels.map((label, i) => ({ label, value: values[i] ?? label, recommended: label === w.recommended })),
    allowOwn: !w.choiceOnly,
    source: { kind: "wait", wait: w },
    contextKey: w.contextKey ?? null,
    own: w.text.trim() || title,
  };
}

/** The decision a task's question is, when it is one question with one answer to pick (or typed); null for several questions or a multiple choice. */
function questionDecision(q: TaskQuestion, now: number): Decision | null {
  if (q.state !== "open" || q.questions.length !== 1 || q.questions[0].multiple) return null;
  const one = q.questions[0];
  return {
    key: `question:${q.id}`,
    project: q.project,
    title: one.question || "A question for you",
    about: q.taskName ? `on “${q.taskName}”` : null,
    result: q.result?.text,
    asked: askedLine(updatedLabel(q.askedAt, now).replace(/^Updated /, "Asked "), q.agentName),
    at: q.askedAt,
    options: one.options.map((o) => ({ label: stripRecommended(o.label), value: o.label, description: o.description || undefined, recommended: isRecommended(o.label) })),
    allowOwn: true,
    source: { kind: "question", question: q },
    contextKey: q.contextKey ?? null,
    own: one.question || "A question for you",
  };
}

/** What a waiting permission says, in plain words: the chat and what it wants to do ("Ship the reels fix · allow npm test?"). */
export function permissionTitle(c: ChatPermission): string {
  const what = c.permission === "bash" ? "run" : c.permission === "edit" ? "edit" : c.permission;
  const chat = c.chatTitle.trim() || "A chat";
  return c.target ? `${chat} · allow it to ${what} ${c.target}?` : `${chat} · waiting for your permission`;
}

/**
 * A question the card can't answer opens where it is answered. A question asked in one of the user's chats: that chat. A task's question: the chat that owns the task (`parentSessionID`),
 * where its card shows the answer form (the task's own session is read-only). A question in an agent's own conversation: that conversation. Else Manta's in the project.
 */
export function questionAction(q: TaskQuestion): OtherAction {
  const owner = q.owner;
  if (owner?.kind === "chat") {
    const sessionId = owner.parentSessionID || q.parentSessionID || q.sessionID;
    if (sessionId) return { kind: "session", sessionId };
  }
  if (owner?.kind === "agent-chat" && q.agentSlug) return { kind: "agent-chat", slug: q.agentSlug };
  if (q.parentSessionID && (q.jobId || q.rootJobId)) return { kind: "session", sessionId: q.parentSessionID };
  if (q.jobId) return { kind: "job", jobId: q.jobId };
  if (q.agentSlug) return { kind: "agent-chat", slug: q.agentSlug };
  return { kind: "project-chat", project: q.project };
}

/**
 * Home's Needs you, longest waiting first. `leadName` is who a tracker hold is asked by ("Manta"). The `others` are counted by the box and not answerable here.
 */
export function needCards(needs: NeedsYou | null | undefined, now: number, leadName: string): { decisions: Decision[]; others: OtherNeed[] } {
  const decisions: Decision[] = [];
  const others: OtherNeed[] = [];
  if (!needs) return { decisions, others };
  for (const w of needs.itemWaits ?? []) {
    const d = waitDecision(w, now, leadName);
    if (d) decisions.push(d);
    else others.push({ key: `wait:${w.waitId ?? w.itemId ?? w.reason}`, project: w.project, title: w.number != null ? `#${w.number} ${w.title}` : w.title, at: w.since, open: { kind: "project-chat", project: w.project } });
  }
  for (const q of needs.questions) {
    if (q.state !== "open") continue;
    const d = questionDecision(q, now);
    if (d) decisions.push(d);
    else others.push({ key: `question:${q.id}`, project: q.project, title: q.questions[0]?.question || "A question for you", at: q.askedAt, open: questionAction(q) });
  }
  for (const c of needs.chatQuestions ?? []) others.push({ key: `chat:${c.sessionId}:${c.id}`, project: null, title: c.question, at: c.askedAt, open: { kind: "session", sessionId: c.sessionId, fallbackSlug: c.slug } });
  // a chat waiting for a permission waits like a question does: a row that opens that chat, where its card has Allow / Deny
  for (const c of needs.chatPermissions ?? []) others.push({ key: `permission:${c.id}`, project: c.project, title: permissionTitle(c), at: c.askedAt, open: { kind: "session", sessionId: c.sessionId } });
  // a change the Architect proposes and a finished task's decision: counted by the box like the sidebar counts them (`decisionsOf`), one row each
  for (const c of needs.changes ?? []) others.push({ key: `change:${c.id}`, project: needs.changeProjects?.[c.id] ?? null, title: changeTodo(c), at: c.createdAt ?? 0, open: { kind: "team" } });
  for (const r of needs.reviews ?? []) if (r.endedBlocked === true) others.push({ key: `review:${r.jobId}`, project: r.project ?? null, title: `${r.name} needs your decision`, at: r.finishedAt ?? 0, open: { kind: "job", jobId: r.jobId } });
  const byAge = <T extends { at: number }>(list: T[]) => list.sort((a, b) => a.at - b.at);
  return { decisions: byAge(decisions), others: byAge(others) };
}

/** What a settled decision says: the bold start and the rest ("Answer sent · “Hide them”." / "Dismissed."). */
export type Settled = { lead: string; rest: string };

/** The row left after an answer was sent, and what it leads to. */
export function answeredRow(d: Decision, shown: string): Settled {
  const lead = `Answer sent · “${shown}”.`;
  if (d.source.kind === "wait") return { lead, rest: itemWaitNext(d.source.wait).answer };
  return { lead, rest: `${d.source.question.agentName} gets your answer and carries on.` };
}

export function dismissedRow(d: Decision): Settled {
  if (d.source.kind === "wait") return { lead: "Dismissed.", rest: itemWaitDismissed(d.source.wait).replace(/^Dismissed\.\s*/, "") };
  return { lead: "Dismissed.", rest: `The question from ${d.source.question.agentName} closes.` };
}

/** The box says the hold moved on (`STALE`): the card goes and the reason stays ("Already settled · it was answered on your phone."). */
export function settledRow(reason: string): Settled {
  const said = itemWaitSettled(reason).replace(/^Already settled:\s*/, "");
  return { lead: "Already settled", rest: `· ${said}` };
}
