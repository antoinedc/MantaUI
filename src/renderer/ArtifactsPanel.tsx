// BET-659/660: the Artifacts panel — a fixed-width sibling of <main> in
// App.tsx. Owns the open/closed width (device-local via localStorage), the
// Artifacts | Review switch, and the header (title, search, close). Since the cut-over (P11) the Artifacts mode lists the conversation's plans only: sent files and
// hosted pages are the project's Artifacts tab.
//
// BET-661 owns the preview overlay (ArtifactPreview + the row-open wiring in
// `openPreview`/`previewable`). BET-660 fills the three tabs with their real
// row grammar — link cards, a 2-up image grid, and compact file rows — and the
// shared row actions (open / attach / download / jump). Attach and download
// reuse the `attachArtifact` / `downloadArtifact` helpers BET-661 defined here
// (bytes via /api/peek, non-destructive); jump scrolls the transcript to the
// owning message via the `manta-scroll-to-message` window event.
//
// Data: the list comes from the box (`artifacts:list`, src/server/artifacts.mjs —
// the ONE implementation of artifact derivation). It is fetched on open, every
// 30s while open, and 400ms after the lifted transcript's last message changes
// (ChatPanel lifts it into the store via setChatMessages) so a new attachment
// shows up without waiting for the poll. The panel renders what the box sends.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import { MOTION_BASE, MOTION_EASE } from "./chatMotion";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  ClipboardList,
  Download,
  ExternalLink,
  FileText,
  Link2,
  Paperclip,
  Search,
} from "lucide-react";
import type {
  ArtifactCounts,
  ArtifactExpiry,
  ArtifactsListResult,
} from "../shared/artifactsTypes";
import { useStore } from "./store";
import {
  groupByDay,
  type Artifact,
  type ArtifactKind,
  type ArtifactOrigin,
  type PlanStatus,
} from "./artifacts";
import {
  decodeDataUri,
  expiryLabel,
  formatBytes,
  isUnknownChannelError,
  resolvePreviewType,
} from "./chatUtils";
import { saveToDownloads } from "./downloadFeedback";
import { IconButton } from "./IconButton";
import { ArtifactPreview } from "./ArtifactPreview";
import { ReviewPane } from "./ReviewPane";
import { Segmented } from "./Segmented";
import { authHeaders, clientToken, serverBase } from "./api/httpApi";
import { getMantaPreload } from "./preloadAccess";
import { UpdateBoxNote } from "./components/UpdateBoxNote";

// Resolve an artifact's bytes to a Blob. An artifact's `href` is not always a
// box filesystem path: a self-contained image part carries a `data:` URI (its
// bytes are IN the href — no network), and a remote URL is a public resource.
// Only an absolute box path can be streamed through /api/peek.
async function artifactToBlob(artifact: Artifact): Promise<Blob | null> {
  const href = artifact.href;
  if (href.startsWith("data:")) {
    const decoded = decodeDataUri(href);
    if (!decoded) return null;
    const ab = decoded.data.buffer.slice(
      decoded.data.byteOffset,
      decoded.data.byteOffset + decoded.data.byteLength,
    ) as ArrayBuffer;
    return new Blob([ab], { type: decoded.mime });
  }
  if (href.startsWith("http://") || href.startsWith("https://")) {
    // Remote/private URL — fetch without the box token (it is not a box
    // resource). Non-ok or cross-origin-refused → null (caller bails).
    try {
      const res = await fetch(href);
      return res.ok ? res.blob() : null;
    } catch {
      return null;
    }
  }
  // Absolute box path → stream via /api/peek (non-destructive).
  try {
    const url = `${serverBase()}/api/peek?path=${encodeURIComponent(href)}`;
    const res = await fetch(url, { method: "GET", headers: authHeaders(clientToken()) });
    return res.ok ? res.blob() : null;
  } catch {
    return null;
  }
}

