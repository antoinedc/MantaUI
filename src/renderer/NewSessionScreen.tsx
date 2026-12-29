// NewSessionScreen.tsx — the pre-session composer (BET-417 §A), now
// draft-backed.
//
// Before a session exists, the composer IS the setup form. This is also the
// app's zero state (BET-416 §F). Two chips only: folder, and a split
// branch/worktree chip. No host chip — the box connection is already
// established.
//
// The composer edits a STORE DRAFT (NewSessionDraft) rather than owning its
// own state, so the typed prompt + folder/model/worktree choices survive
// navigating away and back. A draft is NOT a tmux window or opencode session
// yet — submit() is what creates them.
//
// On submit:
//   - new-project mode (mode === "new-project"): create a tmux session + first
//     chat window, derive the project name from the folder basename, then send
//     the typed prompt as the first message.
//   - new-session mode (mode.projectName set): create a tmux window in that
//     project, then send the prompt.
//   The server returns the created window's { sessionId, windowIndex, projects }
//   so we navigate + send the prompt to the RIGHT session — never a name
//   lookup (which mixed new sessions up with existing ones on name collision).
//
// The folder chip opens FolderPickerModal (§B). Worktree fan-out is asked
// inside the picker, not as a post-Create interstitial.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ChevronDown,
  CornerDownLeft,
  Folder as FolderIcon,
  GitBranch,
  Loader2,
  Mic,
  Paperclip,
} from "lucide-react";
import { useStore } from "./store";
import { Chip } from "./Chip";
import { Tag } from "./Tag";
import { ModelPicker } from "./ModelPicker";
import { useModelCatalog } from "./modelCatalog";
import { useAgentCatalog } from "./agentCatalog";
import { MicButton, PlanChip, TrustRow, AttachmentStrip } from "./ComposerParts";
import { UsageDial } from "./UsageDial";
import { IconButton } from "./IconButton";
import { Button } from "./Button";
import { Card } from "./Card";
import { Checkbox } from "./Checkbox";
import { FolderPickerModal } from "./FolderPickerModal";
import { ListRow } from "./ListRow";
import { ScrollFrame } from "./ScrollFrame";
import { Skeleton } from "./Skeleton";
import { CloneFromGitHub } from "./CloneFromGitHub";
import { StatusDot } from "./StatusDot";
import { worktreeName } from "./folderPicker";
import { useVoiceRecorder } from "./voice";
import { usePackageAgents } from "./packageAgents";
import { agentInitial, agentMentionQuery, agentTaskRequest, insertAgentMention, matchAgents, pickAgentDispatch } from "./agentDispatch";
import {
  describeRepoRow,
  formatAge,
  resolvePlanToggle,
  zeroStateMode,
  type RepoRow,
} from "./chatUtils";
import { generateProjectName, promptWindowName } from "../shared/projectName.mjs";
import { UpdateBoxNote } from "./components/UpdateBoxNote";
import { useBoxCapability } from "./hooks/useBoxCapabilities";
import { RepoPickRow, StartChoice, type ProjectsRead } from "./StartChoice";
import { StatusLogo } from "./work/StatusLogo";
import { railProjects } from "./work/homeView";
import { useWorkRead } from "./work/useWorkRead";
import { errText } from "./agents/agentsView";
import type { VoicePhase } from "./voice";
import type {
  ForgeCliStatus,
  Project,
  SessionNameProposal,
  RepoHit,
  TmuxCreateResult,
  WorktreeInfo,
} from "../shared/types";
import {
  type Attachment,
  type ModelSelection,
  guessMime,
  resolveActiveModel,
} from "./chatShared";

// Normalise the tmux:new-session / new-window response. The (merged) server
// returns { sessionId, windowIndex, projects }; tolerate an older server that
// returned just the projects array so submitting a draft never silently drops
// the first prompt.
function normalizeCreate(
  result: TmuxCreateResult | Project[],
): { name: string | null; sessionId: string | null; windowIndex: number | undefined; projects: Project[] } {
  if (Array.isArray(result)) {
    return { name: null, sessionId: null, windowIndex: undefined, projects: result };
  }
  return {
    name: result.name ?? null,
    sessionId: result.sessionId ?? null,
    windowIndex: result.windowIndex,
    projects: result.projects,
  };
}

// The window a create call opened in `sessionName` and the chat session id it
// carries: the id comes from the create result, with a window lookup fallback
// for older servers that return only the projects array. Shared by submit() and
// submitFanOut(), which both read the store AFTER the new session is applied.
function findCreatedWindow(
  createdNorm: ReturnType<typeof normalizeCreate>,
  sessionName: string,
) {
  const proj = useStore
    .getState()
    .projects.find((p) => p.tmuxSession === sessionName);
  const win =
    createdNorm.windowIndex != null
      ? proj?.windows.find((w) => w.index === createdNorm.windowIndex)
      : proj?.windows.find((w) => w.active) ?? proj?.windows[0];
  const sessionId = createdNorm.sessionId ?? win?.opencodeSessionId ?? null;
  return { win, sessionId };
}

// Upload one staged draft attachment and return its remote path, or null on
// failure. Shared by submit() and submitFanOut() so both creation paths run
// the exact same read+upload round-trip. The caller decides the abort.
export async function uploadDraftAttachment(
  projectName: string,
  a: { filename: string; file: File },
): Promise<string | null> {
  const rp = await window.api.uploadBuffer({
    projectName,
    filename: a.filename,
    buffer: a.file,
  });
  return rp ? rp : null;
}

type Props = {
  // The id of the store draft this composer edits (see NewSessionDraft). The
  // draft holds the persisted composer workspace; the active view renders this
  // screen while the draft is active.
  draftId: string;
  // Fired after a successful submit. The store has already navigated to the
  // new session; this lets the caller run any post-commit bookkeeping.
  onDone?: () => void;
};

type ZeroAction = {
  label: string;
  tone: "primary" | "default" | "ghost";
  onClick: () => void;
  disabled?: boolean;
  title?: string;
};

function ZeroStateActions({ actions, className }: { actions: ZeroAction[]; className?: string }) {
  return (
    <div className={"flex items-center flex-wrap gap-2" + (className ? " " + className : "")}>
      {actions.map((a) => (
        <Button key={a.label} tone={a.tone} onClick={a.onClick} disabled={a.disabled} title={a.title}>
          {a.label}
        </Button>
      ))}
    </div>
  );
}

