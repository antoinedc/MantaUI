import { call } from "../lib/server.ts";
import { arr, input, obj, oneOf, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

export const tools: ToolDef[] = [
  {
    name: "request_context",
    description: "Read fresh scoped human source spans, request revisions, attempts and durable evidence. Optional before a dispatch: the server attaches work to a request itself and never holds a launch for tracking. Follow nextCursor with cursor until exhausted; partial means omitted, not absent. A stale cursor requires restarting from the first page. Use only issued IDs. A bound child sees only its own inputs. This read does not launch or authorize work.",
    input: input({ cursor: str("The nextCursor from the preceding scoped context page; omit for a fresh read.") }, ["cursor"]),
    async execute(args, context) {
      return JSON.stringify(await call("GET", `/api/requests/context?${new URLSearchParams({ sessionID: context.sessionID, messageID: context.messageID ?? "", callID: context.callID ?? "", ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}) })}`));
    },
  },
  {
    name: "request_observe",
    description: "Nominate a review, finding, or existing trusted fixture run for your bound attempt. Review names the exact revision and explicit resolved C1 finding IDs learned from request_context (empty array for none). Server checks provenance and final clean tree; a nomination is not delivery proof. This never builds, deploys or grants permission.",
    input: input({
      attemptId: str("Your server-issued bound attempt ID."),
      kind: oneOf(["review", "finding", "fixture-run"]),
      evidence: { anyOf: [
        obj({ revisionEvidenceId: str(), verdict: oneOf(["approved", "changes-required", "unknown"]), findingTexts: arr(str()), resolvedFindingEvidenceIds: arr(str()) }, ["revisionEvidenceId", "verdict", "findingTexts", "resolvedFindingEvidenceIds"]),
        obj({ revisionEvidenceId: str(), text: str() }, ["revisionEvidenceId", "text"]),
        obj({ runId: str() }, ["runId"]),
      ] },
    }),
    async execute(args, context) {
      return JSON.stringify(await call("POST", "/api/requests/observe", { ...args, sessionID: context.sessionID, messageID: context.messageID, callID: context.callID }));
    },
  },
];
