// What Home's Needs you draws (UI build plan A1.3 in part, A1.2): the decisions the card can answer, the rest as rows, longest waiting first, and the words of each outcome.

import { describe, expect, it } from "vitest";
import type { AgentChange } from "../../shared/types";
import { answeredRow, askedLine, dismissedRow, needCards, settledRow } from "./needsCards";
import { HOUR, NOW, needsData, question, wait } from "./homeFixtures";

describe("askedLine", () => {
  it("puts who asked right after when, ahead of what the re-checks say", () => {
    expect(askedLine("Asked 2 days ago", "tech lead")).toBe("Asked 2 days ago by tech lead");
    expect(askedLine("Asked 2 days ago · still relevant, checked 2 hours ago", "Manta")).toBe("Asked 2 days ago by Manta · still relevant, checked 2 hours ago");
    expect(askedLine("Asked 2 days ago", "")).toBe("Asked 2 days ago");
  });
});

describe("needCards: a tracker hold the box takes an answer for", () => {
  it("is a decision: the question asked, every option, the recommended one marked, who asked and when", () => {
    const { decisions, others } = needCards(needsData({ itemWaits: [wait()] }), NOW, "Manta");
    expect(others).toEqual([]);
    expect(decisions).toHaveLength(1);
    const d = decisions[0];
    expect(d.title).toBe("Reels from other accounts show on a place page. What should happen before outside testers join?");
    expect(d.asked).toBe("Asked 2 days ago by Manta");
    expect(d.options.map((o) => [o.label, o.value, o.recommended])).toEqual([
      ["Add a “Report reel” button", "Add a “Report reel” button", true],
      ["Hide other accounts' reels", "Hide other accounts' reels", false],
    ]);
    expect(d.allowOwn).toBe(true);
    expect(d.about).toBe("#13 Reel takedown work");
  });
  it("sends the option's value where it differs from its label, and offers no typed answer for a choice only", () => {
    const d = needCards(needsData({ itemWaits: [wait({ options: ["Ronda", "Envie"], optionValues: ["ronda-1", "envie-2"], recommended: undefined, choiceOnly: true })] }), NOW, "Manta").decisions[0];
    expect(d.options.map((o) => o.value)).toEqual(["ronda-1", "envie-2"]);
    expect(d.options.some((o) => o.recommended)).toBe(false);
    expect(d.allowOwn).toBe(false);
  });
  it("is a row, not a card, on a box that sends none of what an inline answer needs", () => {
    const old = wait({ waitId: undefined, holdSeq: undefined, next: undefined });
    const { decisions, others } = needCards(needsData({ itemWaits: [old] }), NOW, "Manta");
    expect(decisions).toEqual([]);
    expect(others.map((o) => o.title)).toEqual(["#13 Reel takedown work"]);
  });
});

describe("needCards: a task's question", () => {
  it("is a decision when it is one question with one answer; the '(Recommended)' suffix marks it and stays on the value (the wire key)", () => {
    const d = needCards(needsData({ questions: [question()] }), NOW, "Manta").decisions[0];
    expect(d.asked).toBe("Asked 2 days ago by tech lead");
    expect(d.options.map((o) => [o.label, o.value, o.recommended, o.description])).toEqual([
      ["Turn it on", "Turn it on (Recommended)", true, "Goes live with the next deploy."],
      ["Not yet", "Not yet", false, "Stays built but off."],
    ]);
  });
  it("several questions, or a multiple choice, are a row (today's Needs you page answers them); one already answered is not listed", () => {
    const two = question({ id: "sq_2", questions: [...question().questions, ...question().questions] });
    const multi = question({ id: "sq_3", questions: [{ ...question().questions[0], multiple: true }] });
    const answered = question({ id: "sq_4", state: "answered" });
    const { decisions, others } = needCards(needsData({ questions: [two, multi, answered] }), NOW, "Manta");
    expect(decisions).toEqual([]);
    expect(others.map((o) => o.key)).toEqual(["question:sq_2", "question:sq_3"]);
  });
});

describe("needCards: where a question the card can't answer opens (questionAction)", () => {
  const twoParts = (over: Parameters<typeof question>[0] = {}) => question({ questions: [...question().questions, ...question().questions], ...over });
  const actionOf = (q: ReturnType<typeof question>) => needCards(needsData({ questions: [q] }), NOW, "Manta").others[0].open;

  it("a task's question with several parts opens the chat that owns the task, where its card shows the answer form (not the task's own session)", () => {
    expect(actionOf(twoParts({ id: "sq_a", jobId: "job_1", rootJobId: "root_1", parentSessionID: "ses_parent" }))).toEqual({ kind: "session", sessionId: "ses_parent" });
  });
  it("a task's multiple choice does too", () => {
    const multi = question({ id: "sq_b", jobId: "job_2", rootJobId: "root_2", parentSessionID: "ses_parent2", questions: [{ ...question().questions[0], multiple: true }] });
    expect(actionOf(multi)).toEqual({ kind: "session", sessionId: "ses_parent2" });
  });
  it("a question asked in one of the user's own chats opens that chat, not Manta's conversation in the project", () => {
    const own = twoParts({ id: "sq_c", agentSlug: null, owner: { kind: "chat" }, sessionID: "ses_asker", parentSessionID: "ses_mine" });
    expect(actionOf(own)).toEqual({ kind: "session", sessionId: "ses_mine" });
    expect(actionOf(twoParts({ id: "sq_d", agentSlug: null, owner: { kind: "chat" }, sessionID: "ses_asker", parentSessionID: "" }))).toEqual({ kind: "session", sessionId: "ses_asker" });
  });
  it("a question in an agent's own conversation opens that conversation", () => {
    expect(actionOf(twoParts({ id: "sq_e", owner: { kind: "agent-chat", agentSlug: "tech-lead" } }))).toEqual({ kind: "agent-chat", slug: "tech-lead" });
  });
  it("with nothing to say where it was asked, it opens Manta's conversation in the project", () => {
    expect(actionOf(twoParts({ id: "sq_f", agentSlug: null, parentSessionID: "" }))).toEqual({ kind: "project-chat", project: "envie" });
  });
});

