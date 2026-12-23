// Effect gate for `tool.call` (an agent's Manta tool, run by the coordinator on the worker's behalf). A worker that lost the answer asks
// again with the same `callId`; the effect must not happen twice.
//
//   unknown ─begin→ started (stored BEFORE the effect) ─finish→ done (answer stored; every repeat gets the same answer)
//   started, and the coordinator restarted in between → nobody knows whether the effect happened: a read is run again, anything else
//   is answered `outcome_unknown`, which the agent reads before its next step.
//
// `what` (method and path) catches a call id used for two requests: the second would get the first one's answer.
//
// Pure: `row` is what the store holds for this callId (null = never seen).

/** @returns {{ do: "run", row: object } | { do: "answer", response: object } | { do: "wait" }} */
export function admitCall(row, { callId, convId, what, readOnly, live, now }) {
  if (!row) return { do: "run", row: { callId, convId, what, status: "started", readOnly: !!readOnly, at: now, response: null } };
  if (row.convId !== convId) return { do: "answer", response: { error: "denied", message: "this call id belongs to another conversation" } };
  if (row.what !== what) return { do: "answer", response: { error: "denied", message: "this call id was used for another request" } };
  if (row.status === "done") return { do: "answer", response: row.response };
  if (live) return { do: "wait" }; // the first copy is still running in this process: the repeat gets its answer
  if (row.readOnly) return { do: "run", row: { ...row, at: now } };
  return { do: "answer", response: { error: "outcome_unknown", message: "Manta restarted while this was running: check whether it took effect before doing it again" } };
}

export const finishCall = (row, response) => ({ ...row, status: "done", response });
