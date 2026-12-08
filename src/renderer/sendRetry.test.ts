import { describe, expect, it } from "vitest";
import { isTransientSendError, sendWithRetry, transientSendFailureCopy, SEND_RETRY_DELAYS_MS } from "./sendRetry";

describe("isTransientSendError", () => {
  it.each([
    ["read ECONNRESET"],
    ["connect ETIMEDOUT 10.0.0.1:443"],
    ["socket hang up"],
    ["HTTP 502"],
    ["HTTP 503"],
    ["HTTP 504"],
    ["opencode sendPrompt 503: upstream unavailable"],
    ["opencode sendPrompt 504: "],
    ["Failed to fetch"],
  ])("%s is transient", (message) => {
    expect(isTransientSendError(new Error(message))).toBe(true);
  });

  it.each([
    ["Permission denied"],
    ["HTTP 400"],
    ["HTTP 401"],
    ["opencode sendPrompt 404: session not found"],
    ["opencode sendPrompt 500: boom"],
    ["box unreachable"],
    ["session ses_5031 not found"],
  ])("%s is not transient", (message) => {
    expect(isTransientSendError(new Error(message))).toBe(false);
  });

  it("a gateway status counts whatever the body said; a refusal status does not", () => {
    for (const status of [502, 503, 504]) expect(isTransientSendError(Object.assign(new Error("upstream unavailable"), { status }))).toBe(true);
    expect(isTransientSendError(Object.assign(new Error("upstream unavailable"), { status: 400 }))).toBe(false);
  });

  it("the attempt's own deadline (a TimeoutError) and a reply lost mid-read are transient", () => {
    expect(isTransientSendError(new DOMException("The operation timed out.", "TimeoutError"))).toBe(true);
    expect(isTransientSendError(new Error("connection lost while reading the reply: terminated"))).toBe(true);
  });

  it("is not transient for a non-error value with no message", () => {
    expect(isTransientSendError(undefined)).toBe(false);
  });
});

describe("transientSendFailureCopy", () => {
  it("names the reason, says it may have been sent, and points at the restored text", () => {
    expect(transientSendFailureCopy(new Error("read ECONNRESET"), true)).toBe(
      "Couldn't confirm it was sent (read ECONNRESET). It's back in the composer — check the transcript before sending it again.",
    );
  });

  it("does not claim the text is back when it could not be put back", () => {
    expect(transientSendFailureCopy(new Error("socket hang up"), false)).toBe("Couldn't confirm it was sent (socket hang up).");
  });

  it("is null for a failure that is not transient", () => {
    expect(transientSendFailureCopy(new Error("Permission denied"), true)).toBeNull();
  });
});

describe("sendWithRetry", () => {
  const noWait = async () => {};

  it("tries about 3 times over ~10 s by default", () => {
    expect(SEND_RETRY_DELAYS_MS).toHaveLength(2);
    const total = SEND_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(7000);
    expect(total).toBeLessThanOrEqual(10_000);
  });

  it("returns the first result without waiting when nothing fails", async () => {
    let calls = 0;
    const slept: number[] = [];
    const out = await sendWithRetry(async () => { calls += 1; return "ok"; }, { sleep: async (ms) => { slept.push(ms); } });
    expect([out, calls, slept]).toEqual(["ok", 1, []]);
  });

  it("a reset then success: attempts twice, returns the success, waited the first backoff once", async () => {
    let calls = 0;
    const slept: number[] = [];
    const out = await sendWithRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("read ECONNRESET");
        return "ok";
      },
      { sleep: async (ms) => { slept.push(ms); } },
    );
    expect(out).toBe("ok");
    expect(calls).toBe(2);
    expect(slept).toEqual([SEND_RETRY_DELAYS_MS[0]]);
  });

  it("a persistent transient failure is tried 3 times, then the LAST error is thrown", async () => {
    let calls = 0;
    await expect(
      sendWithRetry(async () => { calls += 1; throw new Error(`read ECONNRESET #${calls}`); }, { sleep: noWait }),
    ).rejects.toThrow("read ECONNRESET #3");
    expect(calls).toBe(3);
  });

  it("a non-transient failure is thrown at once, never retried", async () => {
    let calls = 0;
    await expect(
      sendWithRetry(async () => { calls += 1; throw new Error("Permission denied"); }, { sleep: noWait }),
    ).rejects.toThrow("Permission denied");
    expect(calls).toBe(1);
  });

  it("a transient failure followed by a definite refusal stops at the refusal", async () => {
    let calls = 0;
    await expect(
      sendWithRetry(
        async () => {
          calls += 1;
          throw new Error(calls === 1 ? "socket hang up" : "opencode sendPrompt 404: gone");
        },
        { sleep: noWait },
      ),
    ).rejects.toThrow("404");
    expect(calls).toBe(2);
  });
});
