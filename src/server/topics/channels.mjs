// channels.mjs — the `topics:*` RPC channels (contract §2). Class-1 errors: a failure is logged on the box and the caller gets one safe sentence, never a
// path or an errno. An unplaced session answers `{ supported: false }` (not an error); with no engine wired (tests, an older box) every read answers that.
const READ_FAILED = "Couldn't read the topics just now.";

/** @param {ReturnType<import("./engine.mjs").createTopicsLive>|null} engine */
export function buildTopicChannels(engine) {
  const guarded = (name, fn, whenOff) => async (input) => {
    if (!engine) return whenOff;
    try {
      return await fn(input ?? {});
    } catch (e) {
      if (e?.safe) throw e;
      console.warn(`[topics] ${name} failed:`, e?.message ?? e);
      throw Object.assign(new Error(READ_FAILED), { rpcStatus: 500 });
    }
  };
  return {
    "topics:thread": guarded("thread", (i) => engine.thread(i), { supported: false }),
    "topics:list": guarded("list", (i) => engine.list(i), { supported: false }),
    "topics:membership": guarded("membership", (i) => engine.membership(i), { supported: false }),
    "topics:move": guarded("move", (i) => engine.move(i), { ok: false, error: "Topics aren't available on this box yet." }),
    "topics:undo-move": guarded("undo-move", (i) => engine.undoMove(i), { ok: false, error: "Topics aren't available on this box yet." }),
    "topics:seen": guarded("seen", (i) => engine.seen(i), { ok: true }),
  };
}
