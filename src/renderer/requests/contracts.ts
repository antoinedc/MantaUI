// Client-local consumption of the normative pilot wire (§8). No shared Api/server changes.
export type RequestRef = { projectSlug: string; requestId: string };
export type SourceSpan = { userMessageId: string; start: number; end: number; quote: string };
export type Artifact = {
  id: string; producer: Record<string, unknown>; kind: "file" | "page"; label: string; mime: string;
  size: number; sha256: string; expiresAt: number | null; availability: string; checkedAt: number | null;
};
export type Answer = {
  id: string; requestRevision: number; finding: string;
  sources: { sessionId: string; messageId: string; partId: string; start: number; end: number; sourceCreatedAt: number | null; sourceCompletedAt: number | null }[];
  observedAt: number; recordedAt: number; artifacts: Artifact[];
};
export type Attempt = {
  attemptId: string; operationId: string; requestRevision: number; stage: string; actor: string;
  status: string; jobId: string | null; sourceAvailable: boolean; revisionEvidenceId: string | null;
};
export type Delivery = {
  order: number; phase: "working" | "reviewing" | "fixing" | "ready" | "deploying" | "deployed-unverified" | "verifying" | "verified" | "blocked" | "failed" | "unknown";
  consequence: string; targetId: string | null; freshness: "current" | "reconciling" | "stale";
  revisionEvidenceId: string | null; reviewEvidenceId: string | null; buildEvidenceId: string | null;
  deploymentEvidenceId: string | null; verificationEvidenceId: string | null; checkPlanId: string | null;
  currentAttemptIds: string[]; pendingOperationIds: string[];
};
export type RequestRow = {
  request: RequestRef; recordRevision: number; requestRevision: number; title: string;
  source: { sessionId: string; span: SourceSpan; createdAt: number | null };
  state: "awaiting_answer" | "answer_available" | "partial" | "needs_clarification" | "interrupted";
  currentAnswer: Answer | null; delivery: Delivery | null; attempts: { count: number; current: Attempt[] };
  notify: { eventId: string | null; state: "none" | "pending" | "sending" | "accepted" | "send_unknown" | "suppressed" | "failed" };
  updatedAt: number; sourceAvailable: boolean;
};
export type Tracking = { state: "current" | "catching_up" | "partial" | "error" | "off"; message: string | null };
export type ReadMeta = { v: 1; asOf: number; projectionRevision: number };
export type RequestRead = ReadMeta & { tracking: Tracking; requests: RequestRow[]; nextCursor: string | null };
export type Enrollment = { id: string; sessionIds: string[]; projectSlug: string; enabled: boolean; sinceMessageId: string | null; sinceAt: number };
export type JournalItem = {
  type: "evidence" | "attempt"; sequence: number;
  item: {
    id?: string; requestRevision: number; attemptId?: string;
    kind?: string; stage?: string; actor?: string; agent?: string; status?: string; summary?: string; availability?: string;
    sourceCreatedAt?: number | null; sourceCompletedAt?: number | null; observedAt?: number; recordedAt?: number;
    sourceAvailable?: boolean; payload?: Record<string, unknown>;
  };
};
export type Detail = RequestRow & {
  enrollment: Pick<Enrollment, "id" | "enabled" | "projectSlug">; objective: string;
  // §8 doesn't name the embedded pages. Use the dedicated history/evidence
  // channels rather than guessing those keys.
};
export type DetailRead = ReadMeta & { tracking: Tracking; request: Detail };
export type Page<T> = ReadMeta & { items: T[]; nextCursor: string | null };
export type Capabilities = { v: 1; supported: boolean; enabled: boolean; features: { answers: boolean; delivery: boolean }; viewer?: { supported: boolean; reason: string | null }; reason?: string };
export type Viewer = { viewId: string; url: string; expiresAt: number };
export type Resolved = { v: 1; ok: true; artifact: Pick<Artifact, "id" | "kind" | "label" | "mime" | "size" | "sha256" | "expiresAt">; contentPath: string; checkedAt: number; viewer: Viewer | null };
export type RequestDownloadInput = { contentPath: string; projectSlug: string; requestId: string; receiptId: string; requestRevision: number; historical: boolean; filename: string; sha256: string; size: number };
