// Request pilot wire v1. Both desktop surfaces consume the same box-owned
// snapshot; these types confer neither execution nor publication authority.
export interface RequestRef { projectSlug: string; requestId: string }
export interface RequestSourceSpan { userMessageId: string; start: number; end: number; quote: string }
export interface RequestFailure { v: 1; ok: false; code: string; error: string; retryable: boolean; operationId?: string }
export interface RequestTracking { state: "current" | "catching_up" | "partial" | "error" | "off"; message: string | null }
export interface RequestCapabilities { v: 1; supported: boolean; enabled: boolean; features: { answers: boolean; delivery?: boolean; work?: boolean }; viewer?: { supported: boolean; reason: string | null }; reason?: string }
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
  attemptId: string; operationId: string; requestRevision: number;
  status: string; jobId: string | null; sourceAvailable: boolean; agent?: string;
}
/** Plain facts about a request's work, computed by the box. Nothing here is a state tracking acts on. */
export interface RequestWork {
  running: Array<{ attemptId: string; agent: string; startedAt: number | null }>;
  finishedCount: number;
  latestCodeVersion: { id: string; commitSha: string | null; attemptId: string | null; agent?: string | null; recordedAt: number } | null;
  latestReport: { id: string; label: string | null; firstLine: string; agent: string | null; recordedAt: number } | null;
  unknownStart: boolean;
}
export interface RequestRow {
  request: RequestRef; recordRevision: number; requestRevision: number; title: string;
  source: { sessionId: string; span: RequestSourceSpan; createdAt: number | null };
  state: "awaiting_answer" | "answer_available" | "partial" | "needs_clarification" | "interrupted";
  currentAnswer: RequestAnswer | null;
  /** Absent on a box older than schema 3; such a row shows no work line. */
  work?: RequestWork;
  attempts: { count: number; current: RequestAttempt[] };
  updatedAt: number; sourceAvailable: boolean;
}
export interface RequestRead { v: 1; asOf: number; projectionRevision: number; tracking: RequestTracking; requests: RequestRow[]; nextCursor: string | null }
export interface RequestEvidenceItem { type: "evidence" | "attempt"; sequence: number; item: Record<string, unknown> }
export interface RequestDetail extends RequestRow {
  objective: string; enrollment: { id: string; enabled: boolean; projectSlug: string };
  priorAnswers: RequestAnswer[]; evidence: RequestEvidenceItem[]; nextEvidenceCursor: string | null;
  sourceSpans?: RequestSourceSpan[];
}
export interface RequestDetailRead { v: 1; asOf: number; projectionRevision: number; tracking: RequestTracking; request: RequestDetail }
export interface RequestPage<T> { v: 1; asOf: number; projectionRevision: number; items: T[]; nextCursor: string | null }
export interface RequestListInput { projectSlug: string | null; cursor?: string | null; limit?: number }
export interface RequestConversationInput { sessionId: string; cursor?: string | null; limit?: number }
export interface RequestPageInput { request: RequestRef; cursor?: string | null; limit?: number }
