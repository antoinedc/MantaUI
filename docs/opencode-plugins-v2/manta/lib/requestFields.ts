import { arr, obj, oneOf, str } from "./schema.ts";

export const requestFields = () => ({
  source: obj({ userMessageId: str(), start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 1 }, quote: str() }, ["userMessageId", "start", "end", "quote"], "Optional: the human ask this work serves, as a span from request_context. Leave it out and the server attaches the work itself; never ask the user to restate an instruction."),
  requestId: str("Optional server-issued request ID from request_context."),
  requestRevision: { type: "integer", minimum: 1, description: "Optional human ask revision from request_context; the latest is used when it moved on." },
  stage: oneOf(["design", "develop", "review", "deploy", "verify"], "Optional stage (default develop; review for a reviewer). A tracked review uses exact revision evidence when given."),
  inputEvidenceIds: arr(str(), "Optional server-issued scoped inputs from request_context, including the review/finding for a fix."),
  resumeOperationId: str("Resume only this existing server-issued operation with identical intent; unknown is not a new launch."),
});
export const requestOptional = ["source", "requestId", "requestRevision", "stage", "inputEvidenceIds", "resumeOperationId"];
export const requestArgs = (args: Record<string, unknown>) => Object.fromEntries(requestOptional.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
