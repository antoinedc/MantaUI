// One read at a time, with at most one trailing read (box saturation 2026-12-19, F2).
//
// `run()` starts `task` when none is running. While one runs, `run()` never starts another: it asks for ONE trailing run,
// which starts when the running one ends, and every caller that arrived meanwhile shares that trailing run's answer. A burst
// of N hints during a slow read therefore costs one read plus one trailing read, not N parallel reads (the loop this
// breaks: a slow box is asked more, so it answers slower still). The trailing run starts after the hint, so what the hint
// announced is never read back stale.

export function singleFlight<T>(task: () => Promise<T>): () => Promise<T> {
  let current: Promise<T> | null = null;
  let trailing: Promise<T> | null = null;
  const start = (): Promise<T> => {
    const p: Promise<T> = task().finally(() => {
      if (current === p) current = null;
    });
    current = p;
    return p;
  };
  return () => {
    if (!current) return start();
    if (!trailing) {
      trailing = current
        .then(
          () => undefined,
          () => undefined, // the running read's failure belongs to its own callers; the trailing read still runs
        )
        .then(() => {
          trailing = null;
          return start();
        });
    }
    return trailing;
  };
}
