import type { Capabilities, RequestRead, RequestRow } from "./contracts";
export const cap: Capabilities = { v: 1, supported: true, enabled: true, features: { answers: true, delivery: true }, viewer: { supported: true, reason: null } };
export const mockup: RequestRow = {
  request: { projectSlug: "fixture", requestId: "req_mockup" }, recordRevision: 1, requestRevision: 1, title: "Table mockup",
  source: { sessionId: "ses_chat", span: { userMessageId: "msg_ask", start: 0, end: 4, quote: "Make" }, createdAt: 1800000000000 },
  state: "answer_available", sourceAvailable: true, delivery: null, attempts: { count: 0, current: [] }, notify: { eventId: null, state: "none" }, updatedAt: 1800000001000,
  currentAnswer: { id: "ans_mockup", requestRevision: 1, finding: "Try the private table", sources: [{ sessionId: "ses_chat", messageId: "msg_reply", partId: "prt_reply", start: 0, end: 4, sourceCreatedAt: 1800000000001, sourceCompletedAt: 1800000000002 }], observedAt: 1800000000003, recordedAt: 1800000000004, artifacts: [{ id: "rcp_html", producer: { sessionId: "ses_chat" }, kind: "page", label: "table.html", mime: "text/html", size: 12, sha256: "a".repeat(64), expiresAt: null, availability: "available", checkedAt: null }] },
};
export const csv: RequestRow = { ...mockup, request: { projectSlug: "fixture", requestId: "req_csv" }, title: "Table export", source: { ...mockup.source, span: { ...mockup.source.span, userMessageId: "msg_csv" } }, currentAnswer: { ...mockup.currentAnswer!, id: "ans_csv", finding: "Alpha has the most rows. Alpha appears twice; Beta appears once.", artifacts: [{ ...mockup.currentAnswer!.artifacts[0], id: "rcp_csv", kind: "file", label: "rows.csv", mime: "text/csv" }] } };
export function report(rows = [mockup, csv], revision = 1): RequestRead { return { v: 1, projectionRevision: revision, asOf: 1800000000005, tracking: { state: "current", message: null }, requests: rows, nextCursor: null }; }
