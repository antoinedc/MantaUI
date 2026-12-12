import { arr, obj, str } from "./schema.ts";

export const requestFields = () => ({
  source: obj({ userMessageId: str(), start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 1 }, quote: str() }, ["userMessageId", "start", "end", "quote"], "Optional: the human ask this work serves, as a span from request_context. Leave it out and the server attaches the work itself; never ask the user to restate an instruction."),
  requestId: str("Optional server-issued request ID from request_context."),
  requestRevision: { type: "integer", minimum: 1, description: "Optional human ask revision from request_context; the latest is used when it moved on." },
  inputEvidenceIds: arr(str(), "Optional server-issued scoped inputs from request_context, such as a code version to start from, or an earlier report."),
  resumeOperationId: str("Retry this earlier operation of this conversation by its id (a launch refused because the box was full is retried as it was; an unconfirmed one is never started twice). The stored brief runs; a different agent, project or model is refused."),
});
export const requestOptional = ["source", "requestId", "requestRevision", "inputEvidenceIds", "resumeOperationId"];
export const requestArgs = (args: Record<string, unknown>) => Object.fromEntries(requestOptional.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
