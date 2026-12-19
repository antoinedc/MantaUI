// A fake clock for tests of timer-driven engines: timers run, in order, when the test advances time.

export function fakeClock(start = 1_800_000_000_000) {
  let t = start;
  let n = 0;
  const timers = new Map();
  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    now: () => t,
    setTimeoutFn: (fn, ms) => {
      const id = ++n;
      timers.set(id, { at: t + ms, fn });
      return { id, unref() {} };
    },
    clearTimeoutFn: (h) => timers.delete(h?.id),
    async advance(ms) {
      const to = t + ms;
      for (;;) {
        await flush();
        const due = [...timers].filter(([, x]) => x.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].fn();
      }
      t = to;
      await flush();
    },
  };
}