export function NewSessionScreen({ draftId, onDone }: Props) {
  // Per-row lifecycle for the repo-probe batch setup (BET-787 [S8]).
  type RowPhase = "idle" | "queued" | "creating" | "ready" | "error";
  type CreatedSession = { name: string; windowIndex: number | undefined };

  // The draft this composer edits. The App only ever renders this screen for a
  // draft that exists (activeDraftId always points at a live draft), so a
  // missing draft is unreachable in practice; the guard keeps TypeScript's
  // narrowing happy and safely no-ops on the impossible case.
  const draft = useStore((s) => s.drafts.find((d) => d.id === draftId));
  if (!draft) return null;
  const refresh = useStore((s) => s.refresh);
  const setActive = useStore((s) => s.setActive);
  const activateWindow = useStore((s) => s.activateWindow);
  const applyProjects = useStore((s) => s.applyProjects);
  const updateDraft = useStore((s) => s.updateDraft);
  const dismissDraft = useStore((s) => s.dismissDraft);
  const setAutoSubmitPrompt = useStore((s) => s.setAutoSubmitPrompt);
  const deactivatedMainModels = useStore((s) => s.deactivatedMainModels);
  const optInModels = useStore((s) => s.optInModels);
  const optInModel = useStore((s) => s.optInModel);
  const existingProjects = useStore((s) => s.projects);

  const projectName =
    draft.mode === "new-project" ? null : draft.mode.projectName;
  const isNewProject = projectName === null;
  // WS11 D5: naming is the box's. An older box can't name a new project (an unsafe name would be
  // silently rewritten by tmux), so creating one is disabled with the note.
  const namingCapability = useBoxCapability("sessions-naming-1");
  // A new project needs the box to name it: blocked until the box is KNOWN to (an older box answers false; while the
  // list is still unknown a create could strand a half-made session on an older box).
  const namingBlocked = isNewProject && namingCapability !== true;
  const namingChecking = isNewProject && namingCapability === null;
  // WS11 D5 (S8): clone errors, kinds and the destination are the box's; an older box can't clone from here.
  const cloneBlocked = useBoxCapability("forge-clone-view-1") === false;

  // ---- your projects (the "+" screen only; capability `project-start-1`) ----
  const offers = useBoxCapability("project-start-1") === true && isNewProject;
  const [projectsAttempt, setProjectsAttempt] = useState(0);
  // the sidebar's own two reads: its names, order and marks
  const home = useWorkRead(offers ? () => window.api.workHome() : null, `${offers}:${projectsAttempt}`);
  const counts = useWorkRead(offers ? () => window.api.workCounts() : null, `${offers}:${projectsAttempt}`);
  const chosenProject = !offers || draft.scratch ? null : (draft.startProject ?? null);
  // no projects, or an older box: exactly the screen as it was
  const plain = !offers || (home.data?.projects.length === 0 && !chosenProject);
  const railList = railProjects(home.data, counts.data);
  const projectsRead: ProjectsRead = home.data
    ? { state: "ready", projects: railList }
    : home.error
      ? { state: "failed", retry: () => setProjectsAttempt((n) => n + 1) }
      : { state: "loading" };
  // the box is being asked about a picked folder, or couldn't say: nothing can be sent
  const [check, setCheck] = useState<"wait" | "fail" | null>(null);
  const [busyProject, setBusyProject] = useState<string | null>(null);
  // only the latest question's answer counts
  const askRef = useRef(0);
  const screenRef = useRef<HTMLDivElement>(null);
  const focusRef = useRef<"message" | "list" | null>(null);

  // ---- local (non-persisted) UI state ----
  const [pickerOpen, setPickerOpen] = useState(false);
  // What the folder picker is editing right now: the composer's cwd ("cwd",
  // today's behaviour) or the scratch root ("root", BET-1093). Default "cwd".
  const [pickerTarget, setPickerTarget] = useState<"cwd" | "root">("cwd");
  const [worktrees, setWorktrees] = useState<WorktreeInfo[] | null>(null);
  const [isGitRepo, setIsGitRepo] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // "@agent" suggestions (Agents Phase 1): the first message can hand the task to an agent.
  const { agents: packageAgents } = usePackageAgents();
  const [caret, setCaret] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const mention = mentionDismissed ? null : agentMentionQuery(draft.input, caret);
  const mentionMatches = mention ? matchAgents(packageAgents, mention.query) : [];
  const pickMention = (slug: string) => {
    if (!mention) return;
    const next = insertAgentMention(draft.input, mention.start, caret, slug);
    updateDraft(draftId, { input: next.text });
    setCaret(next.caret);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.caret, next.caret);
      }
    });
  };
  // Hidden picker backing the attach button (BET-1124). The draft has no
  // sessionId yet, so it uses its own input rather than the manta-attach-files
  // bridge (which targets a live session's composer).
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Drop-to-attach state (BET-1204): a dotted "Drop to attach" overlay shows
  // while files are dragged over the screen. dragDepth unwinds nested-element
  // crossings so the overlay only clears when the pointer leaves the screen.
  const [dragHover, setDragHover] = useState(false);
  const dragDepth = useRef(0);

  // Stage files a user picks into the draft's attachments. Upload is deferred
  // to submit() — once the destination session/window name exists.
  const onFiles = (files: FileList | null) => {
    if (!files?.length) return;
    const newAttachments = Array.from(files).map((f) => {
      const mime = f.type || guessMime(f.name);
      return {
        id: `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        filename: f.name,
        mime,
        file: f,
      };
    });
    updateDraft(draftId, {
      attachments: [...draft.attachments, ...newAttachments],
    });
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // ---- drop-to-attach (BET-1204) ----
  // A drop feeds the EXACT same path as the paperclip button: onFiles →
  // draft.attachments → deferred upload by submit()/submitFanOut(). Zero new
  // upload, zero new staging, zero new data path — a pure drag affordance
  // layered on the existing attach code.
  const onDragEnter = (e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    dragDepth.current++;
    setDragHover(true);
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    // Nested-element crossing: only clear once the depth unwinds to zero.
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragHover(false);
  };
  const onDrop = (e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragHover(false);
    onFiles(e.dataTransfer.files);
  };

  // ---- repo probe (BET-787): the new-project zero state ----
  // Probe the box for git repos + the gh CLI. The scan is purely additive: if
  // it fails or is unavailable we degrade to exactly today's behaviour (the
  // folder picker), never a state worse than the one the screen used to have.
  const [probePending, setProbePending] = useState(false);
  const [probeFailed, setProbeFailed] = useState(false);
  const [probeRepos, setProbeRepos] = useState<RepoHit[]>([]);
  const [cliStatus, setCliStatus] = useState<ForgeCliStatus | null>(null);
  // The box's $HOME from the probe, used to render a no-remote repo under the
  // home dir as `~/…` instead of the absolute path (describeRepoRow).
  const [homeDir, setHomeDir] = useState<string | null>(null);
  // The box's proposal for where new workspaces go (forge:probe → proposedRoot; WS11 D5 / S3).
  const [proposedRoot, setProposedRoot] = useState("");
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  // The user chose a project or a folder (Browse, a repository, or a worktree
  // fan-out) → render the composer for it.
  const [browseChosen, setBrowseChosen] = useState(false);
  // Per-row batch progress (BET-787 [S8]): "queued" / "creating…" / "ready" /
  // "error". Partial failure is legible and does not abort the batch.
  const [rowPhase, setRowPhase] = useState<Record<string, RowPhase>>({});
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const createdRef = useRef<CreatedSession[]>([]);
  const errorPathsRef = useRef<Set<string>>(new Set());
  // True once a batch has run and we're showing the per-row results view (with
  // errors + retry) instead of the pre-setup list. On all-success we navigate
  // away immediately, so this view only lingers when at least one row failed.
  const [batchDone, setBatchDone] = useState(false);

  // BET-796: whether the GitHub clone flow ([S5]-[S7]/[E2]/[E3]) is open in
  // place of the zero-state content. Opened from "Clone from GitHub…".
  const [cloneOpen, setCloneOpen] = useState(false);

  // All probe rows are local (they already exist on disk); a later forge issue
  // adds clone rows and those must land `local: false` via the same shape.
  const rows = useMemo<RepoRow[]>(
    () => probeRepos.map((r) => ({ ...r, local: true })),
    [probeRepos],
  );
  const hasFailed = rows.some((r) => rowPhase[r.path] === "error");

  useEffect(() => {
    if (!isNewProject) return;
    let cancelled = false;
    setProbePending(true);
    setProbeFailed(false);
    setProbeRepos([]);
    setCliStatus(null);
    setHomeDir(null);
    setProposedRoot("");
    setBrowseChosen(false);
    askRef.current++;
    setCheck(null);
    setBusyProject(null);
    setChecked(new Set());
    setRowPhase({});
    setRowError({});
    setBatchDone(false);
    createdRef.current = [];
    errorPathsRef.current = new Set();
    if (typeof window.api.forgeProbe === "function") {
      window.api
        .forgeProbe()
        .then((res) => {
          if (cancelled) return;
          setProbePending(false);
          setProbeRepos(res?.repos ?? []);
          setCliStatus(res?.cli ?? null);
          setHomeDir(res?.homeDir ?? null);
          setProposedRoot(res?.proposedRoot ?? "");
        })
        .catch(() => {
          if (cancelled) return;
          setProbePending(false);
          setProbeFailed(true);
        });
    } else {
      // Probe not wired on this client (e.g. unpaired) — degrade gracefully.
      setProbePending(false);
      setProbeFailed(true);
    }
    return () => { cancelled = true; };
  }, [isNewProject, draftId]);

  const zeroState = zeroStateMode({
    probePending,
    probeFailed,
    repos: probeRepos,
  });

  const toggleRow = (path: string, on: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  // Land on the given created session: setActive + box-side select-window +
  // dismiss the draft, leaving the composer empty (never auto-submit a prompt).
  const landIn = async (entry: CreatedSession) => {
    const proj = useStore.getState().projects.find((p) => p.tmuxSession === entry.name);
    const win =
      entry.windowIndex != null
        ? proj?.windows.find((w) => w.index === entry.windowIndex)
        : proj?.windows.find((w) => w.active) ?? proj?.windows[0];
    const idx = win?.index ?? entry.windowIndex ?? 0;
    try {
      await activateWindow(entry.name, idx);
    } catch {
      setActive(entry.name, idx);
    }
    dismissDraft(draftId);
    onDone?.();
  };

  // Create one repo's workspace, tracking per-row progress. Partial failure
  // surfaces but never aborts the batch (submitFanOut's rule).
  const createRow = async (row: RepoRow, createdOut: CreatedSession[]) => {
    setRowPhase((p) => ({ ...p, [row.path]: "creating" }));
    setRowError((e) => {
      const n = { ...e };
      delete n[row.path];
      return n;
    });
    try {
      // The box names the session (tmux-safe, unique, allocated under one lock) and returns the name.
      const res = await window.api.tmuxNewSession({
        nameHint: row.path,
        cwd: row.path,
        windowName: "default",
        chatMode: true,
        createDir: false,
      });
      const norm = normalizeCreate(res);
      applyProjects(norm.projects);
      if (!norm.name) throw new Error("The box didn't report the new session's name.");
      const entry: CreatedSession = { name: norm.name, windowIndex: norm.windowIndex };
      createdOut.push(entry);
      errorPathsRef.current.delete(row.path);
      setRowPhase((p) => ({ ...p, [row.path]: "ready" }));
    } catch (e) {
      errorPathsRef.current.add(row.path);
      setRowPhase((p) => ({ ...p, [row.path]: "error" }));
      setRowError((err) => ({
        ...err,
        [row.path]: e instanceof Error ? e.message : String(e),
      }));
    }
  };

  // "Set up N workspaces": create one session per checked repo, in order
  // (most-recent-first). When every checked repo lands, navigate to the most
  // recently touched success and dismiss. Partial failure stays on the screen
  // with the errored row visible + retryable (done via "Done").
  const setupWorkspaces = async () => {
    if (sending || namingBlocked) return;
    const chosen = rows.filter((r) => checked.has(r.path));
    if (chosen.length === 0) return;
    setSending(true);
    setBatchDone(true);
    setError(null);
    createdRef.current = [];
    errorPathsRef.current = new Set();
    setRowPhase(Object.fromEntries(chosen.map((r) => [r.path, "queued"])));
    setRowError({});
    for (const r of chosen) {
      await createRow(r, createdRef.current);
    }
    const created = createdRef.current;
    setSending(false);
    if (created.length > 0 && errorPathsRef.current.size === 0) {
      // All succeeded → land in the most recently touched success.
      await landIn(created[0]);
    }
  };

  // Retry a single failed row (same partial-failure path). When the retry
  // clears the last error and something was created, proceed as normal.
  const retryRow = async (row: RepoRow) => {
    await createRow(row, createdRef.current);
    if (errorPathsRef.current.size === 0 && createdRef.current.length > 0) {
      await landIn(createdRef.current[0]);
    }
  };

  // Leave the partial-failure results view: land in the most recent success,
  // or just dismiss the draft (the App re-creates the zero-state draft) when
  // nothing was created.
  const finishSetup = async () => {
    if (createdRef.current.length > 0) {
      await landIn(createdRef.current[0]);
    } else {
      dismissDraft(draftId);
      onDone?.();
    }
  };

  // BET-796: hand off from the GitHub clone flow. The clone component only
  // produced directories on disk; creating the workspaces reuses the SAME batch
  // creation as the repo probe (createRow) — one code path, no duplicate.
  const setupCloned = async (paths: string[]) => {
    const cloneRows: RepoRow[] = paths.map((p) => ({ path: p, local: true } as RepoRow));
    if (cloneRows.length === 0) {
      setCloneOpen(false);
      return;
    }
    setSending(true);
    setBatchDone(true);
    setError(null);
    createdRef.current = [];
    errorPathsRef.current = new Set();
    setRowPhase(Object.fromEntries(cloneRows.map((r) => [r.path, "queued"])));
    setRowError({});
    // Merge the now-local clones into the probe list so the [S8]-style results
    // view shows per-row progress / retry just like probed repos.
    setProbeRepos((prev) => [...prev, ...cloneRows]);
    setCloneOpen(false);
    for (const r of cloneRows) {
      await createRow(r, createdRef.current);
    }
    const created = createdRef.current;
    setSending(false);
    if (created.length > 0 && errorPathsRef.current.size === 0) {
      await landIn(created[0]);
    }
  };

  // The proposed workspace root: the box's real home dir + `/projects`, or the
  // common parent of the repos the probe found when they share one. One memo,
  // two consumers — the GitHub clone root [S6] and scratch mode's `scratchRoot`
  // (BET-1093). Editable inside the picker. When homeDir is unknown the root is
  // empty and callers stay disabled — never invent a fallback string.
  const proposedWorkspaceRoot = proposedRoot;

  // BET-1093: "Start from scratch" — flip this draft into scratch mode and name
  // it immediately (generation is local + instant, so the composer never opens
  // with an empty-name state and Create is never blocked on naming).
  const startScratch = () => {
    askRef.current++;
    setCheck(null);
    setError(null);
    setBusyProject(null);
    updateDraft(draftId, {
      scratch: true,
      startProject: null,
      projectName: generateProjectName(),
      scratchRoot: proposedWorkspaceRoot,
    });
  };

  // The scratch folder name and its one hint ("needs a letter or number" / "x already exists —
  // will create x-2") are the BOX's (`sessions:propose-name`, WS11 D5 / S1), previewed on a
  // 250 ms debounce. It is only a preview — the create re-checks — so a failed or pending
  // read never blocks the button: null = "not known yet".
  const [scratchProposal, setScratchProposal] = useState<SessionNameProposal | null>(null);
  useEffect(() => {
    if (!draft.scratch) {
      setScratchProposal(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      window.api
        .sessionsProposeName({ kind: "scratch", hint: draft.projectName, root: draft.scratchRoot })
        .then((p) => {
          if (!cancelled) setScratchProposal(p);
        })
        .catch(() => {
          if (!cancelled) setScratchProposal(null);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [draft.scratch, draft.projectName, draft.scratchRoot]);
  const scratchFolder = scratchProposal?.name ?? "";
  const scratchCreatable = scratchProposal ? scratchProposal.name !== "" : draft.projectName.trim() !== "";

  // Model state — the SHARED cached catalog (same hook as ChatPanel), so the
  // picker renders its last-known models synchronously on remount instead of
  // flashing empty while a fresh fetch runs. The shared module carries the
  // same pre-pairing httpApi-only guard this screen's old local fetch had.
  const { models, defaultModel: opencodeDefault } = useModelCatalog();
  const configDefault = useStore((s) => s.defaultModel);
  const serverDefault = configDefault ?? opencodeDefault;

  // Active model object for the usage dial + model menu. Resolved through the
  // same shared path ChatPanel uses so the welcome composer and a session
  // never disagree about which model is active.
  const activeModel = useMemo(
    () => resolveActiveModel(models, draft.model, serverDefault),
    [models, draft.model, serverDefault],
  );

  // Plan mode availability comes from the shared box-level agent catalog
  // (same source as a real session's composer), resolved against the draft's
  // own plan flag. The chip drives draft.plan, which submit() carries into the
  // created session's first turn.
  const { agents } = useAgentCatalog();
  const plan = useMemo(
    () => resolvePlanToggle(agents, draft.plan),
    [agents, draft.plan],
  );

  // Trust row: chatAutoAllow is a single global config value — flipping it
  // here flips it everywhere (no per-draft copy; a draft isn't a session).
  const chatAutoAllow = useStore((s) => s.chatAutoAllow);
  const setChatAutoAllow = useStore((s) => s.setChatAutoAllow);

  // ---- resolve cwd for new-session mode ----
  // In new-session mode, the cwd defaults to the project's cwd (inherited
  // server-side). The user can still browse to a subfolder.
  useEffect(() => {
    if (!isNewProject && projectName && !draft.cwd) {
      const proj = existingProjects.find((p) => p.tmuxSession === projectName);
      const dir = proj?.defaultCwd || proj?.windows[0]?.paneCurrentPath || "";
      if (dir) updateDraft(draftId, { cwd: dir });
    }
  }, [isNewProject, projectName, existingProjects, draft.cwd, draftId, updateDraft]);

  // ---- choosing where the work goes ----
  const showComposerFor = () => {
    focusRef.current = "message";
    setBrowseChosen(true);
  };

  const pickProject = async (slug: string) => {
    setError(null);
    const ask = ++askRef.current;
    setCheck(null);
    // the same choice again: folder and branch stay as they were
    if (draft.startProject?.slug === slug && !draft.scratch && draft.cwd !== "~") {
      setBusyProject(null);
      showComposerFor();
      return;
    }
    setBusyProject(slug);
    try {
      const t = await window.api.projectsStartTarget({ project: slug });
      if (ask !== askRef.current) return;
      updateDraft(draftId, {
        startProject: t.project,
        cwd: t.folder,
        scratch: false,
        wantWorktree: useStore.getState().worktreePerSession ?? true,
        worktreeBranch: "worktree",
      });
      showComposerFor();
    } catch (e) {
      if (ask === askRef.current) setError(errText(e));
    } finally {
      if (ask === askRef.current) setBusyProject(null);
    }
  };

  /** A folder was picked: on a box that can, ask which project it belongs to (never guessed, and a failed check never makes a new project). */
  const pickFolder = async (path: string) => {
    setError(null);
    setBusyProject(null);
    const ask = ++askRef.current;
    showComposerFor();
    if (!offers) {
      setCheck(null);
      updateDraft(draftId, { cwd: path, startProject: null });
      return;
    }
    updateDraft(draftId, { cwd: path, startProject: null, scratch: false, wantWorktree: false });
    setCheck("wait");
    try {
      const t = await window.api.projectsStartTarget({ directory: path });
      if (ask !== askRef.current) return;
      updateDraft(draftId, { startProject: t.project && { ...t.project, picked: true } });
      setCheck(null);
    } catch (e) {
      if (ask !== askRef.current) return;
      setCheck("fail");
      // the box's "Try again." is what the Retry button beside it says
      setError(errText(e).replace(/\s*Try again\.$/, ""));
    }
  };

  const backToChoice = () => {
    askRef.current++;
    setCheck(null);
    setError(null);
    setBusyProject(null);
    setChecked(new Set());
    focusRef.current = "list";
    if (draft.scratch) updateDraft(draftId, { scratch: false });
    setBrowseChosen(false);
  };

  // after a choice the message has the focus; after going back, the chosen project's row
  useEffect(() => {
    const want = focusRef.current;
    if (!want) return;
    if (want === "message") {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    } else {
      const rows = [...(screenRef.current?.querySelectorAll<HTMLElement>("[data-pick]") ?? [])];
      const li = rows.find((r) => r.dataset.pick === draft.startProject?.slug) ?? rows[0];
      li?.querySelector<HTMLElement>('[role="button"]')?.focus();
    }
    focusRef.current = null;
  });

  // ---- probe git state for the current cwd ----
  useEffect(() => {
    if (!draft.cwd || draft.cwd === "~") {
      setIsGitRepo(false);
      setWorktrees(null);
      return;
    }
    let cancelled = false;
    window.api
      .gitListWorktrees(draft.cwd)
      .then((wts) => {
        if (cancelled) return;
        setWorktrees(wts);
        setIsGitRepo(Array.isArray(wts) && wts.length > 0);
      })
      .catch(() => {
        if (cancelled) return;
        setIsGitRepo(false);
        setWorktrees(null);
      });
    return () => { cancelled = true; };
  }, [draft.cwd]);

  const branchName = useMemo(() => {
    if (!worktrees || worktrees.length === 0) return null;
    return worktrees[0]?.branch ?? null;
  }, [worktrees]);

  // ---- voice (simplified: just insert transcribed text) ----
  const voiceRecorder = useVoiceRecorder({
    onComplete: async ({ blob, mime }) => {
      try {
        const buffer = await blob.arrayBuffer();
        const res = await window.api.voiceTranscribe({ buffer, mime });
        const text = res.text.trim();
        if (!text) return;
        const prev = useStore.getState().drafts.find((d) => d.id === draftId)?.input ?? "";
        const sep = prev && !prev.endsWith(" ") ? " " : "";
        updateDraft(draftId, { input: prev + sep + text });
        requestAnimationFrame(() => {
          const el = inputRef.current;
          if (el) {
            el.focus();
            const end = el.value.length;
            el.setSelectionRange(end, end);
          }
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    onError: (err: Error) => setError(err.message),
    onEmpty: () => {},
  });
  const voicePhase: VoicePhase = voiceRecorder.phase;
  const voiceRecording = voicePhase === "recording" || voicePhase === "requesting";
  const groqApiKey = useStore((s) => s.groqApiKey);
  const voiceEnabled = !!groqApiKey && typeof MediaRecorder !== "undefined";

  // ---- submit: create session + hand the first prompt to the real panel ----
  //
  // Creates the session (tmux window/session + opencode session + stamp) in
  // one RPC, then queues the first prompt (store autoSubmitPrompt) and
  // navigates to the new session. The App's persistent ChatPanel mounts, sees
  // the queued prompt, and sends it through its OWN submit path — so the user
  // message + running indicator appear reliably in the real transcript view.
  // Everything is driven by the server's returned window identity (no name
  // lookup, no transient panel, no depending on extra server fields).
  const submit = async () => {
    if (sending || namingBlocked || check) return;
    const text = draft.input.trim();
    if (!text && !draft.scratch) return;
    setSending(true);
    setError(null);

    try {
      // Scratch mode: create the empty project directory first (the server
      // slugifies + de-dups the name and returns the real absolute path). Its
      // `createDir` must NOT ride the session call below — the dir exists now.
      let scratchPath: string | undefined;
      if (draft.scratch) {
        const res = await window.api.projectCreateScratch({
          root: draft.scratchRoot,
          name: draft.projectName,
        });
        scratchPath = res.path;
      }
      // A project you have: ask where its workspace is NOW (it may have been opened or closed since it was picked). Before the worktree, so a refusal
      // leaves nothing behind.
      const at = chosenProject ? await window.api.projectsStartTarget({ project: chosenProject.slug }) : null;
      // Resolve folder + (optionally) a fresh worktree once, up front. The
      // worktree block is entirely skipped in scratch mode (nothing to branch
      // from).
      let worktreePath: string | undefined;
      // Asked here: a send can come before the screen's own git check of this folder has answered.
      if (!draft.scratch && draft.wantWorktree && (await window.api.gitListWorktrees(draft.cwd)).length > 0) {
        const wt = await window.api.gitAddWorktree({ cwd: draft.cwd, name: draft.worktreeBranch });
        worktreePath = wt.path;
      }
      const dir = scratchPath ?? worktreePath ?? draft.cwd;
      // The workspace the conversation opens in; null: a new one is made (a new project, or a project with none open).
      const workspace = isNewProject ? (at?.tmuxSession ?? null) : projectName;
      // The session name comes from the REAL directory (the server may have
      // suffixed / slugified the scratch name) — the folder is the truth; the box turns it
      // into the final tmux-safe, unique name and returns it (WS11 D5).
      const created = !workspace
        ? await window.api.tmuxNewSession({
            nameHint: at ? at.folder : dir,
            cwd: dir,
            windowName: at ? promptWindowName(text) : "default",
            chatMode: true,
            ...(worktreePath || draft.scratch || at ? {} : { createDir: true }),
          })
        : await window.api.tmuxNewWindow({
            sessionName: workspace,
            windowName: promptWindowName(text),
            cwd: dir,
            chatMode: true,
            ...(worktreePath ? { worktreePath } : {}),
          });
      const createdNorm = normalizeCreate(created);
      applyProjects(createdNorm.projects);
      const sessionName = workspace ?? createdNorm.name;
      if (!sessionName) throw new Error("The box didn't report the new session's name.");

      const { win, sessionId } = findCreatedWindow(createdNorm, sessionName);

      // Queue the first prompt for the App-mounted ChatPanel (which auto-submits
      // it through its own optimistic path) and navigate to the new session.
      // The plan flag rides the same one-shot channel so the draft's plan mode
      // lands on the session's FIRST turn (see ChatPanel's autoSubmit effect).
      // Only queue when there IS a prompt — scratch mode may submit empty.
      if (sessionId && text) {
        // BET-1124: upload staged files into the new project's uploads dir,
        // then pass them to the panel's auto-submit so the first prompt carries
        // them. A failed
        // upload aborts the whole send — no session left without its files.
        const attachments: Attachment[] = [];
        for (const a of draft.attachments) {
          const rp = await uploadDraftAttachment(sessionName, a);
          if (rp) {
            attachments.push({
              id: a.id,
              filename: a.filename,
              mime: a.mime,
              remotePath: rp,
              status: "ready",
              source: "drop",
            });
          } else {
            setError("Failed to upload " + a.filename);
            setSending(false);
            return;
          }
        }
        setAutoSubmitPrompt({
          sid: sessionId,
          text,
          model: draft.model ?? undefined,
          plan: draft.plan,
          attachments,
        });
      }
      // Navigate to the new session (setActive + box-side select-window so the
      // PTY follows) — one store action shared with the sidebar/jump flows.
      if (win) {
        try {
          await activateWindow(sessionName, win.index);
        } catch { /* non-fatal */ }
      } else {
        setActive(sessionName, createdNorm.windowIndex);
      }
      // Abandon the draft — it is now a real session.
      dismissDraft(draftId);
      onDone?.();
    } catch (e) {
      setSending(false);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // ---- fan-out submit: one session, one window per worktree ----
  // Each window is named worktreeName(w) (path basename, not branch) — so
  // "webapp" not "main" shows in the sidebar. The first prompt goes to the
  // first window.
  const submitFanOut = async (baseCwd: string, wts: WorktreeInfo[]) => {
    if (sending || namingBlocked) return;
    const text = draft.input.trim();
    setSending(true);
    setError(null);
    try {
      const [first, ...rest] = wts;
      // The folder of a project whose workspace is open: the copies open there, never in a second workspace.
      const workspace = offers ? (await window.api.projectsStartTarget({ directory: baseCwd })).tmuxSession : null;
      const firstWindow = { cwd: first.path, windowName: worktreeName(first), chatMode: true };
      const created = workspace
        ? await window.api.tmuxNewWindow({ sessionName: workspace, ...firstWindow })
        : await window.api.tmuxNewSession({ nameHint: baseCwd, ...firstWindow });
      const sessionName = workspace ?? normalizeCreate(created).name;
      if (!sessionName) throw new Error("The box didn't report the new session's name.");
      for (const w of rest) {
        try {
          await window.api.tmuxNewWindow({
            sessionName,
            windowName: worktreeName(w),
            cwd: w.path,
            chatMode: true,
          });
        } catch (e) {
          // Surface but don't abort — partial fan-out beats undoing halfway.
          setError(e instanceof Error ? e.message : String(e));
        }
      }

      await refresh();

      // The initial window of the new session is the created window.
      const createdNorm = normalizeCreate(created);
      const { win, sessionId } = findCreatedWindow(createdNorm, sessionName);

      if (win) {
        try {
          await activateWindow(sessionName, win.index);
        } catch { /* non-fatal */ }
      } else {
        setActive(sessionName, createdNorm.windowIndex);
      }

      if (sessionId && text) {
        // 6th param is the agent. Fan-out can't use the autoSubmit channel (it
        // sends directly), so resolve the plan agent here exactly as ChatPanel
        // does (plan.available && plan.on) so the two paths cannot diverge.
        // BET-1124: upload staged files against the new session and pass them
        // as attachments so fan-out doesn't silently drop them.
        const attachments: { remotePath: string; mime: string; filename?: string }[] = [];
        for (const a of draft.attachments) {
          const rp = await uploadDraftAttachment(sessionName, a);
          if (rp) {
            attachments.push({ remotePath: rp, mime: a.mime, filename: a.filename });
          } else {
            setError("Failed to upload " + a.filename);
            setSending(false);
            return;
          }
        }
        const pick = pickAgentDispatch(text, packageAgents);
        if (pick) {
          await window.api.agentsDispatch({ sessionId, directory: first.path, slug: pick.slug, ...agentTaskRequest(text, attachments) });
          dismissDraft(draftId);
          onDone?.();
          return;
        }
        await window.api.opencodePrompt(
          sessionId,
          text,
          draft.model ?? undefined,
          attachments,
          undefined,
          plan.available && plan.on ? plan.agent : undefined,
        );
      }

      dismissDraft(draftId);
      onDone?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSending(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionMatches.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setMentionIdx((i) => (i + d + mentionMatches.length) % mentionMatches.length);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        pickMention(mentionMatches[Math.min(mentionIdx, mentionMatches.length - 1)].slug);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionDismissed(true);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      dismissDraft(draftId);
      return;
    }
  };

  const folderLabel = useMemo(() => {
    if (!draft.cwd || draft.cwd === "~") return "Home";
    const parts = draft.cwd.split("/").filter(Boolean);
    return parts[parts.length - 1] || draft.cwd;
  }, [draft.cwd]);

  // Empty state (BET-445): new-project mode opens on "~", which is never a
  // git repo, so the worktree intent can't be honored yet. Render the chip
  // unchecked and enabled so the picker can choose a folder first.
  const emptyWorktree = isNewProject && !isGitRepo && !chosenProject;
  // A repo with no commits has nothing to branch from. The worktree checkbox
  // no longer renders in scratch mode, so there's no scratch guard needed.
  const worktreeChipEnabled = emptyWorktree || isGitRepo;

  // The repo-probe zero state is the NEW-project zero state only. The
  // new-session-in-an-existing-project variant keeps today's composer
  // untouched, and the "Browse for a folder…" escape from the zero state lands
  // back on today's composer once a folder is picked (degrades to exactly
  // today's behaviour, never a state worse than before the probe existed).
  const showComposer = !isNewProject || browseChosen || draft.scratch;

  // Send-button affordance: "Create workspace" when the composer is in scratch
  // mode with an empty prompt (the action creates the project), otherwise the
  // standard "Start a session".
  const createLabel = draft.scratch && !draft.input.trim() ? "Create workspace" : "Start a session";
  // One hint slot for the scratch name: either it cannot produce a folder at
  // all, or it collides with something already under the root. Never both.
  const scratchHint = draft.scratch ? (scratchProposal?.hint ?? null) : null;

  const waiting = draft.input.trim() || draft.attachments.length > 0 ? { text: draft.input.trim(), files: draft.attachments.length } : null;
  // repositories that are already one of your projects aren't offered again (only a box that knows projects marks them)
  const newRows = rows.filter((r) => !r.project);
  const repoSentence = probePending
    ? "Looking for repositories on your server…"
    : probeFailed
      ? "Couldn’t scan for repositories. Point Manta at a folder instead."
      : newRows.length === 0
        ? "No other repositories to set up."
        : newRows.length === 1
          ? "Found 1 repository that isn’t a project yet."
          : `Found ${newRows.length} repositories that aren’t projects yet.`;

  // what the project chip says (only where your projects are offered)
  const chipWords = check === "wait" ? "Checking…" : check === "fail" ? "Choose a project" : (chosenProject?.name ?? "New project");
  const chipLogo = chosenProject && !check ? railList.find((p) => p.slug === chosenProject.slug)?.logo : undefined;
  const projectChip = plain ? null : (
    <Chip onClick={backToChoice} label={`Project: ${chipWords}. Change`} title={`${chipWords}. Click to choose another; your message is kept`}>
      {chipLogo && <StatusLogo state={chipLogo} still />}
      <span className="truncate max-w-[200px]">{chipWords}</span>
      <ChevronDown size={13} className="shrink-0 text-text-faint" aria-hidden="true" />
    </Chip>
  );
  const composerSentence: ReactNode = plain
    ? "Start a session on any folder your server can see."
    : check === "wait"
      ? "Checking which project this folder belongs to…"
      : check === "fail"
        ? "Check again, or choose a project."
        : chosenProject
          ? chosenProject.picked
            ? <>This folder belongs to <b>{chosenProject.name}</b>. Your message starts a new chat there.</>
            : <>Your message starts a new chat in <b>{chosenProject.name}</b>.</>
          : <>Your message starts a new project in <b>{folderLabel}</b>.</>;

  // ---- one repository row, and the footer of a set-up under way (both new-project screens) ----
  const batchRow = (r: RepoRow) => (
    <ListRow
      key={r.path}
      leading={
        <StatusDot
          tone={
            rowPhase[r.path] === "ready"
              ? "ok"
              : rowPhase[r.path] === "creating"
                ? "running"
                : rowPhase[r.path] === "error"
                  ? "error"
                  : "idle"
          }
        />
      }
      name={<span className="truncate">{r.name}</span>}
      secondary={
        rowPhase[r.path] === "error" ? (
          <span className="truncate text-danger">{rowError[r.path]}</span>
        ) : (
          <span className="truncate">
            {rowPhase[r.path] === "ready" ? "ready" : rowPhase[r.path] === "creating" ? "creating…" : "queued"}
          </span>
        )
      }
      trailing={
        rowPhase[r.path] === "error" ? (
          <Button tone="default" onClick={() => void retryRow(r)}>
            Retry
          </Button>
        ) : undefined
      }
    />
  );
  const setupRow = (r: RepoRow) => (
    <ListRow
      key={r.path}
      leading={
        <Checkbox
          checked={checked.has(r.path)}
          onChange={(v) => toggleRow(r.path, v)}
          ariaLabel={`Set up ${r.name}`}
        />
      }
      name={<span className="truncate">{r.name}</span>}
      secondary={<span className="truncate">{describeRepoRow(r, homeDir)}</span>}
      trailing={<span>{r.lastCommitAt ? formatAge(Date.now() - r.lastCommitAt) : "—"}</span>}
      onClick={() => toggleRow(r.path, !checked.has(r.path))}
      title={r.originUrl ? undefined : r.path}
    />
  );
  const batchFooter =
    !sending && hasFailed ? (
      <div className="flex items-center flex-wrap gap-2 mt-3">
        <Button tone="primary" onClick={() => void finishSetup()}>
          Done
        </Button>
      </div>
    ) : (
      <div className="flex items-center flex-wrap gap-2 mt-3">
        <span className="text-meta text-text-faint">Setting up workspaces…</span>
      </div>
    );

  return (
    // data-screen is the visual harness's handle on this screen (see
    // scripts/visual/screens.mjs). One stable attribute per screen root, so
    // the harness never depends on a class name or DOM position.
    <div
      ref={screenRef}
      data-screen="welcome"
      className="h-full flex flex-col items-center justify-center px-8 relative"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* Drop-to-attach overlay (BET-1204): dotted border + tinted bg only
          while files are over the screen. pointer-events-none so the inner
          DOM still receives the drop (the overlay never intercepts it). */}
      {dragHover && (
        <div
          className="absolute inset-0 z-30 pointer-events-none rounded-md border-2 border-dashed flex items-center justify-center"
          style={{
            borderColor: "var(--accent)",
            backgroundColor: "var(--accent-bg)",
          }}
        >
          <span className="text-body text-text" style={{ color: "var(--accent)" }}>
            Drop to attach
          </span>
        </div>
      )}
      {cloneOpen ? (
        <CloneFromGitHub
          defaultRoot={proposedWorkspaceRoot}
          onCancel={() => setCloneOpen(false)}
          onCloned={(paths) => void setupCloned(paths)}
        />
      ) : (
      <div className="w-full max-w-[720px] rounded-xl border border-border-subtle bg-bg-elev px-6 py-10 flex flex-col gap-2">
        {showComposer ? (
        <>
        <div className="text-center space-y-1 mb-4">
          {draft.scratch ? (
            <>
              <h1 className="text-display font-bold tracking-tight text-text">Start something new</h1>
              <p className="text-body text-text-faint">
                Name it whatever you like — we picked one to get you going.
              </p>
            </>
          ) : (
            <>
              <h1 className="text-display font-bold tracking-tight text-text">What's up next?</h1>
              <p className="text-body text-text-faint">{composerSentence}</p>
            </>
          )}
        </div>

        {/* Chip row — in scratch mode ONLY the name input renders; a brand-new
            empty directory has no branch and nothing to branch from, so there
            is no folder chip, no branch chip and no worktree checkbox. */}
        <div className="self-start flex flex-col gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          {projectChip}
          {draft.scratch ? (
            <input
              value={draft.projectName}
              onChange={(e) => updateDraft(draftId, { projectName: e.target.value })}
              spellCheck={false}
              className="h-8 w-[240px] rounded-md border border-accent bg-bg-soft px-3 text-meta text-text outline-none focus:border-accent"
              placeholder="Project name"
              aria-label="Project name"
            />
          ) : (
            <>
              <Chip
                onClick={() => {
                  setPickerTarget("cwd");
                  setPickerOpen(true);
                }}
                title={draft.cwd || "Select folder"}
              >
                <FolderIcon size={13} className="shrink-0 text-text-muted" aria-hidden="true" />
                <span className="truncate max-w-[200px]">{folderLabel}</span>
                <ChevronDown size={13} className="shrink-0 text-text-faint" aria-hidden="true" />
              </Chip>

              {draft.wantWorktree && isGitRepo ? (
                <input
                  value={draft.worktreeBranch}
                  onChange={(e) => updateDraft(draftId, { worktreeBranch: e.target.value })}
                  spellCheck={false}
                  className="h-8 w-[132px] rounded-md border border-accent bg-bg-soft px-3 text-meta font-mono text-text outline-none focus:border-accent"
                  placeholder="branch-name"
                  aria-label="Worktree branch name"
                />
              ) : (
                // When "worktree" is unchecked the branch is not editable — it is
                // metadata about the folder, not a control. An inert Tag (no
                // button, no onClick, no popover) matches the session header's
                // branch badge and avoids a dead hover affordance.
                <Tag
                  size="sm"
                  icon={<GitBranch size={11} aria-hidden="true" className="shrink-0" />}
                  title={branchName ? `On branch ${branchName}` : "Not a git repository"}
                >
                  <span className="truncate max-w-[120px]">{branchName ?? "no branch"}</span>
                </Tag>
              )}

              <Checkbox
                checked={draft.wantWorktree}
                disabled={!worktreeChipEnabled}
                onChange={(v) => updateDraft(draftId, { wantWorktree: v })}
                label="worktree"
                ariaLabel="Create in a fresh git worktree"
              />
            </>
          )}
        </div>

        {draft.scratch && (
          <div className="text-meta text-text-faint font-mono">
            ↳ {draft.scratchRoot}/{scratchFolder} ·{" "}
            <button
              type="button"
              onClick={() => {
                setPickerTarget("root");
                setPickerOpen(true);
              }}
              className="text-accent-tx underline decoration-dotted"
            >
              edit
            </button>
          </div>
        )}

        {scratchHint && <span className="text-meta text-warn">{scratchHint}</span>}
        </div>

        {/* Composer — a single tall input card. */}
        <div
          className={
            "manta-composer-input-row rounded-lg border bg-bg-soft flex items-start gap-3 px-4 py-3 " +
            (voiceRecording ? "manta-recording" : "border-border-subtle")
          }
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => onFiles(e.target.files)}
          />
          <div className="flex-1">
            {draft.attachments.length > 0 && (
              <AttachmentStrip
                attachments={draft.attachments.map((a) => ({
                  id: a.id,
                  filename: a.filename,
                  mime: a.mime,
                  status: "ready" as const,
                  source: "drop" as const,
                  remotePath: undefined,
                }))}
                onRemove={(id) =>
                  updateDraft(draftId, {
                    attachments: draft.attachments.filter((a) => a.id !== id),
                  })
                }
              />
            )}
            <textarea
            ref={inputRef}
            autoFocus
            value={draft.input}
            onChange={(e) => {
              updateDraft(draftId, { input: e.target.value });
              setCaret(e.target.selectionStart ?? e.target.value.length);
              setMentionIdx(0);
              setMentionDismissed(false);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={onKeyDown}
            placeholder={
              draft.scratch
                ? "Describe a task, or leave it empty and just start"
                : "Describe a task or ask a question"
            }
            rows={3}
            className="w-full bg-transparent border-0 text-prose text-text outline-none resize-none placeholder:text-text-faint"
            spellCheck={false}
          />
          {mentionMatches.length > 0 && (
            <div role="listbox" aria-label="Agents" className="mt-2 flex flex-col gap-px" data-testid="new-session-agent-suggestions">
              {mentionMatches.map((a, i) => (
                <button
                  key={a.slug}
                  type="button"
                  role="option"
                  aria-selected={i === mentionIdx}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pickMention(a.slug)}
                  className={
                    "flex items-center gap-2 rounded-md px-2 py-1 text-left text-meta " +
                    (i === mentionIdx ? "bg-bg-elev text-text" : "text-text-muted hover:bg-bg-elev")
                  }
                >
                  <span
                    aria-hidden="true"
                    className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-sm bg-fill-hover text-micro font-semibold text-text"
                    style={a.color ? { backgroundColor: a.color, color: "#fff" } : undefined}
                  >
                    {agentInitial(a)}
                  </span>
                  <span className="font-mono text-text">@{a.slug}</span>
                  <span className="truncate">{a.description}</span>
                </button>
              ))}
            </div>
          )}
          </div>

          <button
            onClick={() => void submit()}
            disabled={sending || namingBlocked || check != null || (draft.scratch ? !scratchCreatable : !draft.input.trim())}
            aria-label={createLabel}
            title={
              sending
                ? "Starting…"
                : check === "wait"
                  ? "Checking which project this folder belongs to…"
                  : check === "fail"
                  ? "Check the folder’s project first"
                  : namingChecking
                  ? "Checking your box…"
                  : draft.input.trim()
                  ? "Start a session"
                  : createLabel
            }
            className="shrink-0 w-7 h-7 rounded-sm bg-fill text-text-faint inline-grid place-items-center hover:text-text hover:bg-fill-hover disabled:opacity-50"
          >
            {sending ? (
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            ) : (
              <CornerDownLeft size={14} aria-hidden="true" />
            )}
          </button>
        </div>

        {/* Controls row — model ▸ effort + plan chip on the left, attach +
            dictate beside them, with the usage dial grouped right (mirrors the
            session composer's meta footer layout). No SessionToolbar here —
            schedules/secrets/webhooks are session-scoped and there is no
            session yet. */}
        <div className="py-1 flex items-center justify-between gap-3 flex-wrap">
          <span className="flex items-center gap-2 min-w-0 flex-wrap">
            <ModelPicker
              modelLabel={null}
              models={models}
              modelOverride={draft.model}
              defaultModel={serverDefault}
              deactivatedMainModels={deactivatedMainModels}
              optInModels={optInModels}
              onOptInModel={optInModel}
              onOpen={() => {}}
              onSelect={(m: ModelSelection | null) => {
                // null is the "Server default" row: the default is taken by name.
                updateDraft(draftId, { model: m ?? serverDefault });
              }}
              onSelectEffort={(m: ModelSelection) => {
                // Effort / ⚡ fast pin the draft's model with the chosen variant.
                updateDraft(draftId, { model: m });
              }}
            />
            <PlanChip
              plan={plan}
              onToggle={() => updateDraft(draftId, { plan: !draft.plan })}
            />

            <IconButton
              icon={<Paperclip />}
              label="Attach a file"
              title="Attach a file"
              size="xl"
              onClick={() => fileInputRef.current?.click()}
            />

            {voiceEnabled ? (
              <MicButton
                phase={voicePhase}
                onStart={() => { voiceRecorder.start(); }}
                onStop={voiceRecorder.stop}
                onCancel={voiceRecorder.cancel}
              />
            ) : (
                <IconButton
                  icon={<Mic />}
                  label="Dictate"
                  title="Dictation needs a Groq API key in Settings"
                  size="xl"
                  disabled
                />
              )}
          </span>
          <span className="shrink-0 flex items-center gap-2 flex-wrap">
            <UsageDial providerID={activeModel?.providerID ?? null} />
          </span>
        </div>

        {/* Permissions row — the shared trust toggle (plan mode reads "Plan
            mode — edits blocked"; else the chatAutoAllow bypass). */}
        <TrustRow planOn={plan.on} chatAutoAllow={chatAutoAllow} setChatAutoAllow={setChatAutoAllow} />
        </>
        ) : !plain ? (
          <StartChoice
            waiting={waiting}
            projects={projectsRead}
            chosen={draft.startProject?.slug ?? null}
            busy={busyProject}
            onPick={(slug) => void pickProject(slug)}
            repoSentence={repoSentence}
            github={
              !waiting && newRows.length > 0 && cliStatus?.authenticated ? (
                <span className="flex items-center gap-[7px] text-meta text-text-faint">
                  <StatusDot tone="ok" />
                  <span>
                    GitHub connected as <b className="text-text-muted font-semibold">@{cliStatus.login}</b>
                  </span>
                </span>
              ) : null
            }
            repoRows={
              probePending ? (
                <div className="px-[10px] py-2 space-y-3" aria-hidden="true">
                  <Skeleton width={38} />
                  <Skeleton width={52} />
                </div>
              ) : batchDone ? (
                <div className="space-y-1">{newRows.map(batchRow)}</div>
              ) : waiting ? (
                <div className="space-y-1">
                  {newRows.map((r) => (
                    <RepoPickRow
                      key={r.path}
                      name={r.name}
                      secondary={describeRepoRow(r, homeDir)}
                      age={r.lastCommitAt ? formatAge(Date.now() - r.lastCommitAt) : "—"}
                      onPick={() => void pickFolder(r.path)}
                    />
                  ))}
                </div>
              ) : (
                <div className="space-y-1">{newRows.map(setupRow)}</div>
              )
            }
            footer={
              batchDone ? (
                batchFooter
              ) : (
                <ZeroStateActions
                  className="mt-3"
                  actions={[
                    // while a message waits nothing is set up in bulk: that would drop it
                    ...(!waiting && newRows.length > 0
                      ? [{
                          label: `Set up ${checked.size} workspace${checked.size === 1 ? "" : "s"}`,
                          tone: "primary" as const,
                          onClick: () => void setupWorkspaces(),
                          disabled: checked.size === 0 || namingBlocked,
                          title: checked.size === 0 ? "Tick a repository first" : undefined,
                        }]
                      : []),
                    { label: "Browse for a folder…", tone: "default", onClick: () => setPickerOpen(true) },
                    ...(!waiting ? [{ label: "Clone from GitHub…", tone: "default" as const, onClick: () => setCloneOpen(true), disabled: cloneBlocked }] : []),
                    { label: "Start from scratch", tone: "default", onClick: startScratch },
                  ]}
                />
              )
            }
          />
        ) : (
        <>
            {zeroState === "scanning" ? (
              <>
                <div className="text-center space-y-1 mb-4">
                  <h1 className="text-display font-bold tracking-tight text-text">What's up next?</h1>
                  <p className="text-body text-text-faint">Looking for repositories on your server…</p>
                </div>
                <div className="space-y-2" aria-hidden="true">
                  <Skeleton width={38} />
                  <Skeleton width={52} />
                  <Skeleton width={44} />
                </div>
                <ZeroStateActions
                  className="mt-4"
                  actions={[
                    { label: "Browse for a folder…", tone: "default", onClick: () => setPickerOpen(true) },
                    { label: "Start from scratch", tone: "default", onClick: startScratch },
                  ]}
                />
              </>
            ) : zeroState === "degraded" ? (
              <>
                <div className="text-center space-y-1 mb-4">
                  <h1 className="text-display font-bold tracking-tight text-text">What's up next?</h1>
                  <p className="text-body text-text-faint">
                    Couldn't scan for repositories. Point Manta at a folder instead.
                  </p>
                </div>
                <ZeroStateActions
                  className="justify-center mt-2"
                  actions={[
                    { label: "Browse for a folder…", tone: "primary", onClick: () => setPickerOpen(true) },
                    { label: "Start from scratch", tone: "default", onClick: startScratch },
                  ]}
                />
              </>
            ) : zeroState === "fresh" ? (
              <>
                <div className="text-center space-y-1 mb-4">
                  <h1 className="text-display font-bold tracking-tight text-text">
                    Let's get some code on this server
                  </h1>
                  <p className="text-body text-text-faint">
                    No repositories found. Clone one from GitHub, or point Manta at a folder.
                  </p>
                </div>
                <ZeroStateActions
                  className="justify-center mt-4"
                  actions={[
                    { label: "Clone from GitHub…", tone: "primary", onClick: () => setCloneOpen(true), disabled: cloneBlocked },
                    { label: "Browse for a folder…", tone: "ghost", onClick: () => setPickerOpen(true) },
                    { label: "Start from scratch", tone: "default", onClick: startScratch },
                  ]}
                />
              </>
            ) : (
              <ScrollFrame
                header={
                  <>
                    <div className="text-center space-y-1 mb-4">
                      <h1 className="text-display font-bold tracking-tight text-text">What's up next?</h1>
                      <p className="text-body text-text-faint">
                        {newRows.length === 0
                          ? "No other repositories to set up."
                          : `Found ${newRows.length} ${newRows.length === 1 ? "repository" : "repositories"} on your server.`}
                      </p>
                    </div>

                    {cliStatus?.authenticated && (
                      <div className="flex items-center justify-center gap-[7px] -mt-[6px] mb-3 text-[12px] text-text-faint">
                        <StatusDot tone="ok" />
                        <span>
                          GitHub connected as{" "}
                          <b className="text-text-muted font-semibold">@{cliStatus.login}</b>
                        </span>
                        <span
                          className="text-[11.5px] text-text-faint underline decoration-dotted cursor-default"
                          title="Not available yet"
                        >
                          use a different account
                        </span>
                      </div>
                    )}
                  </>
                }
                footer={
                  batchDone ? (
                    batchFooter
                  ) : (
                    <ZeroStateActions
                      className="mt-3"
                      actions={[
                        ...(newRows.length > 0
                          ? [{
                              label: `Set up ${checked.size} workspace${checked.size === 1 ? "" : "s"}`,
                              tone: "primary" as const,
                              onClick: () => void setupWorkspaces(),
                              disabled: checked.size === 0 || namingBlocked,
                            }]
                          : []),
                        { label: "Browse for a folder…", tone: "default", onClick: () => setPickerOpen(true) },
                        { label: "Clone from GitHub…", tone: "default", onClick: () => setCloneOpen(true), disabled: cloneBlocked },
                        { label: "Start from scratch", tone: "default", onClick: startScratch },
                      ]}
                    />
                  )
                }
              >
                <div className="space-y-1">{newRows.map(batchDone ? batchRow : setupRow)}</div>
              </ScrollFrame>
            )}
        </>
        )}

        {((namingBlocked && !namingChecking) || (cloneBlocked && isNewProject && !showComposer)) && <UpdateBoxNote />}
        {error && (
          <div role="alert">
            <Card danger>
              <span className="text-meta text-danger break-words">{error}</span>
              {check === "fail" && (
                <div className="mt-2">
                  <Button tone="default" onClick={() => void pickFolder(draft.cwd)}>Retry</Button>
                </div>
              )}
            </Card>
          </div>
        )}
      </div>
      )}

      <FolderPickerModal
          open={pickerOpen}
          initialPath={pickerTarget === "root" ? draft.scratchRoot || "~" : draft.cwd || "~"}
          onSelect={(path) => {
            if (pickerTarget === "root") {
              // Editing the scratch root: write it, don't touch cwd/browse.
              updateDraft(draftId, { scratchRoot: path });
            } else if (isNewProject) {
              void pickFolder(path);
            } else {
              updateDraft(draftId, { cwd: path });
            }
            setPickerOpen(false);
            setPickerTarget("cwd");
          }}
          onFanOut={(baseCwd, wts) => {
            if (isNewProject) void pickFolder(baseCwd);
            else updateDraft(draftId, { cwd: baseCwd });
            setPickerTarget("cwd");
            // Carry the worktree list straight into the submit — the picker
            // stays open and OWNS the in-flight state (its buttons disable and
            // read "Creating…" via fanOutBusy) instead of a second modal.
            void submitFanOut(baseCwd, wts);
          }}
          fanOutBusy={sending}
          onCancel={() => {
            setPickerTarget("cwd");
            setPickerOpen(false);
          }}
        />
    </div>
  );
}
