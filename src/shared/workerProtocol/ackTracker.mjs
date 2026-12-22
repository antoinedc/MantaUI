// Coordinator side: apply each D-frame at most once, in seq order.

/**
 * @param {number} [lastApplied] highest seq already applied (restored from the coordinator's store)
 */
export function createAckTracker(lastApplied = 0) {
  let last = lastApplied;
  return {
    /** @returns {"apply"|"duplicate"|"gap"}  "apply" records the seq as applied. */
    offer(seq) {
      if (!Number.isInteger(seq) || seq < 1) throw new TypeError(`ackTracker: bad seq ${seq}`);
      if (seq <= last) return "duplicate";
      if (seq === last + 1) {
        last = seq;
        return "apply";
      }
      return "gap";
    },
    /** Highest contiguous seq applied: the `ack` for every coordinator→worker frame. */
    ack() {
      return last;
    },
  };
}