// Download an artifact to the user's machine. Read-only: resolves the bytes
// (data URI / remote URL / box path via /api/peek — no source deletion, unlike
// the outbox /api/download path) and hands a blob: URL to a synthetic <a
// download>, the same save pattern httpApi's agentPullFile uses. BET-660's
// rows reuse this; do not reimplement.
export async function downloadArtifact(artifact: Artifact): Promise<void> {
  // BET-1156: on desktop, unify on the ONE laptop-download path — route the
  // box file through agentPullFile → the preload bridge → main writes a real
  // file to downloadsDir. data: URLs have no box path, so those keep the blob
  // path below.
  if (
    getMantaPreload()?.downloadFileToDownloads &&
    artifact.href &&
    !artifact.href.startsWith("data:")
  ) {
    // BET-1198: `saveToDownloads` reports the outcome (confirmation naming the
    // full folder, or an error toast). The old swallow-and-return-silently made
    // a real save and a real failure look identical — like nothing happened.
    await saveToDownloads(artifact.href);
    return;
  }
  try {
    const blob = await artifactToBlob(artifact);
    if (!blob) return;
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = artifact.label;
    a.rel = "noreferrer";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  } catch {
    /* download trigger failed — non-fatal */
  }
}

// Re-attach an artifact into the session's composer. Resolves the bytes and
// hands a File to the existing `manta-attach-files` bridge, which renders the
// uploading→ready chip and converts it into a FilePart on submit — the same
// pipeline as every other attach. BET-660's rows reuse this; do not reimplement.
export async function attachArtifact(artifact: Artifact, sessionId: string): Promise<void> {
  try {
    const blob = await artifactToBlob(artifact);
    if (!blob) return;
    const file = new File([blob], artifact.label, {
      type: artifact.mime ?? "application/octet-stream",
    });
    window.dispatchEvent(
      new CustomEvent("manta-attach-files", { detail: { sessionId, files: [file] } }),
    );
  } catch {
    /* attach failed — non-fatal */
  }
}

const WIDTH_KEY = "manta:artifacts:width";
const MIN_WIDTH = 280;
const MAX_WIDTH = 520;
const DEFAULT_WIDTH = 340;
const POLL_MS = 30_000;
const TRANSCRIPT_REFETCH_MS = 400;

// BET-792: the artifacts panel hosts the review pane as a MODE — a two-value
// segmented switch (`Artifacts | Review`). Review is not
// an artifact kind (it is the PR diff + comment gutter that branches out of
// the shared render path entirely), so it gets its own switch rather than a
// fifth labelled+counted slice.
type PanelMode = "artifacts" | "review";
const MODE_LABEL: Record<PanelMode, string> = {
  artifacts: "Artifacts",
  review: "Review",
};
// Device-local width, clamped to 280-520. Wrapped in try/catch (repo
// convention — localStorage accesses throw in some embedded contexts).
function loadWidth(): number {
  try {
    const raw = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(raw)) {
      return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, raw));
    }
  } catch {
    /* fall through to default */
  }
  return DEFAULT_WIDTH;
}

function persistWidth(width: number) {
  try {
    localStorage.setItem(WIDTH_KEY, String(width));
  } catch {
    /* best-effort persist */
  }
}

// Direction glyph — the ONLY direction affordance (there is no direction
// filter). ArrowUp tinted --info for user-sent, ArrowDown tinted --ok for
// agent-generated. Matches the mockup's `.dirglyph.up/.down`.
function DirectionGlyph({ origin }: { origin: ArtifactOrigin }) {
  const Icon = origin === "user" ? ArrowUp : ArrowDown;
  return (
    <Icon
      className={`manta-artifacts-dir h-[11px] w-[11px] flex-none`}
      style={{ strokeWidth: 2.4, color: origin === "user" ? "var(--info)" : "var(--ok)" }}
    />
  );
}

function ActionButton({
  icon,
  label,
  title,
  onClick,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  title: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      onClick={onClick}
      disabled={disabled}
      className="pointer-events-auto flex h-6 w-6 items-center justify-center rounded-sm text-text-muted hover:bg-fill-hover hover:text-text disabled:pointer-events-none disabled:opacity-40"
    >
      {icon}
    </button>
  );
}

// The three shared row actions (attach / download / jump) used by both the
// image tiles and the file rows, so the button cluster is defined once.
// ===== Tab 1 — Links =======================================================

// The box's own failure sentence already says what went wrong; any other message
// (a network error, an HTTP status) gets a lead-in.
const BOX_READ_FAILED = "Couldn't read this conversation's artifacts";
function loadErrorText(message: string): string {
  return message === BOX_READ_FAILED ? message : `Couldn't load artifacts. ${message}`;
}

