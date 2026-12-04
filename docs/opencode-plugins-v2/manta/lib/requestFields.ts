import { arr, obj, oneOf, str } from "./schema.ts";

export const requestFields = () => ({
  source: obj({ userMessageId: str(), start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 1 }, quote: str() }, ["userMessageId", "start", "end", "quote"], "Tracked work: exact delivered human span from request_context; never guess the latest request."),
  requestId: str("Optional server-issued request ID from request_context; it must agree with source."),
  requestRevision: { type: "integer", minimum: 1, description: "Numeric human ask revision from request_context." },
  stage: oneOf(["design", "develop", "review", "deploy", "verify"], "Tracked work must name its stage; review needs exact revision evidence."),
  inputEvidenceIds: arr(str(), "Server-issued scoped inputs from request_context, including the review/finding for a fix."),
  resumeOperationId: str("Resume only this existing server-issued operation with identical intent; unknown is not a new launch."),
});
export const requestOptional = ["source", "requestId", "requestRevision", "stage", "inputEvidenceIds", "resumeOperationId"];
export const requestArgs = (args: Record<string, unknown>) => Object.fromEntries(requestOptional.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
