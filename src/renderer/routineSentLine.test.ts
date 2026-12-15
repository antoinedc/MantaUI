import { describe, expect, it } from "vitest";
import { handedTo, sentLine } from "./routineSentLine";
import type { SentEntry } from "../shared/routines";

const entry = (over: Partial<SentEntry> = {}): SentEntry => ({
  via: "auto",
  at: 1,
  sessionId: "ses_chat",
  chatName: "Envie",
  messageId: "msg_1",
  delivery: "delivered",
  next: [],
  replied: false,
  ...over,
});
const task = (agent: string | null, jobId = `job_${agent}`) => ({ jobId, agent, title: "t", status: "running" });

describe("sentLine — what became of the report (spec §6.3)", () => {
  it("AC-9: handed to an agent", () => {
    expect(sentLine({ sent: [entry({ next: [task("dev")], replied: true })] })).toEqual({
      text: "Sent to the Envie chat · Manta handed it to @dev",
      failed: false,
      target: { sessionId: "ses_chat", messageId: "msg_1" },
    });
  });
  it("AC-9: several agents, each once; work no agent took is a background task", () => {
    expect(handedTo([task("dev"), task("reviewer"), task("dev", "j2")])).toBe("@dev and @reviewer");
    expect(handedTo([task("dev"), task("reviewer"), task("qa")])).toBe("@dev, @reviewer and @qa");
    expect(handedTo([task(null)])).toBe("a background task");
    expect(handedTo([task(null), task(null, "j2")])).toBe("2 background tasks");
    expect(handedTo([task("dev"), task(null)])).toBe("@dev and a background task");
  });
  it("AC-9: only a reply", () => {
    expect(sentLine({ sent: [entry({ replied: true })] })?.text).toBe("Sent to the Envie chat · Manta replied");
  });
  it("delivered and nothing yet: waiting; not delivered yet: on its way", () => {
    expect(sentLine({ sent: [entry()] })?.text).toBe("Sent to the Envie chat · waiting for Manta");
    expect(sentLine({ sent: [entry({ delivery: "pending" })] })?.text).toBe("Sent to the Envie chat · on its way");
  });
  it("a chat that can never be reached is a problem", () => {
    const v = sentLine({ sent: [entry({ delivery: "abandoned" })] });
    expect(v).toMatchObject({ text: "Couldn't reach the Envie chat", failed: true });
  });
  it("the newest entry is shown, the rest counted", () => {
    const v = sentLine({ sent: [entry({ messageId: "msg_1" }), entry({ via: "composer", messageId: "msg_2", replied: true })] });
    expect(v?.text).toBe("Sent to the Envie chat · Manta replied · 1 earlier");
    expect(v?.target?.messageId).toBe("msg_2");
  });
  it("nothing sent: an all-clear run shows no line; a findings run whose problems were all open says so", () => {
    expect(sentLine({ sent: [] })).toBeNull();
    expect(sentLine({})).toBeNull();
    expect(sentLine({ sent: [], alreadyOpen: 2 })).toEqual({ text: "Already sent · still open", failed: false, target: null });
  });
});