// A muted footnote under the list when the box left something out.
function degradedFootnote(degraded: readonly string[]): string | null {
  const parts: string[] = [];
  if (degraded.includes("public-address")) {
    parts.push("Published pages are hidden — this box has no public address.");
  }
  if (degraded.some((d) => d !== "public-address")) {
    parts.push("Some items couldn't be loaded.");
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

// ===== Plans ================================================================

function PlanStatusPill({ status }: { status: PlanStatus }) {
  const cls =
    status === "done"
      ? "bg-ok-bg text-ok"
      : status === "building"
        ? "bg-accent-bg text-accent-tx"
        : status === "approved"
          ? "bg-warn-bg text-warn"
          : "bg-fill text-text-faint";
  return (
    <span
      className={`ml-1 inline-flex shrink-0 items-center gap-1 rounded-full px-[6px] py-[2px] text-micro font-semibold align-middle ${cls}`}
    >
      {status}
    </span>
  );
}

// A plan is BOTH a file and a link, so it is not filed under either — it gets
// its own row with its own actions: Open published page · Open plan file
// (preview; hidden when the box doesn't know the session folder). The box sends
// the status, step count, page URL and file availability in `artifact.plan`.
// "Open implementing session" has no plan→job link to act on, so it is not
// rendered rather than shown dead.
function PlanRow({
  artifact,
  onOpenPage,
  onOpenFile,
}: {
  artifact: Artifact;
  onOpenPage: () => void;
  onOpenFile: ((el: HTMLElement) => void) | null;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const plan = artifact.plan;
  const steps = plan?.steps ?? 0;
  return (
    <div
      ref={rowRef}
      className="group flex items-center gap-[9px] rounded-sm px-2 py-[7px] hover:bg-fill-hover"
    >
      <button
        type="button"
        onClick={onOpenPage}
        className="grid h-[30px] w-[30px] flex-none place-items-center rounded-sm border border-border-subtle bg-inset"
        aria-label="Open published page"
      >
        <ClipboardList className="h-3.5 w-3.5 text-accent" style={{ strokeWidth: 1.7 }} />
      </button>
      <button type="button" onClick={onOpenPage} className="min-w-0 flex-1 text-left">
        {/* Title + status pill on ONE line: the label truncates; the pill is a
            shrink-0 sibling so status never wraps below the name. */}
        <div className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 flex-1 truncate font-mono text-meta text-text">{artifact.label}</span>
          <PlanStatusPill status={plan?.status ?? "draft"} />
        </div>
        <div className="mt-px flex items-center gap-[5px] text-micro text-text-quiet">
          <DirectionGlyph origin={artifact.origin} />
          <span>
            {steps > 0 ? `${steps} ${steps === 1 ? "step" : "steps"}` : "plan"}
          </span>
        </div>
      </button>
      <div className="flex flex-none gap-px opacity-0 transition-opacity group-hover:opacity-100">
        <ActionButton
          icon={<ExternalLink className="h-3.5 w-3.5" />}
          label="Open published page"
          title="Open published page"
          onClick={onOpenPage}
        />
        {onOpenFile && (
          <ActionButton
            icon={<FileText className="h-3.5 w-3.5" />}
            label="Open plan file"
            title="Open plan file"
            onClick={() => {
              if (rowRef.current) onOpenFile(rowRef.current);
            }}
          />
        )}
      </div>
    </div>
  );
}

export function ArtifactsPanel({
  sessionId,
  cwd,
  open,
}: {
  sessionId: string | null;
  cwd: string | null;
  open: boolean;
}) {
  // The transcript lifted by ChatPanel. The panel never derives from it — it
  // only watches its tail (last message id + part count) to know when the box's
  // list may have changed.
  const transcriptSig = useStore((s) => {
    const msgs = sessionId ? s.chatMessages[sessionId] : undefined;
    const last = msgs && msgs.length > 0 ? msgs[msgs.length - 1] : null;
    return last ? `${last.info.id}:${last.parts.length}` : "";
  });

  // `artifacts:list` result for the current session. `unsupported` = the box is
  // older than this panel ("Update your box to use this"); `error` = the last
  // fetch failed (shown as a banner with Retry; a previous result stays visible).
  const [result, setResult] = useState<ArtifactsListResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [width, setWidth] = useState(loadWidth);
  const widthRef = useRef(width);
  widthRef.current = width;

  // BET-792: Review is a mode, not a kind — a two-segment switch (`Artifacts | Review`).
  const [mode, setMode] = useState<PanelMode>("artifacts");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  // The preview overlay: index into `previewable` (the plans with a preview renderer), or null when closed. `previewSourceRef` keeps
  // the row that opened it so focus returns there on close.
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  // Inline panel error — surfaces a publish failure (e.g. no published
  // hostname) right where the plan rows live, not as a toast/banner.
  const [planError, setPlanError] = useState<string | null>(null);
  const previewSourceRef = useRef<HTMLElement | null>(null);
  const draggingRef = useRef<{ startX: number; startWidth: number } | null>(null);

  // Fetch the box's artifact list on open + every 30s while open, and 400ms
  // after the transcript tail changes. Latest-request-wins per session: a slow
  // response for a previous session (or an older request) is dropped.
  const requestSeq = useRef(0);
  const transcriptSigRef = useRef(transcriptSig);
  transcriptSigRef.current = transcriptSig;
  const sigAtFetchRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    const seq = ++requestSeq.current;
    sigAtFetchRef.current = transcriptSigRef.current;
    try {
      const next = await window.api.artifactsList({ sessionId });
      if (seq !== requestSeq.current) return;
      setResult(next);
      setLoadError(null);
      setUnsupported(false);
    } catch (e) {
      if (seq !== requestSeq.current) return;
      const message = e instanceof Error ? e.message : String(e);
      if (isUnknownChannelError(message)) {
        setUnsupported(true);
        setLoadError(null);
      } else {
        setLoadError(message || "Couldn't load artifacts.");
      }
    }
  }, [sessionId]);

  useEffect(() => {
    if (!open || !sessionId) return;
    void refresh();
    const poll = setInterval(() => void refresh(), POLL_MS);
    return () => {
      clearInterval(poll);
      requestSeq.current++;
    };
  }, [open, sessionId, refresh]);

  useEffect(() => {
    if (!open || !sessionId) return;
    if (transcriptSig === sigAtFetchRef.current) return;
    const t = setTimeout(() => void refresh(), TRANSCRIPT_REFETCH_MS);
    return () => clearTimeout(t);
  }, [open, sessionId, transcriptSig, refresh]);

  // A different session starts from a clean slate (its own list, no stale error).
  useEffect(() => {
    setResult(null);
    setLoadError(null);
    setUnsupported(false);
    sigAtFetchRef.current = null;
  }, [sessionId]);

  // Dismiss search on session change so the panel follows the active chat pane cleanly. Also close any
  // open preview (its artifacts belong to the old session).
  useEffect(() => {
    setMode("artifacts");
    setSearchOpen(false);
    setQuery("");
    setPreviewIndex(null);
  }, [sessionId]);

  // BET-869: the "Review changes" button in the branch popover opens this panel
  // on its Review mode (App.tsx separately flips the panel open). Same
  // window-CustomEvent convention as the manta-open-* bridges.
  useEffect(() => {
    const handler = () => setMode("review");
    window.addEventListener("manta-open-review", handler);
    return () => window.removeEventListener("manta-open-review", handler);
  }, []);

  const hasResult = !!result && result.sessionId === sessionId;
  const now = useMemo(() => Date.now(), [result]);
  const artifacts = useMemo<Artifact[]>(
    () => (result && result.sessionId === sessionId ? result.items : []),
    [result, sessionId],
  );
  // The panel lists the conversation's plans (sent files and hosted pages are on the project's Artifacts tab).
  const plans = useMemo(() => artifacts.filter((a) => a.kind === "plan"), [artifacts]);
  // The arrow-key paging set: the plans with a resolvable preview renderer, in display order.
  const previewable = useMemo(() => plans.filter((a) => resolvePreviewType(a.mime, a.label) !== "refuse"), [plans]);
  const filtered = useMemo(() => {
    if (!query) return plans;
    const q = query.toLowerCase();
    return plans.filter((a) => a.label.toLowerCase().includes(q) || a.href.toLowerCase().includes(q));
  }, [plans, query]);
  const groups = useMemo(() => groupByDay(filtered, now), [filtered, now]);

  const openPreview = (pi: number, el: HTMLElement) => {
    previewSourceRef.current = el;
    setPreviewIndex(pi);
  };
  const closePreview = () => {
    setPreviewIndex(null);
    // Focus returns to the row that opened the overlay (BET-661).
    previewSourceRef.current?.focus();
    previewSourceRef.current = null;
  };

  // Open a plan's companion page. The box resolved the URL (its published page,
  // or the deterministic one under its own public address); when it could not,
  // say so right here instead of doing nothing.
  const openPlanPage = (a: Artifact) => {
    setPlanError(null);
    const url = a.plan?.pageUrl;
    if (!url) {
      setPlanError(
        a.plan?.pageUrlReason === "other-session"
          ? "Couldn't open the plan page. Another conversation's page uses this address."
          : "Couldn't open the plan page.",
      );
      return;
    }
    void window.api.openExternal(url).catch((e: unknown) => {
      setPlanError(String((e as Error)?.message ?? e));
    });
  };

  // "Open plan file": the markdown preview overlay (bytes via /api/peek).
  const openPlanFile = (a: Artifact, el: HTMLElement) => {
    const pi = previewable.findIndex((p) => p.id === a.id);
    if (pi >= 0) openPreview(pi, el);
    else void downloadArtifact(a);
  };

  return (
    <>
      <motion.aside
        className="manta-artifacts-panel relative shrink-0 border-l border-border bg-bg-elev flex flex-col min-w-0 overflow-hidden"
        // The panel stays MOUNTED and slides its width 0↔panelWidth (0.25s)
        // instead of mounting/unmounting in one frame (which reflowed the
        // chat). `initial={false}` so it renders at its resting width on first
        // mount rather than sliding in on app boot.
        initial={false}
        animate={{ width: open ? width : 0 }}
        transition={{ type: "tween", duration: MOTION_BASE, ease: MOTION_EASE }}
        aria-label="Artifacts"
      >
        {/* Inner content holds a FIXED width equal to the panel width so text
            does not reflow while the container width animates; hidden
            (`visibility`) + clipped (overflow-hidden) when fully closed so its
            focusable children aren't reachable. */}
        <div
          className="flex flex-col h-full"
          style={{ width, visibility: open ? "visible" : "hidden" }}
        >
        {/* 4px resize handle on the left edge, pointer events only. Clamp to
            280-520; persist on pointer-up, not on every move. */}
        <div
          className="absolute left-0 top-0 bottom-0 w-1 cursor-col-resize touch-none"
          onPointerDown={(e) => {
            draggingRef.current = { startX: e.clientX, startWidth: widthRef.current };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            const d = draggingRef.current;
            if (!d) return;
            const next = d.startWidth - (e.clientX - d.startX);
            setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, next)));
          }}
          onPointerUp={() => {
            persistWidth(widthRef.current);
            draggingRef.current = null;
          }}
          onPointerCancel={() => {
            draggingRef.current = null;
          }}
        />

        {/* Header: title + actions, then the mode switch. Compact and borderless to
            match the design's `.phead`/`.ptop` rhythm (sp-3 top, sp-3 gap to
            the switch) — not a 44px titlebar with a divider. This panel touches
            the window's right edge while open, so its title row (not the session
            header beside it) reserves the OS caption buttons' strip — 0 off
            Windows. */}
        <div className="shrink-0 px-3 pt-3">
          <div className="mb-3 flex items-center justify-between pr-[var(--titlebar-inset-right)]">
            <span className="min-w-0 truncate text-label font-semibold text-text">
              Artifacts
            </span>
            <div className="flex items-center gap-px">
              <IconButton
                icon={<Search />}
                label={searchOpen ? "Hide search" : "Search artifacts"}
                title={searchOpen ? "Hide search" : "Search"}
                onClick={() => setSearchOpen((v) => !v)}
              />
            </div>
          </div>

          {searchOpen && (
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search plans…"
              className="mb-3 w-full bg-bg border border-border px-2 py-1 text-meta rounded-xs focus:outline-none focus:border-accent placeholder:text-text-faint"
            />
          )}

          {/* Mode switch: Artifacts | Review. Review is a mode (the PR diff +
              comment gutter, wholly outside the artifact grammar), so it gets
              its own two-segment switch above the kind tabs — not a fifth
              labelled+counted slice. Segmented-toggle precedent: the Settings
              segmented rows (aria-pressed + raised active segment). */}
          <div className="mb-2">
            <Segmented
              label="Artifacts panel mode"
              options={(Object.keys(MODE_LABEL) as PanelMode[]).map((m) => ({ id: m, label: MODE_LABEL[m] }))}
              value={mode}
              onChange={setMode}
              fill
            />
          </div>
        </div>{/* close the px-3 pt-[11px] header wrapper */}

        {/* Body: day-grouped, sticky headers, newest first, one renderer per
            kind tab — except Review, which is a mode (the PR diff + comment
            gutter) and owns its own scroll. */}
        {mode === "review" ? (
          <ReviewPane sessionId={sessionId ?? ""} cwd={cwd ?? ""} />
        ) : (
        <div className="flex-1 overflow-y-auto min-h-0">
          {planError && (
            <div className="manta-artifacts-plan-error shrink-0 mx-3 mt-2 mb-1 px-2 py-1 text-meta text-danger bg-danger-bg border border-danger/30 rounded-xs break-words flex items-start gap-2">
              <span className="min-w-0 flex-1">{planError}</span>
              <button
                type="button"
                onClick={() => setPlanError(null)}
                className="text-danger hover:text-danger leading-none px-1 inline-flex items-center"
                title="Dismiss"
                aria-label="Dismiss error"
              >
                ×
              </button>
            </div>
          )}
          {unsupported ? (
            <div className="manta-artifacts-unsupported px-4 py-8 text-center">
              <UpdateBoxNote className="text-label text-text-muted" />
              <div className="mt-1 text-micro text-text-faint">Artifacts need a newer box version.</div>
            </div>
          ) : (
          <>
          {loadError && (
            <div className="manta-artifacts-load-error shrink-0 mx-3 mt-2 mb-1 px-2 py-1 text-meta text-danger bg-danger-bg border border-danger/30 rounded-xs break-words flex items-start gap-2">
              <span className="min-w-0 flex-1">{loadErrorText(loadError)}</span>
              <button
                type="button"
                onClick={() => void refresh()}
                className="text-danger underline px-1 inline-flex items-center"
              >
                Retry
              </button>
            </div>
          )}
          {groups.length === 0 && !hasResult && loadError ? null : groups.length === 0 ? (
            <div className="px-4 py-8 text-center">
              {!(result && result.sessionId === sessionId) && !loadError ? (
                <div className="manta-artifacts-loading text-label text-text-faint">Loading artifacts…</div>
              ) : query ? (
                <div className="text-label text-text-muted">No matches for “{query}”</div>
              ) : (
                <>
                  <div className="text-label text-text-faint">No plans yet</div>
                </>
              )}
            </div>
          ) : (
            groups.map((g) => (
              <div key={g.label}>
                <div className="sticky top-0 bg-bg-elev px-3 pt-3 pb-[7px] text-micro font-semibold text-text-faint">
                  {g.label}
                </div>
                <div className="px-2 pb-3">
                  {g.items.map((a) => (
                    <PlanRow
                      key={a.id}
                      artifact={a}
                      onOpenPage={() => openPlanPage(a)}
                      // Hidden when the box doesn't know the session folder.
                      onOpenFile={a.plan?.fileAvailable ? (el) => openPlanFile(a, el) : null}
                    />
                  ))}
                </div>
              </div>
            ))
          )}
          {result && result.sessionId === sessionId && degradedFootnote(result.degraded) && (
            <div className="manta-artifacts-degraded px-4 pb-3 pt-1 text-micro text-text-faint">
              {degradedFootnote(result.degraded)}
            </div>
          )}
          </>
          )}
        </div>
        )}
        </div>
      </motion.aside>

      {/* The preview overlay — one surface, a renderer per type. Rendered here
          (sibling of the panel) so it covers the whole window, not just the
          panel strip. */}
      {previewIndex != null && previewable[previewIndex] != null && (
        <ArtifactPreview
          artifacts={previewable}
          index={previewIndex}
          onClose={closePreview}
          onDownload={downloadArtifact}
          onAttach={(a) => void attachArtifact(a, sessionId ?? "")}
        />
      )}
    </>
  );
}
