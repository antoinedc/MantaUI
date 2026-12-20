// BET-659/660: the Artifacts panel — a fixed-width sibling of <main> in
// App.tsx. Owns the open/closed width (device-local via localStorage), the
// Links / Images / Plans tab bar (plus Files and Pages for a conversation of no project), and the header (title, search, close).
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
import type { ArtifactExpiry, ArtifactsListResult } from "../shared/artifactsTypes";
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
import { ExpandButton, useExpandedKind, useMainBox } from "./work/expandPanel";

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
// segmented switch (`Artifacts | Review`) above the kind tabs. Review is not
// an artifact kind (it is the PR diff + comment gutter that branches out of
// the shared render path entirely), so it gets its own switch rather than a
// fifth labelled+counted slice. The kind tab bar below is homogeneous
// kinds (see `tabsFor`), all with counts, all day-grouped.
type PanelMode = "artifacts" | "review";
const MODE_LABEL: Record<PanelMode, string> = {
  artifacts: "Artifacts",
  review: "Review",
};
// What the panel lists depends on where the conversation lives (UI build plan row 11, round 8 row 14). In a project's conversation the box's recorder files the sent files and the
// hosted pages under the project's Artifacts tab, so this panel keeps what only the conversation has: pasted links, images, plans. A conversation of no project (Manta's own, a
// chat opened by hand) records nothing there, so this panel is where its sent files and hosted pages are: it adds a Files and a Pages tab. A box that doesn't say which
// (an older one: no `project` in the answer) gets today's four tabs, with hosted pages among the links.
type TabKey = ArtifactKind | "page";
const TAB_LABEL: Record<TabKey, string> = {
  link: "Links",
  image: "Images",
  file: "Files",
  page: "Pages",
  plan: "Plans",
};
const tabsFor = (project: string | null | undefined): TabKey[] =>
  project === undefined ? ["link", "image", "file", "plan"] : project === null ? ["link", "image", "file", "page", "plan"] : ["link", "image", "plan"];

/** The tab an item is listed in, or null when this panel does not list it (a project's sent files and hosted pages are its Artifacts tab's). */
export function tabOf(a: Artifact, project: string | null | undefined): TabKey | null {
  if (a.kind === "plan") return "plan";
  if (project === undefined) return a.kind;
  if (project !== null) {
    if (a.isHosted || a.id.startsWith("outbox:") || a.kind === "file") return null;
    return a.kind;
  }
  return a.kind === "link" && a.isHosted ? "page" : a.kind;
}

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

// Per-tab empty state, matching the design's `.empty` block: a leading line
// (`.big`) plus the OTHER tabs' counts (`.sub`). This is why a default-Links
// tab is safe even when Links is empty.
function emptyBig(kind: TabKey): string {
  return `No ${TAB_LABEL[kind].toLowerCase()} yet`;
}

