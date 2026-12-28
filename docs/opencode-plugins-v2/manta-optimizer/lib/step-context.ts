// How full each session's context is, as of its latest finished step, read from the plugin event stream: the server's
// policy is cached for a minute, far too long for a long turn. One reader per folder; the readings are process-wide.
// Fails open: with no stream there are no readings and the policy's own number is used.

export interface StepReading {
  tokens: number;
  at: number;
}

const MAX_TRACKED = 512;
const EVENT_TYPES = ["session.step.ended", "session.compaction.ended", "session.deleted"];

export function watchSteps(ctx: any, now: () => number = () => Date.now()): (sessionID: string) => StepReading | null {
  const g = globalThis as any;
  const readings: Map<string, StepReading> = (g[Symbol.for("manta.optimizer.step-readings")] ??= new Map());
  // OpenCode gives a plugin no dispose hook: a folder booted again ends the reader of its earlier boot.
  const readers: Map<string, () => void> = (g[Symbol.for("manta.optimizer.step-readers")] ??= new Map());
  const latest = (sessionID: string) => readings.get(sessionID) ?? null;
  const subscribe = ctx?.event?.subscribe;
  if (typeof subscribe !== "function") return latest;
  let stopped = false;
  let iterator: any;
  const folder = String(ctx?.location?.directory ?? "");
  readers.get(folder)?.();
  const stop = () => {
    stopped = true;
    void Promise.resolve(iterator?.return?.()).catch(() => {});
  };
  readers.set(folder, stop);
  void (async () => {
    try {
      const stream = await subscribe.call(ctx.event, { types: EVENT_TYPES });
      iterator = (stream[Symbol.asyncIterator] ?? stream[Symbol.iterator]).call(stream);
      while (!stopped) {
        const next = await iterator.next();
        if (stopped || next.done) break;
        const sessionID = next.value?.data?.sessionID;
        if (typeof sessionID !== "string") continue;
        readings.delete(sessionID); // re-inserted below: oldest-first eviction
        const t = next.value.type === "session.step.ended" ? next.value.data.tokens : null;
        const tokens = (t?.input ?? 0) + (t?.cache?.read ?? 0) + (t?.cache?.write ?? 0);
        if (tokens > 0) readings.set(sessionID, { tokens, at: now() });
        if (readings.size > MAX_TRACKED) readings.delete(readings.keys().next().value as string);
      }
    } catch {
      /* stream unavailable */
    }
    if (readers.get(folder) === stop) readers.delete(folder);
    if (readers.size === 0) readings.clear(); // nobody keeps them current any more
  })();
  return latest;
}
