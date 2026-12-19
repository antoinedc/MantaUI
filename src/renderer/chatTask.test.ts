// Tasks an agent started from its own conversation (docs/superpowers/specs/2026-11-28-agent-chat-tasks.md §7,
// docs/screens/agents/chat-tasks-decisions.md §1): the pure view logic of their cards — which jobs they are, the words of each
// state (Fleet's words, never a second mapping), the model and branch lines, the result text without its server-written header,
// and what the user reads when the agent's call was refused (plain words; the agent's own sentence stays in the tooltip).
import { describe, expect, it } from "vitest";
import {
  cleanResultText,
  isChatTask,
  refusalOf,
} from "./chatTask";

const job = (over: Record<string, unknown> = {}) => ({ id: "j1", status: "running", ...over }) as never;

describe("isChatTask", () => {
  it("is a job started from an agent's conversation", () => {
    expect(isChatTask(job({ startedFrom: "agent-chat" }))).toBe(true);
    expect(isChatTask(job())).toBe(false);
    expect(isChatTask(job({ startedFrom: "mention" }))).toBe(false);
    expect(isChatTask(undefined)).toBe(false);
    expect(isChatTask(null)).toBe(false);
  });
});

describe("cleanResultText: the card hides the server's header lines, the chip already says it", () => {
  it("drops a leading status line and a leading Project: line; the rest is the result", () => {
    expect(cleanResultText('[background job "fix-it" done]\nProject: Ronda\n\nThe test passed.')).toBe("The test passed.");
    expect(cleanResultText("Project: Ronda\n\nThe test passed.")).toBe("The test passed.");
    expect(cleanResultText('[background job "fix-it" needs a decision]\nProject: Ronda\nBranch: a (2 files changed)\n\nBody')).toBe("Branch: a (2 files changed)\n\nBody");
  });
  it("drops the agent's own line and the commands-still-running facts that follow: the card shows neither", () => {
    const text = '[background job "fix-it" ended]\nProject: Ronda\nIts own line: draft sent to Ana for review\nStill running when it ended: `npm test` (started 12 min before it ended)\nBranch: a (2 files changed)\n\nBody';
    expect(cleanResultText(text)).toBe("Branch: a (2 files changed)\n\nBody");
    expect(cleanResultText('[background job "x" failed]\nCouldn\'t check for commands still running\n\nError: boom')).toBe("Error: boom");
  });
  it("leaves any other text alone, including a Project: line that is not first", () => {
    expect(cleanResultText("The test passed.\nProject: Ronda")).toBe("The test passed.\nProject: Ronda");
    expect(cleanResultText("")).toBe("");
    expect(cleanResultText(undefined)).toBe("");
  });
});

describe("the agent_start_task tool part", () => {
  const part = (state: Record<string, unknown>, tool = "agent_start_task") => ({ type: "tool", tool, callID: "c", state }) as never;
  it("refusalOf reads 'Not started: <error>' from a finished call, and nothing from a started one", () => {
    expect(refusalOf(part({ status: "completed", output: "Not started: Ronda has no folder on this box" }))).toBe("Ronda has no folder on this box");
    expect(refusalOf(part({ status: "completed", output: 'Started "Fix it" in Ronda (task j1, branch x). Its result will arrive as a later message; tell the user in one line which project you picked and stop.' }))).toBeNull();
    expect(refusalOf(part({ status: "running" }))).toBeNull();
    expect(refusalOf(part({ status: "error", error: "tool exploded" }))).toBe("tool exploded");
  });
});
