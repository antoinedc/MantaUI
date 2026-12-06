// Shared test doubles for the background model runner suites (backgroundModelRunner.test.mjs, backgroundModelRunner.failover.test.mjs,
// projectActions.test.mjs): hermetic, no fs.

export const allow = async () => ({ ok: true });

// An in-memory `{ load, save }` store (the runner's active set).
export function fakeStore(initial = {}) {
  let payload = { ...initial };
  return {
    async load() {
      return payload;
    },
    async save(p) {
      payload = p;
    },
    peek() {
      return payload;
    },
  };
}

export const fakeEngineState = fakeStore;