function emptySub(kind: TabKey, tabs: TabKey[], counts: Record<TabKey, number>): string {
  return tabs.filter((k) => k !== kind).map((k) => `${counts[k]} ${TAB_LABEL[k].toLowerCase()}`).join(", ");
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
function RowActions({
  onAttach,
  onDownload,
  onJump,
  canJump,
}: {
  onAttach: () => void;
  onDownload: () => void;
  onJump: () => void;
  canJump: boolean;
}) {
  return (
    <>
      <ActionButton icon={<Paperclip className="h-3.5 w-3.5" />} label="Attach to message" title="Attach to message" onClick={onAttach} />
      <ActionButton icon={<Download className="h-3.5 w-3.5" />} label="Download" title="Download" onClick={onDownload} />
      <ActionButton icon={<ChevronRight className="h-3.5 w-3.5" />} label="Jump to message" title="Jump to message" onClick={onJump} disabled={!canJump} />
    </>
  );
}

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

// The box computed `expiry.state` (live / soon / expired / never); only the
// relative label ("5h") is formatted here, against the device clock.
function expiryText(expiry: ArtifactExpiry, now: number): string {
  if (expiry.state === "never") return "no expiry";
  if (expiry.state === "expired") return "expired";
  return expiryLabel(expiry.expiresAt, now) || "expired";
}

function ExpiryPill({ expiry, now }: { expiry: ArtifactExpiry; now: number }) {
  const cls =
    expiry.state === "live" || expiry.state === "never"
      ? "bg-ok-bg text-ok"
      : expiry.state === "soon"
        ? "bg-warn-bg text-warn"
        : "bg-danger-bg text-danger";
  const label = expiryText(expiry, now);
  return (
    <span
      className={`ml-1 inline-flex shrink-0 items-center gap-1 rounded-full px-[6px] py-[2px] text-micro font-semibold align-middle ${cls}`}
    >
      {label}
    </span>
  );
}

function LinkCard({
  artifact,
  now,
  onOpen,
  onJump,
}: {
  artifact: Artifact;
  now: number;
  onOpen: (el: HTMLElement) => void;
  onJump: () => void;
}) {
  const expired = artifact.expiry?.state === "expired";
  const isHosted = artifact.isHosted;
  const hasContext = artifact.context != null;

  return (
    <div
      className={`mb-[9px] overflow-hidden rounded-md border border-border-subtle bg-bg-soft ${expired ? "opacity-50" : ""}`}
    >
      {/* Row body — opens the artifact. */}
      <button
        type="button"
        onClick={(e) => onOpen(e.currentTarget)}
        className="flex w-full items-start gap-3 p-3 text-left"
        aria-label="Open artifact"
      >
        <div className="grid h-[52px] w-[52px] flex-none place-items-center rounded-sm border border-border-subtle bg-inset">
          {isHosted ? (
            <FileText className="h-5 w-5 text-text-quiet" style={{ strokeWidth: 1.6 }} />
          ) : (
            <Link2 className="h-5 w-5 text-text-quiet" style={{ strokeWidth: 1.6 }} />
          )}
        </div>
        <div className="min-w-0 flex-1">
          {/* Title + expiry pill on ONE line: the label truncates with an
              ellipsis when tight; the pill is a shrink-0 sibling so name and
              expiry never wrap to a second line. */}
          <div className="flex min-w-0 items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-meta font-semibold text-text">
              {artifact.label}
            </span>
            {/* Expiry chip — present on every hosted page (serve_page), incl. a
                no-expiry one, so it is never hidden by a long title; the label
                truncates above. External/pasted links never get a chip. */}
            {isHosted && artifact.expiry && <ExpiryPill expiry={artifact.expiry} now={now} />}
          </div>
          <div className="mt-1 truncate font-mono text-micro text-text-quiet">
            {artifact.kind === "link" ? artifact.href.replace(/^https?:\/\//, "") : artifact.href}
          </div>
        </div>
      </button>

      {/* Context strip — omitted entirely when context is null. */}
      {hasContext && (
        <div className="flex items-center gap-2 border-t border-border-subtle bg-fill px-3 py-[7px]">
          <div className="line-clamp-2 min-w-0 flex-1 text-micro text-text-faint">
            {artifact.context}
          </div>
          <button
            type="button"
            aria-label="Jump to message"
            title="Jump to message"
            disabled={!artifact.messageId}
            onClick={onJump}
            className="flex flex-none items-center justify-center text-text-faint hover:text-text disabled:pointer-events-none disabled:opacity-40"
          >
            <ChevronRight className="h-3.5 w-3.5" style={{ strokeWidth: 2 }} />
          </button>
        </div>
      )}
    </div>
  );
}

// ===== Tab 2 — Images ======================================================

function ImageTile({
  artifact,
  onOpen,
  onAttach,
  onDownload,
  onJump,
}: {
  artifact: Artifact;
  now?: number; // shared with FileRow so image tiles span the same render path
  onOpen: (el: HTMLElement) => void;
  onAttach: () => void;
  onDownload: () => void;
  onJump: () => void;
}) {
  return (
    <div className="group relative aspect-[4/3] overflow-hidden rounded-sm border border-border-subtle bg-inset">
      <button
        type="button"
        onClick={(e) => onOpen(e.currentTarget)}
        className="absolute inset-0 block bg-fill-hover"
        aria-label={`Open ${artifact.label}`}
      />
      {/* Direction glyph, top-left translucent chip. */}
      <span className="pointer-events-none absolute left-[5px] top-[5px] grid h-4 w-4 place-items-center rounded-xs bg-raised/80">
        <DirectionGlyph origin={artifact.origin} />
      </span>
      {/* Bottom gradient scrim + hover actions, bottom-right at 26px. */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-end bg-gradient-to-t from-black/40 to-transparent px-2 py-2 opacity-0 transition-opacity group-hover:opacity-100">
        <RowActions
          onAttach={onAttach}
          onDownload={onDownload}
          onJump={onJump}
          canJump={!!artifact.messageId}
        />
      </div>
    </div>
  );
}

// ===== Tab 3 — Files =======================================================

function fileGlyphTone(mime: string | null): string {
  if (!mime) return "text-text-muted";
  if (mime === "application/pdf") return "text-danger";
  if (mime.startsWith("text/") || mime.includes("csv")) return "text-ok";
  return "text-accent";
}

function FileRow({
  artifact,
  now,
  onOpen,
  onAttach,
  onDownload,
  onJump,
}: {
  artifact: Artifact;
  now: number;
  onOpen: (el: HTMLElement) => void;
  onAttach: () => void;
  onDownload: () => void;
  onJump: () => void;
}) {
  const size = artifact.size;
  // Outbox files carry a TTL and are swept (not deleted) on download, so the
  // box sends them an expiry just like hosted pages.
  const expiry = artifact.expiry;
  return (
    <div className="group flex items-center gap-[9px] rounded-sm px-2 py-[7px] hover:bg-fill-hover">
      <button
        type="button"
        onClick={(e) => onOpen(e.currentTarget)}
        className="grid h-[30px] w-[30px] flex-none place-items-center rounded-sm border border-border-subtle bg-inset"
        aria-label="Open file"
      >
        <FileText className={`h-3.5 w-3.5 ${fileGlyphTone(artifact.mime)}`} style={{ strokeWidth: 1.7 }} />
      </button>
      <button type="button" onClick={(e) => onOpen(e.currentTarget)} className="min-w-0 flex-1 text-left">
        {/* Name + expiry chip on ONE line, like links: the label truncates with
            an ellipsis when tight; the chip is a shrink-0 sibling so outbox
            files show their TTL next to the name, never wrapped. */}
        <div className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 flex-1 truncate font-mono text-meta text-text">{artifact.label}</span>
          {expiry && <ExpiryPill expiry={expiry} now={now} />}
        </div>
        <div className="mt-px flex items-center gap-[5px] text-micro text-text-quiet">
          <DirectionGlyph origin={artifact.origin} />
          <span>
            {size != null && formatBytes(size)}
            {size != null && artifact.origin === "user" && " · "}
            {artifact.origin === "user" && "you sent this"}
          </span>
        </div>
      </button>
      <div className="flex flex-none gap-px opacity-0 transition-opacity group-hover:opacity-100">
        <RowActions
          onAttach={onAttach}
          onDownload={onDownload}
          onJump={onJump}
          canJump={!!artifact.messageId}
        />
      </div>
    </div>
  );
}

// ===== Tab 4 — Plans ========================================================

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
  // Expanded: the panel takes the whole main area, the chat beside it giving way (`work/expandPanel.tsx`, the same button and rule as the side panels); remembered for the session. Only while it is open.
  const [expanded, setExpanded] = useExpandedKind("artifacts-panel");
  const box = useMainBox(open && expanded);
  const shownWidth = box ? box.width : width;

  const [tab, setTab] = useState<TabKey>("link");
  // BET-792: Review is a mode, not a kind — a two-segment switch above the
  // kind tab bar (`Artifacts | Review`). The kind tab is `link` by default.
  const [mode, setMode] = useState<PanelMode>("artifacts");
  // BET-726 Task 3.2: arrow-key nav on the tab bar — the exact pattern
  // Settings.tsx's section rail already uses (`onRailKeyDown` there: move
  // the active tab state AND DOM focus, on Left/Right). Note this is NOT a
  // roving-tabindex widget (neither this port nor Settings' original manages
  // `tabIndex` — every tab stays in the normal Tab order); only the active
  // tab and focus move on arrow keys. Refs keyed by kind so ArrowLeft/Right
  // can call `.focus()` on the tab it moves to.
  const tabRefs = useRef<Partial<Record<TabKey, HTMLButtonElement | null>>>({});
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  // The preview overlay: index into `previewable` (the current tab's
  // preview-aware artifacts), or null when closed. `previewSourceRef` keeps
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

  // Reset the tab to the always-Links default + dismiss search on session
  // change so the panel follows the active chat pane cleanly. Also close any
  // open preview (its artifacts belong to the old session).
  useEffect(() => {
    setMode("artifacts");
    setTab("link");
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
  // where the conversation lives: a project's slug, null (none), or undefined (an older box does not say)
  const project = result && result.sessionId === sessionId ? result.project : undefined;
  const TABS = useMemo(() => tabsFor(project), [project]);
  // the tab shown is always one this conversation has (it may lose its Files tab when the box says it is a project's)
  const shownTab: TabKey = TABS.includes(tab) ? tab : "link";
  const listed = useMemo(() => artifacts.flatMap((a) => { const t = tabOf(a, project); return t ? [{ a, t }] : []; }), [artifacts, project]);
  const tabArtifacts = useMemo(() => listed.filter((x) => x.t === shownTab).map((x) => x.a), [listed, shownTab]);
  // The arrow-key paging set: the current tab's artifacts with a resolvable
  // preview renderer, in display order. Refuse-type rows never open the
  // overlay — for them we download instead.
  const previewable = useMemo(
    () => tabArtifacts.filter((a) => resolvePreviewType(a.mime, a.label) !== "refuse"),
    [tabArtifacts],
  );
  const filtered = useMemo(() => {
    if (!query) return tabArtifacts;
    const q = query.toLowerCase();
    return tabArtifacts.filter(
      (a) => a.label.toLowerCase().includes(q) || a.href.toLowerCase().includes(q),
    );
  }, [tabArtifacts, query]);
  const groups = useMemo(() => groupByDay(filtered, now), [filtered, now]);

  // Tab badge counts: what this panel lists under each tab. Searching → the live match count for every tab but images, a flat 0 (the image tab is excluded from search, so its badge
  // reads 0 while a query is active). Search is a per-keystroke client filter over the box's list.
  const counts = useMemo(() => {
    const out: Record<TabKey, number> = { link: 0, image: 0, file: 0, page: 0, plan: 0 };
    for (const { t } of listed) out[t]++;
    return out;
  }, [listed]);
  const displayCounts = useMemo(() => {
    if (!query) return counts;
    const q = query.toLowerCase();
    const out: Record<TabKey, number> = { link: 0, image: 0, file: 0, page: 0, plan: 0 };
    for (const { a, t } of listed) if (t !== "image" && (a.label.toLowerCase().includes(q) || a.href.toLowerCase().includes(q))) out[t]++;
    return out;
  }, [listed, query, counts]);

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

  // Row-body "open". Previewables (image/PDF/text) open the BET-661 overlay;
  // links open externally (no in-app web renderer); everything else downloads.
  // A plan's row "open" opens its companion page.
  const openRow = (a: Artifact, el: HTMLElement) => {
    if (a.kind === "link") {
      void window.api.openExternal(a.href);
      return;
    }
    if (a.kind === "plan") {
      openPlanPage(a);
      return;
    }
    const pi = previewable.findIndex((p) => p.id === a.id);
    if (pi >= 0) openPreview(pi, el);
    else void downloadArtifact(a);
  };

  // "Open plan file": the markdown preview overlay (bytes via /api/peek).
  const openPlanFile = (a: Artifact, el: HTMLElement) => {
    const pi = previewable.findIndex((p) => p.id === a.id);
    if (pi >= 0) openPreview(pi, el);
    else void downloadArtifact(a);
  };

  const onTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const idx = TABS.indexOf(shownTab);
    const dir = e.key === "ArrowRight" ? 1 : -1;
    const next = TABS[(idx + dir + TABS.length) % TABS.length];
    setTab(next);
    tabRefs.current[next]?.focus();
  };

  // Jump the transcript to the message that owns an artifact.
  const jumpToMessage = (a: Artifact) => {
    if (!a.messageId) return;
    window.dispatchEvent(
      new CustomEvent("manta-scroll-to-message", {
        detail: { sessionId, messageId: a.messageId },
      }),
    );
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
        animate={{ width: open ? shownWidth : 0 }}
        transition={{ type: "tween", duration: MOTION_BASE, ease: MOTION_EASE }}
        aria-label="Artifacts"
      >
        {/* Inner content holds a FIXED width equal to the panel width so text
            does not reflow while the container width animates; hidden
            (`visibility`) + clipped (overflow-hidden) when fully closed so its
            focusable children aren't reachable. */}
        <div
          className="flex flex-col h-full"
          style={{ width: shownWidth, visibility: open ? "visible" : "hidden" }}
        >
        {/* 4px resize handle on the left edge, pointer events only. Clamp to
            280-520; persist on pointer-up, not on every move. */}
        {!box && (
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
        )}

        {/* Header: title + actions, then the tab bar. Compact and borderless to
            match the design's `.phead`/`.ptop` rhythm (sp-3 top, sp-3 gap to
            the tabs) — not a 44px titlebar with a divider. This panel touches
            the window's right edge while open, so its title row (not the session
            header beside it) reserves the OS caption buttons' strip — 0 off
            Windows. */}
        <div className="shrink-0 px-3 pt-3" style={box ? { paddingLeft: "max(0.75rem, var(--pane-inset-x, 0px))" } : undefined}>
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
              <ExpandButton expanded={expanded} onToggle={() => setExpanded(!expanded)} />
            </div>
          </div>

          {searchOpen && (
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search links & files…"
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

          {/* Tab bar: Links / Images / Files / Plans with counts, Links always
              the default per the design `.mk-tabs`. The SELECTED highlight is a
              sliding pill that animates across the four equal-width tabs via a
              transform transition on the indicator — so switching sections
              reads as the highlight gliding, not the content swapping. Every
              kind is homogeneous (all counted, all day-grouped). */}
          <div
            className="relative flex p-1 bg-inset border border-border-subtle rounded-md"
            role="tablist"
            aria-label="Artifact kind"
          >
            <span
              className="manta-artifacts-tab-indicator absolute left-1 top-1 bottom-1 rounded-sm bg-raised shadow-sm"
              style={{
                // One tab's width: the content row is 100% minus the p-1 (0.5rem)
                // horizontal padding, split across the four flush flex-1 tabs.
                width: `calc((100% - 0.5rem) / ${TABS.length})`,
                transform: `translateX(${TABS.indexOf(shownTab) * 100}%)`,
              }}
            />
            {TABS.map((k) => {
              const active = shownTab === k;
              return (
                <button
                  key={k}
                  ref={(el) => { tabRefs.current[k] = el; }}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(k)}
                  onKeyDown={onTabKeyDown}
                  className={
                    "relative z-10 flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-sm text-meta font-medium " +
                    "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent " +
                    (active ? "text-text" : "text-text-faint hover:text-text")
                  }
                >
                  {TAB_LABEL[k]}
                  <span
                    className={
                      "tabular-nums inline-flex items-center justify-center min-w-[15px] h-[15px] px-1 rounded-full text-micro " +
                      (active ? "bg-accent-bg text-accent-tx" : "bg-fill text-text-faint")
                    }
                  >
                    {displayCounts[k]}
                  </span>
                </button>
              );
            })}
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
                  <div className="text-label text-text-faint">{emptyBig(shownTab)}</div>
                  <div className="mt-1 text-micro text-text-faint">{emptySub(shownTab, TABS, counts)}</div>
                </>
              )}
            </div>
          ) : (
            groups.map((g) => (
              <div key={g.label}>
                <div className="sticky top-0 bg-bg-elev px-3 pt-3 pb-[7px] text-micro font-semibold text-text-faint">
                  {g.label}
                </div>
                {shownTab === "link" || shownTab === "page" ? (
                  <div className="px-3 pb-3">
                    {g.items.map((a) => (
                      <LinkCard
                        key={a.id}
                        artifact={a}
                        now={now}
                        onOpen={(el) => openRow(a, el)}
                        onJump={() => jumpToMessage(a)}
                      />
                    ))}
                  </div>
                ) : shownTab === "plan" ? (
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
                ) : (
                  // Image tiles and file rows take the same props, so they
                  // share one render path (the container class differs).
                  <div className={shownTab === "image" ? "grid grid-cols-2 gap-1 px-3 pb-3" : "px-2 pb-3"}>
                    {g.items.map((a) => {
                      const Row = shownTab === "image" ? ImageTile : FileRow;
                      return (
                        <Row
                          key={a.id}
                          artifact={a}
                          now={now}
                          onOpen={(el) => openRow(a, el)}
                          onAttach={() => void attachArtifact(a, sessionId ?? "")}
                          onDownload={() => void downloadArtifact(a)}
                          onJump={() => jumpToMessage(a)}
                        />
                      );
                    })}
                  </div>
                )}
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