describe("needCards: what the box counts as waiting and the card can't answer is still there", () => {
  it("a change the Architect proposes, a finished task's decision and a question in an agent's own conversation are one row each", () => {
    const change = { id: "chg_1", kind: "update", agentName: "Dev", origin: { kind: "job", jobId: "j" }, createdAt: NOW - HOUR } as unknown as AgentChange;
    const needs = needsData({
      changes: [change],
      changeProjects: { chg_1: "envie" },
      reviews: [{ jobId: "job_9", name: "Release 0.9.14", agentSlug: "dev", project: "envie", finishedAt: NOW - 3 * HOUR, endedBlocked: true }, { jobId: "job_10", name: "Quiet review", agentSlug: "dev", project: null, finishedAt: NOW, endedBlocked: false }] as never,
      chatQuestions: [{ id: "q1", sessionId: "ses_a", slug: "dev", agentName: "Dev", question: "Which branch?", options: [], askedAt: NOW - 5 * HOUR }] as never,
    });
    const { others } = needCards(needs, NOW, "Manta");
    expect(others.map((o) => [o.key, o.project])).toEqual([["chat:ses_a:q1", null], ["review:job_9", "envie"], ["change:chg_1", "envie"]]);
    expect(others.find((o) => o.key === "review:job_9")!.title).toBe("Release 0.9.14 needs your decision");
  });
});

describe("needCards: a chat waiting for a permission", () => {
  const perm = { id: "per_1", sessionId: "ses_wait", project: "envie", chatTitle: "Ship the reels fix", permission: "bash", target: "npm test", askedAt: NOW - 3 * HOUR };

  it("is a row of its project that opens that chat, and says what it asks", () => {
    const { decisions, others } = needCards(needsData({ chatPermissions: [perm] }), NOW, "Manta");
    expect(decisions).toEqual([]);
    expect(others).toEqual([{ key: "permission:per_1", project: "envie", title: "Ship the reels fix · allow it to run npm test?", at: NOW - 3 * HOUR, open: { kind: "session", sessionId: "ses_wait" } }]);
  });
  it("a chat of no project is a row with no project; with nothing named it says it is waiting", () => {
    const { others } = needCards(needsData({ chatPermissions: [{ ...perm, project: null, chatTitle: "", target: "" }] }), NOW, "Manta");
    expect(others[0].project).toBeNull();
    expect(others[0].title).toBe("A chat · waiting for your permission");
  });
  it("a question in a chat's own conversation opens that session, falling back to the agent's conversation", () => {
    const { others } = needCards(needsData({ chatQuestions: [{ id: "q1", sessionId: "ses_a", slug: "dev", agentName: "Dev", question: "Which branch?", options: [], askedAt: NOW }] as never }), NOW, "Manta");
    expect(others[0].open).toEqual({ kind: "session", sessionId: "ses_a", fallbackSlug: "dev" });
  });
});

describe("order and nothing", () => {
  it("lists the decisions longest waiting first", () => {
    const needs = needsData({ itemWaits: [wait({ waitId: "itm_2", since: NOW - HOUR, number: 2 })], questions: [question({ askedAt: NOW - 5 * HOUR })] });
    expect(needCards(needs, NOW, "Manta").decisions.map((d) => d.at)).toEqual([NOW - 5 * HOUR, NOW - HOUR]);
  });
  it("A1.2 returns nothing for no read and for nothing waiting", () => {
    expect(needCards(null, NOW, "Manta")).toEqual({ decisions: [], others: [] });
    expect(needCards(needsData(), NOW, "Manta")).toEqual({ decisions: [], others: [] });
  });
});

describe("the rows a press leaves", () => {
  const d = needCards(needsData({ itemWaits: [wait()] }), NOW, "Manta").decisions[0];
  it("an answer says what was sent and what it leads to", () => {
    expect(answeredRow(d, "Hide them")).toEqual({ lead: "Answer sent · “Hide them”.", rest: "Dev picks this up again with your answer." });
  });
  it("a dismissal says what it leads to", () => {
    expect(dismissedRow(d).lead).toBe("Dismissed.");
    expect(dismissedRow(d).rest).toBe("Dev’s step continues without this question.");
  });
  it("a question settled elsewhere keeps the box's reason", () => {
    expect(settledRow("It was answered on your phone")).toEqual({ lead: "Already settled", rest: "· it was answered on your phone." });
  });
  it("a task question's answer goes to the agent that asked", () => {
    const q = needCards(needsData({ questions: [question()] }), NOW, "Manta").decisions[0];
    expect(answeredRow(q, "Turn it on").rest).toBe("tech lead gets your answer and carries on.");
    expect(dismissedRow(q).rest).toBe("The question from tech lead closes.");
  });
});
