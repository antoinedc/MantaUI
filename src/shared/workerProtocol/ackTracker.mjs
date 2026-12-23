// Coordinator side: apply each D-frame at most once, in seq order.

/**
 * @param {number} [lastApplied] highest seq already applied (restored from the coordinator's store)
 */
export function createAckTracker(lastApplied = 0) {
  let last = lastApplied;
  return {
    /**
     * `prev` is the seq of the frame the worker journalled just before this one. It is `seq - 1` unless compaction dropped frames in
     * between: those will never come, so a jump the worker declares is not a gap (R1 D2).
     * @returns {"apply"|"duplicate"|"gap"}  "apply" records the seq as applied.
     */
    offer(seq, prev = seq - 1) {
      if (!Number.isInteger(seq) || seq < 1) throw new TypeError(`ackTracker: bad seq ${seq}`);
      if (seq <= last) return "duplicate";
      if (prev <= last) {
        last = seq;
        return "apply";
      }
      return "gap";
    },
    /** Highest seq applied with nothing owed before it: the `ack` for every coordinator→worker frame. */
    ack() {
      return last;
    },
  };
}
