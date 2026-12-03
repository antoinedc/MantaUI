import { tool } from "@opencode-ai/plugin";
const z = tool.schema;
export const requestFields = () => ({
  source: z.object({ userMessageId: z.string(), start: z.number().int().min(0), end: z.number().int().min(1), quote: z.string() }).optional().describe("Tracked work: exact delivered human span from request_context; never guess the latest request."),
  requestId: z.string().optional().describe("Optional server-issued request ID from request_context; it must agree with source."),
  requestRevision: z.number().int().min(1).optional().describe("Numeric human ask revision from request_context."),
  stage: z.enum(["design", "develop", "review", "deploy", "verify"]).optional().describe("Tracked work must name its stage; review needs exact revision evidence."),
  inputEvidenceIds: z.array(z.string()).optional().describe("Server-issued scoped inputs from request_context, including the review/finding for a fix."),
  resumeOperationId: z.string().optional().describe("Resume only this existing server-issued operation with identical intent; unknown is not a new launch."),
});
const keys = ["source", "requestId", "requestRevision", "stage", "inputEvidenceIds", "resumeOperationId"];
export const requestArgs = (args: Record<string, unknown>) => Object.fromEntries(keys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
