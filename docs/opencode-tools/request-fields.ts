import { tool } from "@opencode-ai/plugin";
const z = tool.schema;
export const requestFields = () => ({
  source: z.object({ userMessageId: z.string(), start: z.number().int().min(0), end: z.number().int().min(1), quote: z.string() }).optional().describe("Optional: the human ask this work serves, as a span from request_context. Leave it out and the server attaches the work itself; never ask the user to restate an instruction."),
  requestId: z.string().optional().describe("Optional server-issued request ID from request_context."),
  requestRevision: z.number().int().min(1).optional().describe("Optional human ask revision from request_context; the latest is used when it moved on."),
  inputEvidenceIds: z.array(z.string()).optional().describe("Optional server-issued scoped inputs from request_context, such as a code version to start from, or an earlier report."),
  resumeOperationId: z.string().optional().describe("Retry this earlier operation of this conversation by its id (a launch refused because the box was full is retried as it was; an unconfirmed one is never started twice). The stored brief runs; a different agent, project or model is refused."),
});
const keys = ["source", "requestId", "requestRevision", "inputEvidenceIds", "resumeOperationId"];
export const requestArgs = (args: Record<string, unknown>) => Object.fromEntries(keys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
