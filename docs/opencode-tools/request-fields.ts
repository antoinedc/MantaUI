import { tool } from "@opencode-ai/plugin";
const z = tool.schema;
export const requestFields = () => ({
  source: z.object({ userMessageId: z.string(), start: z.number().int().min(0), end: z.number().int().min(1), quote: z.string() }).optional().describe("Optional: the human ask this work serves, as a span from request_context. Leave it out and the server attaches the work itself; never ask the user to restate an instruction."),
  requestId: z.string().optional().describe("Optional server-issued request ID from request_context."),
  requestRevision: z.number().int().min(1).optional().describe("Optional human ask revision from request_context; the latest is used when it moved on."),
  stage: z.enum(["design", "develop", "review", "deploy", "verify"]).optional().describe("Optional stage (default develop; review for a reviewer). A tracked review uses exact revision evidence when given."),
  inputEvidenceIds: z.array(z.string()).optional().describe("Optional server-issued scoped inputs from request_context, including the review/finding for a fix."),
  resumeOperationId: z.string().optional().describe("Resume only this existing server-issued operation with identical intent; unknown is not a new launch."),
});
const keys = ["source", "requestId", "requestRevision", "stage", "inputEvidenceIds", "resumeOperationId"];
export const requestArgs = (args: Record<string, unknown>) => Object.fromEntries(keys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
