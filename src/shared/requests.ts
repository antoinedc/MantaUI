// Request pilot wire v1. Both desktop surfaces consume the same box-owned
// snapshot; these types confer neither execution nor publication authority.
export interface RequestRef { projectSlug: string; requestId: string }
export interface RequestSourceSpan { userMessageId: string; start: number; end: number; quote: string }
export interface RequestFailure { v: 1; ok: false; code: string; error: string; retryable: boolean; operationId?: string }
export interface RequestTracking { state: "current" | "catching_up" | "partial" | "error" | "off"; message: string | null }
export interface RequestCapabilities { v: 1; supported: boolean; enabled: boolean; features: { answers: boolean; delivery: boolean }; viewer?: { supported: boolean; reason: string | null }; reason?: string }
export interface RequestArtifact {
  id: string; producer: { sessionId: string; messageId: string; callId: string; attemptId: string | null; executionId: string | null };
  kind: "file" | "page"; label: string; mime: string; size: number; sha256: string;
  expiresAt: number | null; availability: "available" | "missing" | "expired" | "unreadable" | "unchecked"; checkedAt: number | null;
}
export interface RequestAnswer {
  id: string; requestRevision: number; finding: string;
  sources: Array<{ sessionId: string; messageId: string; partId: string; start: number; end: number; sourceCreatedAt: number | null; sourceCompletedAt: number | null }>;
  observedAt: number; recordedAt: number; artifacts: RequestArtifact[]; coverage?: "answer" | "partial";
}
export interface RequestAttempt {
  attemptId: string; operationId: string; requestRevision: number; stage: string;
  actor: "agent" | "fixture-operator" | "fixture-verifier"; status: string; jobId: string | null; sourceAvailable: boolean; revisionEvidenceId: string | null;
}
export interface RequestDelivery {
  order: number; phase: "working" | "reviewing" | "fixing" | "ready" | "deploying" | "deployed-unverified" | "verifying" | "verified" | "blocked" | "failed" | "unknown";
  consequence: string; targetId: string | null; revisionEvidenceId: string | null; reviewEvidenceId: string | null; buildEvidenceId: string | null;
  deploymentEvidenceId: string | null; verificationEvidenceId: string | null; checkPlanId: string | null; currentAttemptIds: string[]; pendingOperationIds: string[]; freshness: "current" | "reconciling" | "stale";
}
export interface RequestRow {
  request: RequestRef; recordRevision: number; requestRevision: number; title: string;
  source: { sessionId: string; span: RequestSourceSpan; createdAt: number | null };
  state: "awaiting_answer" | "answer_available" | "partial" | "needs_clarification" | "interrupted";
  currentAnswer: RequestAnswer | null; delivery: RequestDelivery | null;
  attempts: { count: number; current: RequestAttempt[] };
  notify: { eventId: string | null; state: "none" | "pending" | "sending" | "accepted" | "send_unknown" | "suppressed" | "failed" };
  updatedAt: number; sourceAvailable: boolean;
}
export interface RequestRead { v: 1; asOf: number; projectionRevision: number; tracking: RequestTracking; requests: RequestRow[]; nextCursor: string | null }
export interface RequestEvidenceItem { type: "evidence" | "attempt"; sequence: number; item: Record<string, unknown> }
export interface RequestDetail extends RequestRow {
  objective: string; enrollment: { id: string; enabled: boolean; projectSlug: string };
  priorAnswers: RequestAnswer[]; evidence: RequestEvidenceItem[]; nextEvidenceCursor: string | null; notifyPolicy: { enabled: boolean; sourceSpan: RequestSourceSpan; clarificationSpan?: RequestSourceSpan; requestRevision: number; targetId: string; condition: "verified" } | null;
  sourceSpans?: RequestSourceSpan[];
}
export interface RequestDetailRead { v: 1; asOf: number; projectionRevision: number; tracking: RequestTracking; request: RequestDetail }
export interface RequestPage<T> { v: 1; asOf: number; projectionRevision: number; items: T[]; nextCursor: string | null }
export interface RequestEnrollmentInput { sessionId: string; projectSlug: string; enabled: boolean; mutationId: string }
export interface RequestEnrollmentReply { v: 1; ok: true; enrollment: { id: string; sessionIds: string[]; projectSlug: string; enabled: boolean; sinceMessageId: string | null; sinceAt: number } }
export interface RequestListInput { projectSlug: string | null; cursor?: string | null; limit?: number }
export interface RequestConversationInput { sessionId: string; cursor?: string | null; limit?: number }
export interface RequestPageInput { request: RequestRef; cursor?: string | null; limit?: number }
