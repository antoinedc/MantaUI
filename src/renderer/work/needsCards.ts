// What waits for the person, as Home's Needs you draws it (UI build plan row 2 and 6; round 5 §2, mockup `#needs`). Pure: the box's Needs-you read in, cards out.
//
// A DECISION is what the new card can answer in place: a question the work tracker holds (options, the recommended one, a typed answer), and a question a task asked
// (`form`: several questions or a multiple choice are drawn with the chat's own answer form). Everything else the box counts as waiting (a change the Architect proposes, a
// finished task's decision, a chat's pending question the box couldn't keep, a tracker hold the box can't take an answer for) stays what it is today and is answered on today's Needs you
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
  /** Several questions, or a multiple choice: drawn with the chat's own answer form (the options are the question's, not `options`). */
  form?: boolean;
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
  /** A tracker hold the card has no answer for: Manta's conversation in the project. */
  | { kind: "project-chat"; project: string | null }
  /** A task that ended needing a decision: the task's session. */
  | { kind: "job"; jobId: string }
  /** A chat's own window: a chat's pending question the box couldn't keep, a chat waiting for a permission. */
  | { kind: "session"; sessionId: string; /** when no window has the session (an agent's conversation that was closed): that agent's conversation */ fallbackSlug?: string };

/** Something waiting that the card can't answer; the row opens the place where it is answered. */
export type OtherNeed = { key: string; project: string | null; title: string; at: number; open: OtherAction };

export const stripRecommended = (label: string) => label.replace(/\s*\(Recommended\)\s*$/i, "");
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
  // a failure question covers several tasks: it names the first three and counts the rest; each option says what choosing it does
  const failure = w.reason === "failure" ? w.failure : undefined;
  const rest = failure ? failure.taskCount - failure.tasks.length : 0;
  const covered = failure ? failure.tasks.map((t) => (t.number != null ? `#${t.number} ${t.title}` : t.title)).join(", ") + (rest > 0 ? `, and ${rest} more` : "") : null;
  const itemTitle = w.number != null ? `#${w.number} ${w.title}` : w.title;
  return {
    key: `wait:${w.waitId}:${w.holdSeq}`,
    project: w.project,
    title,
    about: covered ?? (itemTitle && itemTitle !== title ? itemTitle : null),
    asked: askedLine(itemWaitAge(w, now), leadName),
    at: w.since,
    options: labels.map((label, i) => ({ label, value: values[i] ?? label, recommended: label === w.recommended, ...(failure?.effects[i] ? { description: failure.effects[i] } : {}) })),
    allowOwn: !w.choiceOnly,
    source: { kind: "wait", wait: w },
    contextKey: w.contextKey ?? null,
    own: w.text.trim() || title,
  };
}

/** The decision a task's question is. One question with one answer to pick (or typed) is the decision card's; several questions or a multiple choice are the chat's answer form (`form`). */
function questionDecision(q: TaskQuestion, now: number): Decision {
  const one = q.questions[0];
  const form = q.questions.length !== 1 || one.multiple === true;
  const title = one?.question || "A question for you";
  return {
    key: `question:${q.id}`,
    project: q.project,
    title,
    about: q.taskName ? `on “${q.taskName}”` : null,
    result: q.result?.text,
    asked: askedLine(updatedLabel(q.askedAt, now).replace(/^Updated /, "Asked "), q.agentName),
    at: q.askedAt,
    options: form ? [] : one.options.map((o) => ({ label: stripRecommended(o.label), value: o.label, description: o.description || undefined, recommended: isRecommended(o.label) })),
    form,
    allowOwn: true,
    source: { kind: "question", question: q },
    contextKey: q.contextKey ?? null,
    own: title,
  };
}

/** What a waiting permission says, in plain words: the chat and what it wants to do ("Ship the reels fix · allow npm test?"). */
export function permissionTitle(c: ChatPermission): string {
  const what = c.permission === "bash" ? "run" : c.permission === "edit" ? "edit" : c.permission;
  const chat = c.chatTitle.trim() || "A chat";
  return c.target ? `${chat} · allow it to ${what} ${c.target}?` : `${chat} · waiting for your permission`;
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
  for (const q of needs.questions) if (q.state === "open") decisions.push(questionDecision(q, now));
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
  if (d.source.kind === "wait" && d.source.wait.failure) {
    // what happens now is the chosen option's own sentence from the box; a typed answer has none
    const { failure } = d.source.wait;
    const option = d.options.find((o) => o.label === shown);
    const n = failure.taskCount;
    const paused = option?.value === "pause" ? `The ${n === 1 ? "routine is" : `${n} routines are`} paused. Turn ${n === 1 ? "it" : "them"} on again in Routines.` : null;
    // a risky answer ("Send the 4", "Run it again"): its sentence warns of the risk, which is no news once chosen
    const risky = option?.value === "send-rest" || (option?.value === "retry" && (failure.cause === "may-have-sent" || failure.cause === "check-failed"));
    if (risky) return { lead, rest: "Manta is acting on your answer." };
    return { lead, rest: paused ?? option?.description ?? "Manta picks the next step with your answer." };
  }
  if (d.source.kind === "wait") return { lead, rest: itemWaitNext(d.source.wait).answer };
  return { lead, rest: `${d.source.question.agentName} gets your answer and carries on.` };
}

export function dismissedRow(d: Decision): Settled {
  if (d.source.kind === "wait" && d.source.wait.failure) return { lead: "Dismissed.", rest: "Nothing is started again." };
  if (d.source.kind === "wait") return { lead: "Dismissed.", rest: itemWaitDismissed(d.source.wait).replace(/^Dismissed\.\s*/, "") };
  return { lead: "Dismissed.", rest: `The question from ${d.source.question.agentName} closes.` };
}

/** The box says the hold moved on (`STALE`): the card goes and the reason stays ("Already settled · it was answered on your phone."). */
export function settledRow(reason: string): Settled {
  const said = itemWaitSettled(reason).replace(/^Already settled:\s*/, "");
  return { lead: "Already settled", rest: `· ${said}` };
}
