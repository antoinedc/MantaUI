// attachReasons.mjs — why a launch was attached to the request it was (store.attachTarget's `why`, kept on the launch's durable dispatch record as
// `attachedBy`). The reason is a fact about THAT launch and never changes afterwards, unlike a request's own flags (a classification clears `implicit`
// without saying which launches belonged to the message).
export const ATTACH_WHY = Object.freeze({
  source: "the caller's source",
  latestRevision: "the latest revision of the caller's request",
  callerRequest: "the caller's request",
  projectAsk: "the most recent request about that project",
  recentAsk: "the most recent human ask",
  implicitLatest: "the implicit request of the latest human message",
  implicitNew: "an implicit request from the latest human message",
});

/** The reasons where the CALLER named the message or the request. Every other reason is the intake's guess ("the latest ask"): the request's message can be another ask than the one the work ran for. */
export const CALLER_NAMED_ATTACH = Object.freeze(new Set([ATTACH_WHY.source, ATTACH_WHY.latestRevision, ATTACH_WHY.callerRequest]));
