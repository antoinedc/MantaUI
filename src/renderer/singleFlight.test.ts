import { describe, expect, it } from "vitest";
import { singleFlight } from "./singleFlight";

function pending() {
  const waiting: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];
  const task = () => new Promise<string>((resolve, reject) => waiting.push({ resolve, reject }));
  return { waiting, task };
}
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("singleFlight", () => {
  it("runs once for the first call and never starts a second while it runs", async () => {
    const { waiting, task } = pending();
    const run = singleFlight(task);
    const a = run();
    for (let i = 0; i < 20; i++) void run();
    await tick();
    expect(waiting).toHaveLength(1);
    waiting[0].resolve("first");
    expect(await a).toBe("first");
  });

  it("20 calls during a running read share ONE trailing read, started when the running one ends", async () => {
    const { waiting, task } = pending();
    const run = singleFlight(task);
    const first = run();
    const late = Array.from({ length: 20 }, () => run());
    waiting[0].resolve("first");
    await first;
    await tick();
    expect(waiting).toHaveLength(2);
    waiting[1].resolve("second");
    expect(await Promise.all(late)).toEqual(Array(20).fill("second"));
    await tick();
    expect(waiting).toHaveLength(2);
  });

  it("a call during the trailing read asks for another trailing read; a quiet period starts nothing", async () => {
    const { waiting, task } = pending();
    const run = singleFlight(task);
    const first = run();
    void run();
    waiting[0].resolve("1");
    await first;
    await tick();
    void run(); // during the trailing read
    waiting[1].resolve("2");
    await tick();
    expect(waiting).toHaveLength(3);
    waiting[2].resolve("3");
    await tick();
    expect(waiting).toHaveLength(3);
    const next = run(); // nothing running: starts at once
    expect(waiting).toHaveLength(4);
    waiting[3].resolve("4");
    expect(await next).toBe("4");
  });

  it("a failing read rejects its own callers and the trailing read still runs", async () => {
    const { waiting, task } = pending();
    const run = singleFlight(task);
    const first = run();
    const trailing = run();
    waiting[0].reject(new Error("busy"));
    await expect(first).rejects.toThrow("busy");
    await tick();
    expect(waiting).toHaveLength(2);
    waiting[1].resolve("ok");
    expect(await trailing).toBe("ok");
  });
});
