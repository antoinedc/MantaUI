import { describe, expect, it } from "vitest";
import { RequestReadFence, currentAnswer } from "./readFence";
import type { RequestRow } from "./contracts";
import { uncertainChatSendCopy } from "../chatUtils";

describe("shared request read fence", () => {
  it("does not claim a prompt was unsent when the connection lost its acknowledgement", () => {
    expect(uncertainChatSendCopy(new TypeError("Failed to fetch"))).toBe("Couldn't confirm this was sent — check pending messages");
    expect(uncertainChatSendCopy(new DOMException("deadline", "TimeoutError"))).toBe("Couldn't confirm this was sent — check pending messages");
    expect(uncertainChatSendCopy(new Error("Permission denied"))).toBeNull();
  });
  it("rejects prior-connection responses and lower projection watermarks across surfaces", () => {
    const fence = new RequestReadFence();
    expect(fence.accept(0, 7)).toBe(true);
    expect(fence.accept(0, 6)).toBe(false);
    fence.reconnect();
    expect(fence.accept(0, 8)).toBe(false);
    expect(fence.accept(1, 7)).toBe(true);
    const row = { request: { projectSlug: "one", requestId: "same-id" }, recordRevision: 4, delivery: { order: 6 } } as RequestRow;
    expect(fence.acceptRows([row])).toBe(true);
    expect(fence.acceptRows([{ ...row, recordRevision: 3 }])).toBe(false);
    expect(fence.acceptRows([{ ...row, delivery: { ...row.delivery!, order: 5 } }])).toBe(false);
    expect(fence.acceptRows([{ ...row, request: { projectSlug: "two", requestId: "same-id" }, recordRevision: 1 }])).toBe(true);
  });
  it("never offers an older artifact while the revised ask is pending", () => {
    const row = { requestRevision: 2, currentAnswer: { requestRevision: 1, finding: "Old answer" } } as RequestRow;
    expect(currentAnswer(row)).toBeNull();
    expect(currentAnswer({ ...row, requestRevision: 1 })?.finding).toBe("Old answer");
  });
});
