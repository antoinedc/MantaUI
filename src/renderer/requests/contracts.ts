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
  attemptId: string; operationId: string; requestRevision: number;
  status: string; jobId: string | null; sourceAvailable: boolean; agent?: string;
};
/** Plain facts about the request's work; absent on a box older than schema 3. */
export type Work = {
  running: { attemptId: string; agent: string; startedAt: number | null }[]; finishedCount: number;
  latestCodeVersion: { id: string; commitSha: string | null; attemptId: string | null; agent?: string | null; recordedAt: number } | null;
  latestReport: { id: string; label: string | null; firstLine: string; agent: string | null; recordedAt: number } | null;
  unknownStart: boolean;
};
export type RequestRow = {
  request: RequestRef; recordRevision: number; requestRevision: number; title: string;
  source: { sessionId: string; span: SourceSpan; createdAt: number | null };
  state: "awaiting_answer" | "answer_available" | "partial" | "needs_clarification" | "interrupted";
  currentAnswer: Answer | null; work?: Work; attempts: { count: number; current: Attempt[] };
  updatedAt: number; sourceAvailable: boolean;
};
export type Tracking = { state: "current" | "catching_up" | "partial" | "error" | "off"; message: string | null };
export type ReadMeta = { v: 1; asOf: number; projectionRevision: number };
export type RequestRead = ReadMeta & { tracking: Tracking; requests: RequestRow[]; nextCursor: string | null };
export type JournalItem = {
  type: "evidence" | "attempt" | "revision" | "answer"; sequence: number;
  item: {
    id?: string; requestRevision: number; attemptId?: string;
    kind?: string; agent?: string | null; status?: string; summary?: string; availability?: string;
    sourceCreatedAt?: number | null; sourceCompletedAt?: number | null; observedAt?: number; recordedAt?: number; startedAt?: number | null;
    sourceAvailable?: boolean; payload?: Record<string, unknown>;
    // a request revision (type "revision") and an answer with its files (type "answer")
    title?: string; quote?: string; createdAt?: number | null; finding?: string; artifacts?: { id: string; label: string }[];
  };
};
export type Detail = RequestRow & {
  enrollment: { id: string; enabled: boolean; projectSlug: string }; objective: string;
  // §8 doesn't name the embedded pages. Use the dedicated history/evidence
  // channels rather than guessing those keys.
};
export type DetailRead = ReadMeta & { tracking: Tracking; request: Detail };
export type Page<T> = ReadMeta & { items: T[]; nextCursor: string | null };
export type Capabilities = { v: 1; supported: boolean; enabled: boolean; features: { answers: boolean; delivery?: boolean; work?: boolean }; viewer?: { supported: boolean; reason: string | null }; reason?: string };
export type Viewer = { viewId: string; url: string; expiresAt: number };
export type Resolved = { v: 1; ok: true; artifact: Pick<Artifact, "id" | "kind" | "label" | "mime" | "size" | "sha256" | "expiresAt">; contentPath: string; checkedAt: number; viewer: Viewer | null };
export type RequestDownloadInput = { contentPath: string; projectSlug: string; requestId: string; receiptId: string; requestRevision: number; historical: boolean; filename: string; sha256: string; size: number };
