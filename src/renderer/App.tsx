import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { launcherSpawnPayload } from "./launcherSpawn";
import { MotionConfig } from "framer-motion";
import { Bell, Terminal as TerminalIcon, type LucideIcon } from "lucide-react";
import { Sidebar, type SidebarHandle } from "./Sidebar";
import { Terminal } from "./Terminal";
import { ChatPanel } from "./ChatPanel";
import { ArtifactsPanel } from "./ArtifactsPanel";
import { ArtifactPreview } from "./ArtifactPreview";
import { SidebarRevealButton } from "./SidebarToggle";
import { useTitleBarOverlaySync } from "./titleBarOverlay";
import { IS_MAC } from "./platform";
import { ExplorerSplit } from "./explorer/ExplorerPanel";
import {
  openFileFromTranscript,
  setRightPanel,
  shownRightPanel,
  toggleArtifacts,
  toggleExpanded,
  toggleExplorer,
  toggleSidebarHidden,
  toggleTree,
  useShownRightPanel,
  useSidebarHidden,
} from "./explorer/explorerStore";
import { cornerInsetVars, TREE_TOO_NARROW_REASON } from "./explorer/layout";
import { artifactForPath } from "./explorer/previewPath";
import {
  EXPLORER_OPEN_EVENT,
  PREVIEW_PATH_EVENT,
  type OpenFileRequest,
} from "./explorer/types";
import { saveToDownloads } from "./downloadFeedback";
import { GlobalToasts } from "./GlobalToasts";
import { WmToasts } from "./work/WmToasts"; // WM-P9
import { useWmPings } from "./work/useWmPings"; // WM-P9
import { Settings } from "./Settings";
import { RoutinesRoot, type RoutinesView } from "./RoutinesRoot";
import { AgentsRoot } from "./agents/AgentsRoot";
import type { AgentsView } from "./agents/agentsView";
import { inProgressCount, sidebarNeeds } from "./agents/fleetView";
import { useAgentsRead } from "./agents/useAgentsRead";
import { TaskSidePanel } from "./TaskSidePanel";
import { AllTopicsPanel } from "./topics/AllTopicsPanel";
import { useRoutinesSummary } from "./routinesData";
import { SearchPalette } from "./SearchPalette";
import { SETTING_SECTIONS, type SettingSectionId } from "../shared/settingsSchema";
import { Onboarding } from "./Onboarding";
import { NewSessionScreen } from "./NewSessionScreen";
import { useStore, flatSessions, resolveSessionOwner, installBackgroundSyncReset } from "./store";
import { resolveTransportMode } from "../shared/transport.mjs";
import { getMantaPreload } from "./preloadAccess";
import { describe as describeConnection } from "../shared/net/state.js";
import {
  type SessionMode,
  type ModelSelection,
  readSavedMode,
  writeSavedMode,
} from "./chatShared";
import { setSessionChoice } from "./modelPrefs";
import type { SyncPayload } from "../shared/api";
import { chooseUpdateSkewVariant, isTransientUpdateNetworkError, isUnknownChannelError, pruneVisitedSessions, registerMountedTerminal, dispatchAppControl, dispatchMedia, applyMediaEvent, dispatchWidget, applyWidgetEvent, formatResetAt, formatWindowReset, boxUpgradeLanded, createSidebarFrameHandler, type AppControlHandlers, type MountedTerminal } from "./chatUtils";
import { useCompatibilityCard } from "./hooks/useCompatibilityCard";
import { useUpgradeGate } from "./hooks/useUpgradeGate";
import { refreshBoxCapabilities, resetBoxCapabilities, useBoxCapability } from "./hooks/useBoxCapabilities";
import { useWorkModesAttribute } from "./work/workModes";
import { Home } from "./work/Home";
import { WmRail, type RailPage } from "./shell/WmSidebar";
import { TeamRoot } from "./work/TeamRoot";
import { SchedulesRoot } from "./work/SchedulesRoot"; // P8
import { scheduleIdOfRun } from "./work/openSchedule"; // P8
import { WmDrawer, WmNarrowBar, useNarrow } from "./shell/WmNarrow";
import type { WmView } from "./shell/wmView";
import { keepWmView, useWmProject } from "./shell/useWmProject";
import { Overview } from "./work/Overview";
import { ArtifactPanels } from "./work/ArtifactPanels";
import { DecisionContextPanel } from "./work/DecisionContextPanel";
import { AgentSessionView } from "./work/AgentSessionView";
import { SessionsTab } from "./work/SessionsTab";
import { TerminalBar } from "./work/TerminalBar";
import { ArtifactsScreen } from "./work/ArtifactsScreen";
import { ProjectTopBar } from "./work/ProjectTopBar";
import { WorkTaskPanel } from "./work/TaskPanel";
import { UpgradeGate } from "./UpgradeGate";
import { boxNeedsMajorUpgrade } from "./upgradeGateLogic";
import { UpdateBar } from "./UpdateBar";
import { ConfirmModal } from "./ConfirmModal";
import { UsageResumeModal } from "./UsageResumeModal";
import { WhatsNewModal } from "./WhatsNewModal";
import { useWhatsNew } from "./useWhatsNew";
import { ReconnectingBanner } from "./ReconnectingBanner";
import { pickBanner, type BannerState } from "./bannerPriority";
import {
  describeUpdateBanner,
  planUpdateAll,
  isCliTarget,
  desktopUpdateBusy,
} from "../shared/updateTargets.mjs";
import { refreshUpdateTargets } from "./updateCheck";
import { parsePairPayload } from "../shared/pairPayload";
import { channelConfig } from "../shared/channel.mjs";
import { ErrorBoundary } from "./ErrorBoundary";
import { MantaLoader } from "./MantaLoader";
import type {
  AvailableLauncher,
  MediaEventPayload,
  UpdateTarget,
  WidgetEventPayload,
} from "../shared/types";
import { createAlertQueue } from "./usageAlertsQueue";
import { refreshModelCatalog } from "./modelCatalog";
import { isUnknownChannel } from "./modelsPicker";
import { refreshAccounts, refreshSessionSeat } from "./accountsData";

// BET-373 (channel-aware wire format): the deep-link URL the OS hands this
// app is, by construction, addressed to THIS channel's URL scheme
// (the same scheme the main process registered via
// `setAsDefaultProtocolClient(CHANNEL_CONFIG.urlScheme)`). Parsing with
// that scheme enforces the boundary defensively — a `manta-staging://…`
// link can never be misclaimed by a `manta://`-registered app, and a
// `manta://` link can never silently pass through a staging build.
const PAIR_PARSE_SCHEME = channelConfig(__MANTA_CHANNEL__).urlScheme;

// How long the in-flight upgrade state may persist before it is force-cleared
// so the user can retry. A real observed box update (opencode upgrade +
// download + dependency swap + two service restarts) took ~95s end to end, so
// the old 120s left almost no headroom and would flip the bar back to a
// clickable state while the box was still updating.
const BOX_UPGRADE_MAX_MS = 600_000;

// A toast body with a leading glyph. The two scheduled-at-reset confirmations
// used a ⏰ EMOJI, which is the schedules card's glyph and the only emoji in
// the app's chrome — everything else draws from lucide. One helper so the two
// call sites cannot drift.
function toastLine(Icon: LucideIcon, text: string) {
  return (
    <span className="inline-flex items-center gap-1">
      <Icon size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
      {text}
    </span>
  );
}

// PanelShell (BET-680 step 2): the always-mounted session/chat pane wrappers.
// Panels stay mounted (that is the transcript cache) and are toggled with
// display:none — UNCHANGED here. When a pane becomes visible we add a short
// 120ms fade-in (`panel-enter` class, see index.css) so switching sessions
// reads as a subtle cross-fade instead of a hard blank-frame swap. Purely
// visual: focus handling runs unchanged, and the fade is dropped under
// prefers-reduced-motion via the CSS guard.
function PanelShell({ active, children }: { active: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    el.classList.add("panel-enter");
    const onEnd = (e: AnimationEvent) => {
      if (e.target === el) el.classList.remove("panel-enter");
    };
    el.addEventListener("animationend", onEnd);
    return () => el.removeEventListener("animationend", onEnd);
  }, [active]);
  return (
    <div
      ref={ref}
      className="absolute inset-0"
      style={{ display: active ? "block" : "none" }}
    >
      {children}
    </div>
  );
}

// The whole app tree is wrapped once in an ErrorBoundary so an uncaught render
// throw anywhere degrades to a minimal centered "Something went wrong — Reload"
// (using existing tokens) instead of React 18 unmounting the root to a white
// screen. AppInner holds the real component; App is the boundary wrapper.
export function App() {
  return (
    <ErrorBoundary
      fallback={(err, reset) => (
        <div className="h-full w-full flex items-center justify-center bg-bg text-text">
          <div className="bg-danger-bg border border-danger rounded-md px-4 py-3 text-meta text-center">
            <div className="text-text mb-2 break-words">
              Something went wrong{err.message ? ` — ${err.message}` : ""}
            </div>
            <button
              type="button"
              onClick={reset}
              className="text-accent hover:underline"
            >
              Reload
            </button>
          </div>
        </div>
      )}
    >
      {/* App-level reduced motion (BET-677): wraps the whole tree so EVERY
          framer-motion animation — chat entry, CardMount card mounts, toast
          in/out — respects the OS `prefers-reduced-motion` setting, not just
          the transcript's. The old transcript-local duplicate was removed. */}
      <MotionConfig reducedMotion="user">
        <AppInner />
      </MotionConfig>
    </ErrorBoundary>
  );
}

// BET-959: the onboarding branch must never sit above a hook: a
// conditional early return above a hook is React #300. Keeping AppInner
// free of hooks apart from the latch makes that structurally impossible.
function AppInner() {
  // BET-730: per-field selectors, never a bare useStore() — a no-selector
  // destructure re-renders this whole component tree (incl. every mounted
  // ChatPanel) on EVERY store write, e.g. each streaming transcript splice
  // (setChatMessages ~4Hz) and the 2s status poller.
  const loaded = useStore((s) => s.loaded);
  const onboardingForced = useStore((s) => s.onboardingForced);
  const finishOnboarding = useStore((s) => s.finishOnboarding);
  const configSnapshot = useStore((s) => s.configSnapshot);
  // Entry gating: a fresh config (no host, no boxToken, not skipped) resolves
  // to "onboarding" → show the full-screen flow instead of the normal shell.
  // "Run setup again" (Settings) sets onboardingForced to re-show it even for
  // an already-paired/host config. SSH-mode configs (host set) NEVER onboard.
  // Gate on `loaded` so we never flash onboarding before config arrives.
  const enterOnboarding =
    loaded && (onboardingForced || resolveTransportMode(configSnapshot()) === "onboarding");
  // LATCH: once the flow is open, keep it mounted until the user explicitly
  // finishes or skips (finishOnboarding / skipOnboarding call onDone). Without
  // this, Step 1's successful pairing writes a boxToken → resolveTransportMode
  // flips to "http" → enterOnboarding goes false → App would tear the flow down
  // mid-way, and Steps 2–4 (providers/model/project) would be unreachable. The
  // latch is cleared in onDone (below), which re-reads config for the shell.
  const [onboardingLatched, setOnboardingLatched] = useState(false);
  useEffect(() => {
    if (enterOnboarding && !onboardingLatched) setOnboardingLatched(true);
  }, [enterOnboarding, onboardingLatched]);
  const showOnboarding = enterOnboarding || onboardingLatched;
  if (showOnboarding) {
    return (
      <Onboarding
        onDone={() => {
          // Clear the latch first so App drops to the normal shell once
          // finishOnboarding re-reads config (or skipOnboarding persisted the
          // opt-out). Both paths route through onDone.
          setOnboardingLatched(false);
          void finishOnboarding();
        }}
      />
    );
  }
  return <Shell />;
}

function Shell() {
  // BET-959: the shell JSX below references `showOnboarding` in a few
  // `!showOnboarding && …` guards. Those are structurally always true
  // here — AppInner only mounts Shell when it is NOT showing onboarding —
  // so the name is kept to preserve the moved JSX verbatim.
  const showOnboarding = false;

  // Work modes (UI build plan P0/P1): `<html data-ui="wm">` while the switch is on AND the box has the reads. On, the sidebar's rail and the Home page are the new shell's.
  const wm = useWorkModesAttribute();

  const loaded = useStore((s) => s.loaded);
  const projects = useStore((s) => s.projects);
  const activeProjectName = useStore((s) => s.activeProjectName);
  const activeWindowByProject = useStore((s) => s.activeWindowByProject);
  const setActive = useStore((s) => s.setActive);
  const refresh = useStore((s) => s.refresh);
  const applyStatusBatch = useStore((s) => s.applyStatusBatch);
  const updatePrompt = useStore((s) => s.updatePrompt);
  const updateError = useStore((s) => s.updateError);
  const setUpdateError = useStore((s) => s.setUpdateError);
  const boxIncompatible = useStore((s) => s.boxIncompatible);
  const setBoxIncompatible = useStore((s) => s.setBoxIncompatible);
  const setServerUpdatePrompt = useStore((s) => s.setServerUpdatePrompt);
  const serverUpdateProgress = useStore((s) => s.serverUpdateProgress);
  const updateTargets = useStore((s) => s.updateTargets);
  // BET-1160: the single target mid-update (null = none). With the App-local
  // `boxUpgrading` it makes up the aggregate `busy` that disables the banner
  // / Settings rows while ANY update runs.
  const updatingTargetId = useStore((s) => s.updatingTargetId);
  // BET-1195: the desktop leg's in-flight state, owned in the shared store (not
  // Settings) so the banner and the Settings row can never disagree. The
  // percent is fed from IPC.autoUpdateProgress at App level; the restart beat is
  // the App-local `desktopRestarting` below (the desktop analogue of boxRestarting).
  const desktopDownloadPercent = useStore((s) => s.desktopDownloadPercent);
  const connectionState = useStore((s) => s.connectionState);
  const createDraft = useStore((s) => s.createDraft);
  const boxStale = useStore((s) => s.boxStale);
  // BET-708: first-time pairing swaps window.api in place with no reload
  // (transportInstall), so an app-level effect that guards on an httpApi-only
  // method (onSyncDelta, onStatusEvent, onStreamEvent,
  // delegateList/onDelegateUpdated, onAgentFileReady, onServerUpdateProgress)
  // bails at mount and never re-subscribes for the whole first session.
  // transportInstall dispatches `manta-api-installed` after every swap; bump
  // this generation to re-run exactly those effects (added below).
  const [apiGeneration, setApiGeneration] = useState(0);
  useEffect(() => {
    const bump = () => setApiGeneration((g) => g + 1);
    window.addEventListener("manta-api-installed", bump);
    const offSyncReset = installBackgroundSyncReset(window); // a new transport: the background sync's "already read" memory is void
    return () => {
      window.removeEventListener("manta-api-installed", bump);
      offSyncReset();
    };
  }, []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Routines pane (spec §7): null = closed, else which page. Mutually exclusive with the Agents pane.
  const [routinesView, setRoutinesViewRaw] = useState<RoutinesView>(null);
  // Agent pages (agent screens spec §1.1): null = closed, else the Fleet page or one agent's profile. One full-pane view at a
  // time, like the Routines pane: opening one closes the other.
  const [agentsView, setAgentsViewRaw] = useState<AgentsView>(null);
  // The new shell's own page (null: a conversation or one of today's pages is on screen). Home is where it starts.
  const [wmView, setWmView] = useState<WmView>({ page: "home" });
  const setRoutinesView = useCallback((v: RoutinesView) => {
    setRoutinesViewRaw(v);
    if (v) {
      setAgentsViewRaw(null);
    }
  }, []);
  const setAgentsView = useCallback((v: AgentsView) => {
    setAgentsViewRaw(v);
    if (v) {
      setRoutinesViewRaw(null);
    }
  }, []);
  // What waits for the user, box-wide: one read for the sidebar badge and the Fleet page's Needs you (kept fresh by the box's
  // hints). A pre-pairing transport has no such method, an older box no such channel: both read as nothing waiting.
  const needs = useAgentsRead(window.api?.agentsNeedsYou ? () => window.api.agentsNeedsYou() : null, apiGeneration);
  // The Fleet page's read (in progress / paused / ended today): one subscription for the sidebar's Fleet count and the page.
  const fleetTasks = useAgentsRead(window.api?.agentsTasks ? () => window.api.agentsTasks() : null, apiGeneration);
  const needsBadge = useMemo(() => sidebarNeeds(needs.data), [needs.data]);
  // Home is on screen (the new shell, no other full-pane page over it). Like the Routines and Agents panes it takes the main area: the chat and terminal panels stay mounted but step aside.
  const wmHome = wm && wmView?.page === "home" && !routinesView && !agentsView;
  // Team and an agent's page (P7): the same slot, until an older page (Needs you, Routines) is opened over them
  const wmTeamView = wm && (wmView?.page === "team" || wmView?.page === "agent") && !routinesView && !agentsView ? wmView : null;
  // the global Artifacts screen (P3): the same slot
  const wmArtifactsPage = wm && wmView?.page === "artifacts" && !routinesView && !agentsView;
  // P8: the new shell's Schedules list and one schedule's page (the old Routines pane is only for the switch off): the same slot
  const wmSchedulesView = wm && (wmView?.page === "schedules" || wmView?.page === "schedule") && !routinesView && !agentsView ? wmView : null;
  // P8: Schedules, from the rail, the palette and What's new. With the switch off it is today's Routines pane.
  const openWmPage = useCallback((v: WmView) => {
    setRoutinesViewRaw(null);
    setAgentsViewRaw(null);
    useStore.setState({ activeDraftId: null });
    setWmView(v);
  }, []);
  const openSchedules = useCallback(() => (wm ? openWmPage({ page: "schedules" }) : setRoutinesView({ page: "list" })), [wm, openWmPage, setRoutinesView]);
  // Under 760 px the sidebar is behind a ≡ (UI build plan row 27): the rail is hidden beside the page and shown in a drawer.
  const narrow = useNarrow();
  const narrowWm = wm && narrow;
  const [wmDrawerOpen, setWmDrawerOpen] = useState(false);
  useEffect(() => {
    if (!narrowWm) setWmDrawerOpen(false);
  }, [narrowWm]);
  const wmRailEl = (onNavigate?: () => void) =>
    wm ? (
      <WmRail
        page={railPage}
        onNavigate={onNavigate}
        projectSlug={wmProject.view?.slug ?? null}
        failedSchedules={routinesSummary?.failedUnpicked ?? 0}
        onHome={() => {
          setRoutinesViewRaw(null);
          setAgentsViewRaw(null);
          useStore.setState({ activeDraftId: null });
          setWmView({ page: "home" });
        }}
        onOpenProject={(slug) => {
          setRoutinesViewRaw(null);
          setAgentsViewRaw(null);
          useStore.setState({ activeDraftId: null });
          wmProject.open(slug);
        }}
        onTeam={() => {
          setRoutinesViewRaw(null);
          setAgentsViewRaw(null);
          useStore.setState({ activeDraftId: null });
          setWmView({ page: "team" });
        }}
        onArtifacts={
          typeof window.api.artifactsAll === "function"
            ? () => {
                setRoutinesViewRaw(null);
                setAgentsViewRaw(null);
                useStore.setState({ activeDraftId: null });
                setWmView({ page: "artifacts" });
              }
            : undefined
        }
        onSchedules={openSchedules}
        onSettings={() => setSettingsOpen(true)}
        onNewProject={openNewProject}
      />
    ) : undefined;
  const fleetCount = useMemo(() => inProgressCount(fleetTasks.data?.running), [fleetTasks.data]);
  // One summary subscription for the sidebar badge and the pane (it also polls every 60 s).
  const { summary: routinesSummary, error: routinesError, reload: reloadRoutines } = useRoutinesSummary(60_000, apiGeneration);
  // P8: a run named from outside (a notification, a chat card): the new shell opens the schedule it belongs to; with the switch off, today's pane resolves it.
  const openRoutineRunRef = useRef<(runId: string) => void>(() => {});
  useEffect(() => {
    openRoutineRunRef.current = (runId) => {
      if (!wm) return setRoutinesView({ page: "open-run", runId });
      scheduleIdOfRun(runId).then(
        (id) => openWmPage({ page: "schedule", id }),
        (e: unknown) => useStore.getState().pushAppToast({ tone: "error", message: `Couldn’t open the run: ${e instanceof Error ? e.message : String(e)}` }),
      );
    };
  }, [wm, setRoutinesView, openWmPage]);
  const routinesBadge = useMemo(
    () => ({ needsYou: routinesSummary?.needsYou ?? 0, unread: routinesSummary?.unread ?? 0 }),
    [routinesSummary],
  );
  // ⌘F conversation search palette (SearchPalette). Only reachable in chat
  // mode with an active session (see the keydown handler).
  const [searchOpen, setSearchOpen] = useState(false);
  // Activate a tmux window locally AND on the box (so the PTY follows). Shared
  // by ⌥⌘↑↓, ⌘1..9, the voice switch-window handler, and the ⌘F cross-
  // conversation jump. Implemented by the store's activateWindow action.
  const activateWindow = useStore((s) => s.activateWindow);
  const jumpToWindow = useCallback(
    (tmuxSession: string, windowIndex: number) => {
      void activateWindow(tmuxSession, windowIndex).catch(() => {});
    },
    [activateWindow],
  );
  // Section the Settings modal lands on when the `manta-open-settings` bridge
  // fires (e.g. "Manage models…" → Models). The modal re-targets to it on
  // mount and on every later request.
  const [settingsSection, setSettingsSection] = useState<SettingSectionId>("general");
  const sidebarRef = useRef<SidebarHandle>(null);
  // BET-640: latch so the job poll raises the incompatible banner at most ONCE
  // (a box that can't implement the jobs endpoint will 500 on every 30s tick).
  const incompatibleFlaggedRef = useRef(false);

  // BET-417 (draft model): a "new session" is an in-memory store DRAFT, not an
  // overlay. Clicking + / ⌘N / ⌘T creates a draft (createDraft) and makes it
  // the ACTIVE view (activeDraftId). The draft renders as a layer over the
  // always-mounted session panels, so switching to a real session (setActive
  // clears activeDraftId) reveals the session with its state intact, and
  // switching back re-mounts the composer from the stored draft. The
  // zero-project state (projects.length === 0) auto-creates a new-project
  // draft so the composer is never a dead placeholder.
  const activeDraft = useStore((s) =>
    s.activeDraftId != null
      ? s.drafts.find((d) => d.id === s.activeDraftId) ?? null
      : null,
  );
  // A new-session draft (+ / ⌘N) takes over the main pane, so the
  // Routines pane steps aside; and a chat card's "Open routine" opens the routine's page.
  const activeDraftId = activeDraft?.id ?? null;
  useEffect(() => {
    if (activeDraftId) {
      setRoutinesViewRaw(null);
      setAgentsViewRaw(null);
    }
  }, [activeDraftId]);
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ id?: string; runId?: string }>).detail;
      if (detail?.runId) openRoutineRunRef.current(detail.runId);
      else if (detail?.id) {
        if (wm) openWmPage({ page: "schedule", id: detail.id }); // P8
        else setRoutinesView({ page: "routine", id: detail.id });
      }
    };
    window.addEventListener("manta-open-routine", onOpen);
    return () => window.removeEventListener("manta-open-routine", onOpen);
  }, [setRoutinesView, wm, openWmPage]);
  // One-shot first-prompt for a freshly-created session (draft → new session):
  // App passes it to the matching ChatPanel, which auto-submits then clears it.
  const autoSubmitPrompt = useStore((s) => s.autoSubmitPrompt);
  const seedPrompt = useStore((s) => s.seedPrompt);
  const openNewProject = () => createDraft("new-project");
  const openNewSessionInProject = (name: string) =>
    createDraft({ projectName: name });

  // Zero-project state: ensure a new-project draft exists so the composer
  // (welcome screen) is always the visible view. Re-creates it if the user
  // abandons the only draft while there are still no projects.
  useEffect(() => {
    if (loaded && projects.length === 0 && !activeDraft) {
      createDraft("new-project");
    }
  }, [loaded, projects.length, activeDraft, createDraft]);

  // Same pattern for chat-mode windows: mount a ChatPanel for each opencode
  // session we've ever opened, keep it mounted so scroll position + in-flight
  // streaming state are preserved when switching back.
  const visitedChats = useRef<Set<string>>(new Set());
  // Active window — every tmux window has this; only manta-created windows
  // additionally carry opencodeSessionId, so the terminal layer uses
  // (tmuxSession, windowIndex) directly to avoid the black-pane bug for
  // adopted windows (BET-347).
  const activeWin = activeProjectName
    ? projects
        .find((p) => p.tmuxSession === activeProjectName)
        ?.windows.find((w) => w.index === activeWindowByProject[activeProjectName])
    : null;
  const activeChatSessionId = activeWin?.opencodeSessionId ?? null;

  // A project's page (P2): Overview is a pane like Home; Conversation and File explorer are today's chat panel and Explorer, under the project's own top bar.
  const wmProject = useWmProject({ wm, wmView, setWmView, blocked: routinesView != null || agentsView != null, activeChatSessionId });
  const wmProjectOverview = wmProject.view?.tab === "overview";
  const wmProjectArtifacts = wmProject.view?.tab === "artifacts";
  // Sessions (P5): the tab and an agent's view are pages of the new shell; a terminal opened from it is today's terminal window, so it is not an aside
  const wmSession = wmProject.view?.tab === "sessions" ? (wmProject.view.session ?? null) : null;
  const wmProjectSessions = wmProject.view?.tab === "sessions" && wmSession?.kind !== "terminal";
  const paneAside = routinesView != null || agentsView != null || wmHome || wmTeamView != null || wmArtifactsPage || wmSchedulesView != null || wmProjectOverview || wmProjectArtifacts || wmProjectSessions;
  // WM-P9 (notifications and toasts): the three pings as toasts, and the project on screen for the presence beacon (work/useWmPings.ts). A link from a ping first closes the page over its target.
  const wmLeavePages = () => { setRoutinesViewRaw(null); setAgentsViewRaw(null); setSettingsOpen(false); useStore.setState({ activeDraftId: null }); };
  const wmPings = useWmPings({
    wm,
    pageSlug: wmProject.view?.slug ?? null,
    conversationOnScreen: !paneAside && !settingsOpen,
    links: { goHome: () => { wmLeavePages(); setWmView({ page: "home" }); }, openProject: (slug) => { wmLeavePages(); wmProject.open(slug); } },
  });
  const wmPingsRef = useRef(wmPings);
  wmPingsRef.current = wmPings;
  const railPage: RailPage = settingsOpen ? "settings" : routinesView || wmSchedulesView ? "schedules" : agentsView || wmTeamView ? "team" : wmArtifactsPage ? "artifacts" : wmHome ? "home" : wmProject.view ? "project" : null;

  // BET-730: record the active chat in an effect, not during render (render-
  // time ref mutation is a StrictMode hazard). A re-render that just touches
  // unrelated fields must never mutate the visited set.
  useEffect(() => {
    if (!activeChatSessionId) return;
    if (visitedChats.current.has(activeChatSessionId)) return;
    visitedChats.current.add(activeChatSessionId);
    setVisitEpoch((e) => e + 1);
  }, [activeChatSessionId]);

  // M6/BET-730: a visited chat whose session no longer exists in any project
  // window is a zombie — unmount its panel (frees its transcript, SSE filters,
  // intervals, and the store.chatMessages copy via the panel's unmount
  // cleanup). Session ids that are gone but were /clear-ed or deleted must not
  // stay mounted forever.
  const [visitEpoch, setVisitEpoch] = useState(0);
  useEffect(() => {
    const live = new Set<string>();
    for (const p of projects) for (const w of p.windows) {
      if (w.opencodeSessionId) live.add(w.opencodeSessionId);
    }
    const toRemove = pruneVisitedSessions(
      visitedChats.current,
      live,
      activeChatSessionId,
    );
    if (toRemove.length > 0) {
      for (const sid of toRemove) visitedChats.current.delete(sid);
      setVisitEpoch((e) => e + 1);
    }
  }, [projects, activeChatSessionId]);

  // Render the visited-chat loop from a snapshot keyed on visitEpoch so the
  // panel list re-runs (and the zombie panel unmounts) right after a prune.
  const visitedChatIds = useMemo(
    () => [...visitedChats.current],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visitEpoch],
  );

  // Resolved early so it can be reused at the activeWinName display site
  // (line ~695) and anywhere else that needs the active project's metadata.
  const activeProject = activeProjectName
    ? projects.find((p) => p.tmuxSession === activeProjectName) ?? null
    : null;

  // Session-mode toggle (BET-138). `mode` tracks the active window's
  // current mode; other windows' last-used modes stay in localStorage. The
  // visitedModes Map is keyed by terminalMountKey so its Terminal is
  // mounted lazily on first use and kept warm (BET-347) — the value carries
  // the fields, the loop never parses the key back apart. The single
  // terminal mount loop below also handles adopted (pre-existing) tmux
  // windows via the `tmuxTarget` field — supersedes BET-348's parallel
  // visitedNonManta loop, removed.
  const visitedModes = useRef<Map<string, MountedTerminal>>(new Map());
  const [mode, setModeState] = useState<SessionMode>("chat");
  const [availableLaunchers, setAvailableLaunchers] = useState<AvailableLauncher[]>([]);

  // Which AI CLI TUIs (if any) this box has set up. Cheap; refetched whenever
  // the active session changes (and once on mount, since it starts null).
  // Guarded like the other httpApi-only calls in this file (onStatusEvent,
  // onAgentFileReady, ...): on a fresh/unpaired desktop boot, window.api is
  // still the raw preload OS-bridge subset (no launchersList) until the
  // http-mode transport swap in main.tsx completes — this effect runs on
  // every App render regardless of onboarding state, so it must not assume
  // the swap already happened.
  useEffect(() => {
    if (!window.api.launchersList) {
      setAvailableLaunchers([]);
      return;
    }
    window.api
      .launchersList()
      .then(setAvailableLaunchers)
      .catch(() => setAvailableLaunchers([]));
  }, [activeChatSessionId]);

  // Reset to the persisted mode whenever the active window changes. Adopted
  // windows (no opencodeSessionId) are forced to "terminal" — the dropdown
  // is hidden for them and there's no opencode session id to key
  // localStorage on. Primitive deps so a freshly-derived activeWin per
  // render doesn't re-fire this.
  useEffect(() => {
    const m: SessionMode = activeChatSessionId
      ? readSavedMode(activeChatSessionId, availableLaunchers)
      : activeWin && activeProjectName
        ? "terminal"
        : "chat";
    setModeState(m);
    if (activeWin && activeProjectName && m !== "chat") {
      registerMountedTerminal(
        visitedModes.current,
        activeProjectName,
        activeWin.index,
        m,
        activeWin.paneCurrentPath || "",
        activeChatSessionId,
      );
    }
  }, [activeChatSessionId, availableLaunchers, activeProjectName, activeWin?.index, activeWin?.paneCurrentPath]);

  const setMode = (m: SessionMode) => {
    if (activeChatSessionId && activeWin && activeProjectName) {
      writeSavedMode(activeChatSessionId, m);
      if (m !== "chat") {
        registerMountedTerminal(
          visitedModes.current,
          activeProjectName,
          activeWin.index,
          m,
          activeWin.paneCurrentPath || "",
          activeChatSessionId,
        );
      }
    }
    setModeState(m);
  };

  // Latest projects + active session for the desktop-notification handler,
  // so its subscription doesn't churn on every render.
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const activeChatRef = useRef(activeChatSessionId);
  activeChatRef.current = activeChatSessionId;

  // BET-1049: the "resume after limit reset" modal. Opened from the sidebar
  // pill or the limit toast's "Keep going at reset" action; closed stamps
  // the record's last-looked so "new" badges clear.
  const [resumeModalOpen, setResumeModalOpen] = useState(false);

  // Pull the box's CACHED usage snapshots. This is an in-memory read on the box
  // (no provider request), which is why it is safe to call on every reconnect.
  const pullUsage = useCallback(async () => {
    if (!window.api.usageList) return;
    try {
      const snapshots = await window.api.usageList();
      const list = Array.isArray(snapshots) ? snapshots : [];
      useStore.getState().setUsage(list);
    } catch {
      // Older box or a transport blip — leave the slice as-is; UsageDial's own
      // null-snapshot path already renders nothing.
    }
  }, []);

  // Pull the box's durable record of conversations stopped by a plan-usage
  // limit (BET-1047). Both the sidebar indicator/markers and the resume modal
  // read the store slice this primes — refetched on every `usage-stopped.updated`
  // bus event, never cached in renderer-only state.
  const pullUsageStopped = useCallback(async () => {
    if (!window.api.usageStoppedList) return;
    try {
      const result = await window.api.usageStoppedList();
      if (result) {
        useStore
          .getState()
          .setUsageStopped({ records: result.records, lastLooked: result.lastLooked });
      }
    } catch {
      // Older box (pre BET-1047) — leave the slice empty; pill/markers/modal
      // all render nothing at zero.
    }
  }, []);

  useEffect(() => {
    // Bootstrap (BET-678). The first paint is INSTANT — read from the persisted
    // local snapshot restored in main.tsx (zero round trips). This effect only
    // needs to SYNC the cursor with the box: one refresh() on mount, retried on
    // a plain 10s interval while it fails (cleared on first success). After the
    // first success, live `sync` deltas + the reconnect marker (below) own
    // freshness — no polling.
    //
    // refresh() can still reject with AuthRequiredError when the box answers
    // 401 — a revoked/rotated box_token mid-session. Route that to the pairing
    // screen (onboarding step 1) instead of letting the app sit dead with no
    // sessions and no explanation. relaunchOnboarding() forces the full-screen
    // flow open even for an otherwise-"http" config; a successful re-claim
    // persists a fresh token and finishOnboarding() re-runs the bootstrap.
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const attempt = async (): Promise<boolean> => {
      try {
        await refresh();
        return true;
      } catch (e) {
        const isAuth =
          (e as { name?: string })?.name === "AuthRequiredError" ||
          (e as { status?: number })?.status === 401;
        if (isAuth) {
          void useStore.getState().relaunchOnboarding();
          return true; // onboarding owns the flow now — stop the retry loop
        }
        return false; // transient failure — keep retrying
      }
    };
    void attempt().then((ok) => {
      if (cancelled) return;
      if (!ok) {
        timer = setInterval(() => {
          if (cancelled) return;
          void attempt().then((ok2) => {
            if (ok2 && timer) {
              clearInterval(timer);
              timer = null;
            }
          });
        }, 10_000);
      }
    });
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [refresh]);

  useEffect(() => {
    // BET-678: live sync deltas own freshness after the initial sync. The box
    // publishes `{kind:"sync"}` envelopes (full current values for changed
    // fields); the events stream ALSO fires a synthetic `{ resync: true }`
    // marker on every reconnect so we re-pull from our cursor for anything we
    // missed while disconnected.
    if (!window.api.onSyncDelta) return;
    const off = window.api.onSyncDelta((delta) => {
      const isResync = "resync" in delta && delta.resync === true;
      if (isResync) {
        void refresh();
        void pullUsage();
        return;
      }
      // applySyncPayload owns the stale-envelope guard (same gen, lower seq).
      useStore.getState().applySyncPayload(delta as SyncPayload);
    });
    return off;
  }, [refresh, apiGeneration, pullUsage]);

  useEffect(() => {
    if (!window.api.onStatusEvent) return;
    const off = window.api.onStatusEvent(applyStatusBatch);
    return off;
  }, [applyStatusBatch, apiGeneration]);

  // Startup attention replay. opencode SSE is forward-only, so a chat window
  // already blocked on a question/permission when the app (re)connects never
  // re-fires question.asked/permission.asked — the sidebar dot would stay
  // dark until the user manually focuses the window. Once the projects tree
  // has chat-mode windows, query each session's live pending state and latch
  // the indicator. Keyed on the sorted set of chat session ids so it re-runs
  // when a new chat window appears (e.g. a session adopted after launch),
  // not on every projects mutation.
  const chatSessionKey = projects
    .flatMap((p) => p.windows.map((w) => w.opencodeSessionId).filter(Boolean))
    .sort()
    .join(",");
  useEffect(() => {
    if (!chatSessionKey) return;
    // runBackgroundSync fires replayChatAttention + backfillLastMessageTimes
    // together (unchanged behavior — both still run in parallel), bounding
    // each fan-out's concurrency and toggling `backgroundSyncing` for the
    // sidebar's "Syncing…" indicator (BET-135). A change of the session set
    // reads only the sessions not read yet, one run at a time (F2, 2026-12-19).
    void useStore.getState().runBackgroundSync();
  }, [chatSessionKey]);

  // Background-delegation jobs (BET-381): a single app-level poll feeds
  // the store's `jobs` slice (keyed by childSessionID), which drives the
  // sidebar's per-row activity second line on BOTH desktop and mobile. ONE
  // poll, owned here (not in ChatPanel or Sidebar) so mobile and desktop
  // share it. delegateList() with no arg returns ALL jobs; the per-session
  // card list is a separate fetch in useSessionResources. The renderer never
  // computes activity text — it renders the `activity` field verbatim.
  //
  // BET-414: the poll is now a 30s FALLBACK. The box publishes a
  // `delegate.updated` bus event on every job status/activity change, and we
  // subscribe to it here so a new job nests under its parent within ~1s
  // instead of waiting up to 30s. The event payload is a hint (id/status);
  // we refetch the full slice on every event so the store stays consistent.
  useEffect(() => {
    if (!window.api.delegateList) return;
    const tick = () => {
      window.api
        .delegateList()
        .then((list) => {
          useStore.getState().setJobs(Array.isArray(list) ? list : []);
        })
        .catch((e) => {
          // BET-640: a transport blip keeps today's silent behaviour (leave
          // the prior jobs map; the card surfaces errors). But a box that does
          // NOT implement the jobs endpoint at all rejects the RPC with
          // `unknown rpc channel` every tick — before this, that rendered as a
          // permanently empty sidebar, indistinguishable from "no jobs". Raise
          // the existing incompatible banner ONCE instead of hiding the cause.
          const msg = e instanceof Error ? e.message : String(e);
          if (isUnknownChannelError(msg) && !incompatibleFlaggedRef.current) {
            incompatibleFlaggedRef.current = true;
            useStore.getState().setBoxIncompatible(true);
          }
        });
    };
    tick();
    const poll = setInterval(tick, 30_000);
    // delegate.updated (kills the old 10s nesting lag). An event that carries a
    // progress `view` is patched into the store in place under the rev rule
    // (spec 2026-11-14 §B4); the list is refetched only for an unknown id, a
    // status change (nesting may change) or an event without a view (older box).
    let off: (() => void) | null = null;
    if (window.api.onDelegateUpdated) {
      off = window.api.onDelegateUpdated((payload) => {
        if (useStore.getState().applyJobUpdate(payload)) tick();
      });
    }
    return () => {
      clearInterval(poll);
      if (off) off();
    };
  }, [apiGeneration]);

  // Subscription plan usage (BET-738): prime the store's `usage` slice with
  // ONE window.api.usageList() call on mount (and on api change), then stay
  // live via the box's `usage.updated` bus event. Deliberately NOT a poll —
  // the box's usage poller (src/server/usage.mjs, 10-minute interval) is the
  // only timer; adding a second one here would just be two clocks
  // disagreeing.
  useEffect(() => {
    void pullUsage();
    if (!window.api.onUsageUpdated) return;
    return window.api.onUsageUpdated(({ snapshots }) => {
      useStore.getState().setUsage(Array.isArray(snapshots) ? snapshots : []);
    });
  }, [apiGeneration, pullUsage]);

  // Multi-account & seats: prime the store's `accounts` slice on connect, then
  // refetch on the box's `accounts.updated` hint (mode / active / rename / add /
  // remove / status / counts). `accounts.moved` re-reads that ONE conversation's
  // seat so its ring + popover follow the move. A fresh usage reading also
  // refetches (the per-seat windows the ring reads ride on the accounts list),
  // but only on a box that has seat info at all. Not a poll.
  useEffect(() => {
    void refreshAccounts();
    const offs: Array<() => void> = [];
    if (window.api.onAccountsUpdated) offs.push(window.api.onAccountsUpdated(() => void refreshAccounts()));
    if (window.api.onAccountsMoved) {
      offs.push(
        window.api.onAccountsMoved(({ sessionId }) => {
          void refreshAccounts();
          void refreshSessionSeat(sessionId);
        }),
      );
    }
    if (window.api.onUsageUpdated) {
      offs.push(
        window.api.onUsageUpdated(() => {
          if (useStore.getState().accounts.length > 0) void refreshAccounts();
        }),
      );
    }
    return () => offs.forEach((off) => off());
  }, [apiGeneration]);

  // Usage-limit stopped conversations (BET-1047): prime the store's
  // `usageStopped` slice on mount (and on api change), then stay live via the
  // box's `usage-stopped.updated` bus event — a hint that a refetch is due.
  // Not a poll; the box owns the record and the event fires on every write
  // (enrol / arm / disarm / ran / last-looked).
  useEffect(() => {
    void pullUsageStopped();
    if (!window.api.onUsageStoppedUpdated) return;
    return window.api.onUsageStoppedUpdated(() => {
      void pullUsageStopped();
    });
  }, [apiGeneration, pullUsageStopped]);

  // Selecting any session or draft closes the Routines and Agents panes (they
  // "replace the active session panel", so leaving to a session must reveal that
  // panel again). Keyed on the navigation counter, not on the selection: picking a
  // session in the project you came from — or the very session that was active —
  // changes no project and maybe no window, and must still close the pane.
  const navSeq = useStore((s) => s.navSeq);
  const prevNavSeq = useRef(navSeq);
  useEffect(() => {
    if (navSeq === prevNavSeq.current) return;
    prevNavSeq.current = navSeq;
    setRoutinesViewRaw(null);
    setAgentsViewRaw(null);
    // the project's page stays when the window selected is its own conversation
    setWmView(keepWmView);
  }, [navSeq]);

  // ---- Subscription usage alerts (BET-739, server-first WS09) ----
  // The BOX decides when a 90% / limit alert fires (src/server/usageAlerts.mjs)
  // and publishes `usage.alert` frames; `usage:alerts` is the authoritative
  // snapshot. This effect only reconciles the two with the shared hydration
  // contract (usageAlertsQueue.ts) and mirrors the visible queue into the
  // global toast host. Alerts raised while the app was disconnected arrive in
  // the snapshot on reconnect — nothing is seeded or baselined here.
  const pushAppToastStore = useStore((s) => s.pushAppToast);
  const dismissAppToastStore = useStore((s) => s.dismissAppToast);

  useEffect(() => {
    if (!window.api.usageAlerts || !window.api.onUsageAlert) return;
    const queue = createAlertQueue();
    // alert id → toast id of the toast we raised for it (kept after the toast
    // closes, so a closed alert never re-shows).
    const toastFor = new Map<string, string>();
    let alive = true;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const showToast = (alert: ReturnType<typeof queue.visible>[number]) => {
      const toastId = `usage-alert-${alert.id}`;
      toastFor.set(alert.id, toastId);
      const line = formatWindowReset(alert.resetsAt ?? undefined, Date.now());
      const message = `${alert.text}${line ? ` — ${line}` : ""}.`;
      if (alert.level === "warn") {
        pushAppToastStore({ id: toastId, message });
        return;
      }
      const sessionID = activeChatRef.current;
      const actions = [];
      if (alert.canRemind && sessionID != null) {
        actions.push({
          label: "Remind me at reset",
          onClick: () => {
            dismissAppToastStore(toastId);
            void (async () => {
              try {
                const res = await window.api.usageRemindAtReset({ key: alert.key, sessionID });
                if (res.ok) {
                  pushAppToastStore({ message: toastLine(Bell, `Reminder set for ${formatResetAt(res.fireAt, Date.now())}.`) });
                } else {
                  pushAppToastStore({ tone: "error", message: res.message });
                }
              } catch (e) {
                pushAppToastStore({ tone: "error", message: `Couldn't set a reminder: ${e instanceof Error ? e.message : String(e)}` });
              }
            })();
          },
        });
      }
      // BET-1049: "Keep going at reset" opens the resume modal (the conversations
      // actually stopped, which the user checks to arm for resume).
      if (alert.canKeepGoing && sessionID != null) {
        actions.push({ label: "Keep going at reset", onClick: () => setResumeModalOpen(true) });
      }
      pushAppToastStore({
        id: toastId,
        tone: "error",
        message,
        actions: actions.length > 0 ? actions : undefined,
        // A limit alert stays until the user closes it or the box retires it.
        ttl: null,
      });
    };

    // Mirror the queue into toasts: raise the new ones, close the retired ones.
    const sync = () => {
      const visible = queue.visible();
      const live = new Set(visible.map((a) => a.id));
      for (const [alertId, toastId] of [...toastFor]) {
        if (!live.has(alertId)) {
          dismissAppToastStore(toastId);
          toastFor.delete(alertId);
        }
      }
      for (const a of visible) if (!toastFor.has(a.id)) showToast(a);
    };

    const hydrate = () => {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      const epoch = queue.startHydration();
      const retry = () => {
        const delay = [1000, 2000, 5000][attempt] ?? 30_000;
        attempt += 1;
        retryTimer = setTimeout(hydrate, delay);
      };
      window.api.usageAlerts().then(
        (list) => {
          if (!alive) return;
          if (!list || !Array.isArray(list.alerts)) return retry();
          attempt = 0;
          if (queue.applySnapshot(list, epoch) === "hydrate") hydrate();
          else sync();
        },
        (e) => {
          // An older box has no alerts: nothing to show, nothing to retry.
          if (!alive || isUnknownChannel(e)) return;
          retry();
        },
      );
    };

    hydrate();
    const offFrame = window.api.onUsageAlert((frame) => {
      if (queue.applyFrame(frame) === "hydrate") hydrate();
      else sync();
    });
    // The client's reconnect signal (the synthesised `resync` stream frame).
    const offStream = window.api.onStreamEvent?.((ev) => {
      if (ev.sub === "resync") hydrate();
    });
    return () => {
      alive = false;
      if (retryTimer) clearTimeout(retryTimer);
      offFrame();
      offStream?.();
    };
  }, [apiGeneration, pushAppToastStore, dismissAppToastStore]);

  // The box's `models.updated` hint: another device (or the Models card with
  // the Settings pane closed) changed models, defaults or overrides — refresh the
  // composer's raw model list. Config mirrors (store.defaultModel) arrive through
  // the existing `sync` path.
  useEffect(() => {
    if (!window.api.onModelsUpdated) return;
    return window.api.onModelsUpdated(() => refreshModelCatalog());
  }, [apiGeneration]);

  // Screenshot detection — subscribe ONCE at the app level. Every ChatPanel
  // used to register its own listener, so a single detection fanned out into
  // N toasts (one per mounted chat). Now the pending list lives in the store,
  // the active ChatPanel renders the strip, and attach/discard clear it
  // globally. Routes through the typed preload accessor so it no-ops on
  // mobile/web.
  useEffect(() => {
    const preload = getMantaPreload();
    if (!preload) return;
    const off = preload.onScreenshotDetected((ev) => {
      if (ev.source === "unavailable") {
        useStore.getState().pushAppToast({
          tone: "error",
          message:
            `Screenshot detection is off — ${ev.reason ?? "the folder can't be read"}. ` +
            `Grant Manta UI access under System Settings > Privacy & Security > Files and Folders, then restart the app.`,
        });
        return;
      }
      // Read the bytes HERE, once. Two reasons this is not just moved code:
      // the clipboard can hold something else by the time the user clicks, and
      // doing it here collapses the old accept path's file-vs-clipboard branch
      // into one place. A screenshot we cannot read produces no record at all.
      void (async () => {
        try {
          const bytes =
            ev.source === "file" && ev.path
              ? await preload.readLocalFile(ev.path)
              : await preload.clipboardReadImage();
          if (!bytes) return;
          useStore.getState().addPendingScreenshot({
            id: `shot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            filename: ev.path
              ? ev.path.split("/").pop() ?? "screenshot.png"
              : `screenshot-${Date.now()}.png`,
            bytes,
            previewUrl: URL.createObjectURL(new Blob([bytes], { type: "image/png" })),
          });
        } catch {
          // Unreadable screenshot (file vanished, clipboard cleared) — nothing
          // to offer, so offer nothing.
        }
      })();
    });
    return off;
  }, []);

  // Deep-link pairing (BET-240, BET-335, #277): the OS protocol handler
  // (electron-builder `protocols:` + Electron `setAsDefaultProtocolClient`)
  // delivers a manta://pair?... URL via the preload's `pair:link-received`
  // IPC. Two outcomes:
  //
  //  • Malformed / legacy-shape link (#277): silently dropping leaves the
  //    user staring at a launched-but-empty window — the OS opened us for
  //    the manta:// scheme, so it looked like the link did nothing. Surface
  //    the reason on the pair step via setPairLinkError and open onboarding
  //    if it isn't already up. PairStep renders pairLinkError in the same
  //    inline slot a manual Connect failure uses.
  //
  //  • Valid link (BET-335): stash the URL via setPendingPairLink so
  //    Onboarding jumps to step 1 and PairStep prefills Box ID + code from
  //    prefillFromPairLink. The click on Connect is the confirmation — no
  //    silent auto-claim, the pair page's "click Connect" copy becomes
  //    true.
  useEffect(() => {
    const pre = getMantaPreload();
    if (!pre?.onPairLink) return;
    return pre.onPairLink((url) => {
      const payload = parsePairPayload(url, PAIR_PARSE_SCHEME);
      if (!payload) {
        // Malformed / legacy-shape link (e.g. an old box still minting the
        // `id=`/`token=` form). The OS still LAUNCHED us for the manta://
        // scheme, so silently returning looks exactly like a broken app —
        // the window comes to front and nothing else happens. Surface the
        // reason on the pair step, opening the flow if it isn't already up.
        const st = useStore.getState();
        st.setPairLinkError(
          "That pairing link isn't valid. Generate a fresh one on your server (run `manta pair`) and open the new link.",
        );
        const onboardingOpen =
          st.onboardingForced ||
          resolveTransportMode(st.configSnapshot()) === "onboarding";
        if (!onboardingOpen) void st.relaunchOnboarding();
        return;
      }
      // Valid link (BET-335): stash the URL and open onboarding at step 1.
      // PairStep prefills Box ID + code; the user clicks Connect to claim.
      const st = useStore.getState();
      st.setPendingPairLink(url);
      const alreadyOnboarding =
        st.onboardingForced ||
        resolveTransportMode(st.configSnapshot()) === "onboarding";
      if (!alreadyOnboarding) void st.relaunchOnboarding();
    });
  }, []);

  // Agent → laptop file push. Same single-listener pattern as screenshots: a
  // file the remote AI dropped in ~/.manta-outbox/ surfaces as one global toast
  // the active ChatPanel renders. Guarded — the mobile httpApi shim doesn't
  // implement onAgentFileReady (no outbox concept when the server IS the box).
  useEffect(() => {
    if (!window.api.onAgentFileReady) return;
    const off = window.api.onAgentFileReady((ev) => {
      useStore.getState().setAgentFileToast(ev);
    });
    return off;
  }, [apiGeneration]);

  // Auto-update: main checks for updates on launch and pushes
  // updateAvailable / updateDownloaded events to the renderer. We only care
  // about updateDownloaded (an update is ready to install) — updateAvailable
  // just means a check happened and there's something newer, but we don't
  // prompt until the download completes. The renderer stores the version
  // info in the global store so the active shell renders the "Restart to
  // update" bar. Guarded — the mobile httpApi shim's onAutoUpdate* are
  // no-ops (desktop-only feature).
  useEffect(() => {
    if (!window.api.onAutoUpdateDownloaded) return;
    const off = window.api.onAutoUpdateDownloaded((info) => {
      useStore.getState().setUpdatePrompt({
        version: info.version,
        releaseName: info.releaseName,
      });
    });
    return off;
  }, []);

  // BET-1195: the desktop leg's in-flight DOWNLOAD percent lives in the shared
  // store, subscribed ONCE here at App level, so the banner AND Settings both
  // read the SAME value and can never disagree (the old Settings-local copy is
  // what made the banner path + runUpdateAll show nothing — the state never
  // left that component). main emits this on every electron-updater
  // `download-progress` tick; zero here only when no download is running.
  useEffect(() => {
    const off = window.api.onAutoUpdateProgress?.((p) => {
      useStore.getState().setDesktopDownloadPercent(
        typeof p.percent === "number" ? Math.max(0, Math.min(100, p.percent)) : null,
      );
    });
    return off;
  }, []);

  // Terminal auto-update failure. Main only forwards failures the user has to
  // ACT on (integrity / permission — see shared/updateError.mjs); transient
  // network errors never arrive here, so this banner can't nag about a flaky
  // connection. Before this existed every updater error went to console.warn
  // and nowhere else, which is how a broken release feed silently stopped all
  // desktop updates for two versions.
  useEffect(() => {
    if (!window.api.onAutoUpdateError) return;
    const off = window.api.onAutoUpdateError((info) => {
      useStore.getState().setUpdateError(info);
    });
    return off;
  }, []);

  // Server-update available (BET-225 stage 3): main forwards the box's
  // `serverUpdateAvailable` bus event to the renderer via the
  // `serverUpdateAvailable` IPC channel. The box's own poller fires this while
  // we stay connected, so it is what surfaces a release that drops WHILE the
  // app is open. We keep the store field (bus-case parity) and ALSO refresh
  // the unified UpdateTarget[] — that is what the `updates` banner reads, so
  // a poller-found release appears without waiting for a reconnect. On mobile
  // the IPC listener is a no-op (httpApi shim returns `() => {}`).
  useEffect(() => {
    if (!window.api.onServerUpdateAvailable) return;
    const off = window.api.onServerUpdateAvailable((payload) => {
      useStore.getState().setServerUpdatePrompt({
        version: payload.version,
        notesUrl: payload.notesUrl ?? undefined,
      });
      // Opportunistic; the banner re-derives from updateTargets.
      void refreshUpdateTargets().catch(() => {});
    });
    return off;
  }, []);

  // Refresh the unified update picture as soon as we have a live connection,
  // and again on every reconnect.
  //
  // The server poller answers "has a release happened" on its own timer, but
  // that timer is not "is someone here to see it". A desktop that has been
  // closed for a week reconnects to a box whose own last check may be nearly a
  // full interval old, so the banner would be up to that late for the one moment
  // it actually matters — the moment the user opens the app. The shared
  // `refreshUpdateTargets` runs BOTH legs (desktop + box), writes the unified
  // UpdateTarget[] to the store, and is what drives the `updates` banner; the
  // fast on-connect path is simply that same shared function called against a
  // live connection. Failures are ignored on purpose: this is opportunistic,
  // and the manual button in Settings → About plus the server poller remain.
  useEffect(() => {
    if (connectionState.state !== "connected") return;
    void refreshUpdateTargets().catch(() => {});
  }, [connectionState.state, apiGeneration]);

  // A transport swap is a (possibly different) box: forget what the last one said BEFORE the read below, so a
  // failed first read can never leave the old box's capabilities gating the new one (WS11 D1 review #5).
  useEffect(() => {
    resetBoxCapabilities();
  }, [apiGeneration]);

  // The box's capability list (WS11 D1): read on connect and on every reconnect
  // so gated surfaces know what the box can do before they mount.
  useEffect(() => {
    if (connectionState.state !== "connected") return;
    void refreshBoxCapabilities();
  }, [connectionState.state, apiGeneration]);

  // Server-update progress (this ticket): while the box runs
  // scripts/self-update.sh, manta-server tails its log and republishes each
  // MANTA_PROGRESS marker as a `serverUpdateProgress` bus event. The renderer
  // renders a determinate progress bar in the server-update UpdateBar so the
  // update reads as advancing rather than a frozen button. Mirrors the
  // onServerUpdateAvailable subscription above.
  useEffect(() => {
    if (!window.api.onServerUpdateProgress) return;
    const off = window.api.onServerUpdateProgress((p) => {
      useStore.getState().setServerUpdateProgress(p);
    });
    return off;
  }, [apiGeneration]);

  // Version-skew guard (BET-225 stage 3 Part C). After the renderer is
  // mounted, fetch the client + server version pair ONCE (no second poll,
  // per the stage-3 spec) and let `chooseUpdateSkewVariant` decide
  // whether to render the non-dismissible "outdated" banner. Missing
  // versions (mid-bootstrap, transient failure) collapse to "ok" so we
  // never flash the blocking banner on a fresh launch. getServerVersion
  // is the same endpoint MobileSettings already calls for its display
  // — both consume the same `{version, minClient}` payload.
  //
  // BET-357 §3 (BET-366): also capture the box's current `version`
  // (not just `minClient`) so we can run the desktop↔box compatibility
  // matrix check (`isCompatible`). The matrix decides:
  //   - "behind"       → box on the supported major but older than the
  //                       desktop → show "Box needs upgrade" card with
  //                       an action that fires the existing
  //                       `server:update-apply` self-update path.
  //   - "incompatible" → different major → show the supported-versions
  //                       message (no in-app action bridges a wire-
  //                       contract change).
  //   - "match"        → hide the card.
  // The `serverVersion` is the SAME field MobileSettings already reads
  // for "Server vX.Y.Z" under the URL field — single source of truth.
  const [updateRefreshKey, setUpdateRefreshKey] = useState(0);
  const {
    clientVersion,
    serverVersion,
    serverMinClient,
    variant: compatibilityVariant,
    showCard: showCompatibilityCard,
    dismiss,
  } = useCompatibilityCard(updateRefreshKey);

  // Sidebar status for chat-mode windows. The PTY-pane poller
  // (src/main/status.ts) can't see chat-mode state — the holder pane
  // runs `sleep infinity`, so `capture-pane` returns nothing claude-
  // looking and BUSY_RE never matches. Without this subscription, chat
  // windows' sidebar dot would always be off even mid-generation, and
  // there'd be no signal at all for pending questions or permission
  // requests.
  //
  // App-level (not per-ChatPanel) so signals fire even for chat windows
  // the user hasn't visited yet this session — the box interprets the
  // opencode stream for ALL active sessions on every connected directory,
  // not just the one the user has open.
  //
  // Driven entirely from the box-interpreted `stream` frames (OpenCode V2
  // slice A2 — this used to read raw opencode events, and no renderer code
  // does any more):
  //   - running {running:true}            → running:true
  //   - running {running:false} / sessionError
  //                                       → running:false (latches "idle"
  //                                         attention if user isn't on the
  //                                         window — same logic as the poller)
  //   - windowStatus                      → the box's per-session rollup
  //   - attention {kind}                  → "question" | "permission" | clear
  //
  // `turnComplete` is NOT used for the dot: the box derives it from the
  // transcript, so it fires mid-turn at every tool-step boundary and would
  // flicker the rail; `running` is the hard signal.
  //
  // Trust mode (chatAutoAllow): the box answers a permission ask itself and
  // never publishes frames for it (src/server/permissionAskPump.mjs), so the
  // sidebar stays quiet with no client-side handling.
  useEffect(() => {
    if (!window.api.onStreamEvent) return;
    const off = window.api.onStreamEvent(
      createSidebarFrameHandler({
        setChatRunning: (sid, running) => useStore.getState().setChatRunning(sid, running),
        setChatAttention: (sid, kind) => useStore.getState().setChatAttention(sid, kind),
        setWindowStatus: (sid, payload) => useStore.getState().setWindowStatus(sid, payload),
      }),
    );
    return off;
  }, [apiGeneration]);

  // WS11 D7: the box's per-window rollup (busy beneath, direct subagents, stopped). Streamed as `windowStatus`
  // frames — the connect snapshot replays every windowed session, so a session that stopped while we were away is
  // corrected by the stream. This read only FILLS sessions no frame has covered yet and never overwrites one (a frame
  // is always newer than a read; replacing wholesale could resurrect a finished child's `busy`). An older box (no
  // capability) has no rollup — rows show their own turn only.
  const windowStatusCap = useBoxCapability("sessions-window-status-1");
  const pullWindowStatus = () => {
    if (windowStatusCap !== true || !window.api.sessionsWindowStatus) return;
    window.api
      .sessionsWindowStatus()
      .then((map) => useStore.getState().fillWindowStatus(map ?? {}))
      .catch((e) => console.warn("[window-status] read failed:", e instanceof Error ? e.message : e));
  };
  useEffect(pullWindowStatus, [apiGeneration, windowStatusCap]); // eslint-disable-line react-hooks/exhaustive-deps

  // The box replays its authoritative running set on every events
  // (re)connect. Without it, a turn already underway when the app connected
  // never lit the rail (opencode only emits `busy` on the edge), and a turn
  // that ended while disconnected stayed lit forever.
  useEffect(() => {
    if (!window.api.onRunningSet) return;
    const off = window.api.onRunningSet((payload) => {
      const ids = (payload?.sessions ?? [])
        .map((s) => s?.sessionId)
        .filter((s): s is string => typeof s === "string" && s.length > 0);
      // `runningSet` opens the box's replay (C4): drop every ?/! badge, the attention frames that follow re-latch the live ones.
      useStore.getState().clearBlockingAttention();
      useStore.getState().reconcileRunningSet(ids);
      pullWindowStatus();
    });
    return off;
  }, [apiGeneration, windowStatusCap]); // eslint-disable-line react-hooks/exhaustive-deps

  // App-control bus (BET-840/841). The box publishes ONE `appControl` kind
  // with an `action` discriminator whenever an app-control tool lands a
  // client-visible effect. Subscribe ONCE here (not per-action, not from
  // inside ChatPanel — panels mount/unmount per session) and switch on
  // `action`.
  //
  // switch-model's effect is RENDERER state (the per-session model override),
  // so it is applied in two steps that stay on ONE path: persist via the
  // shared `writeSavedModel`, then drive the OPEN panel's override through
  // its own `selectModel` setter (registered in the map below) — the same
  // function the model picker calls, so `/clear` carries the override forward.
  // No panel mounted → writing the key is enough; the panel reads it on mount.
  const panelModelControl = useRef(new Map<string, (m: ModelSelection) => void>());
  const registerModelControl = useCallback(
    (sid: string, apply: (m: ModelSelection) => void) => {
      panelModelControl.current.set(sid, apply);
    },
    [],
  );
  const unregisterModelControl = useCallback((sid: string) => {
    panelModelControl.current.delete(sid);
  }, []);
  useEffect(() => {
    if (!window.api.onAppControl) return;
    const off = window.api.onAppControl((payload) => {
      const handlers: AppControlHandlers = {
        switchModel: ({ sessionId, providerID, modelID }) => {
          const sel: ModelSelection = { providerID, modelID };
          const apply = panelModelControl.current.get(sessionId);
          // With a panel mounted, drive its override through selectModel (the
          // picker path); with none, route through the shared box-backed setter
          // (BET-1281) so the write still lands — the panel reads it on mount.
          if (apply) apply(sel);
          else setSessionChoice(sessionId, { kind: "model", model: sel });
        },
        renameSession: () => {
          // tmux is the source of truth; the existing refresh re-reads it.
          void refresh();
        },
      };
      dispatchAppControl(payload, handlers);
    });
    return off;
  }, [refresh, apiGeneration]);

  // Inline media bus (BET-1148). The box publishes ONE `media` kind with an
  // `action` discriminator (begin / show / fail) whenever the media tools land
  // a client-visible effect. Subscribe ONCE here (not from inside ChatPanel —
  // panels mount/unmount per session) and switch on `action`, routing the
  // state into the store keyed sessionId → messageID so the owning panel's
  // transcript draws the media card. The entries are derived by the pure
  // `applyMediaEvent` reducer (preserves prior reserved-box metadata across
  // begin → show / begin → fail). Routing fields are sessionID / messageID
  // (upper `ID`), per the shared casing contract in src/shared/types.ts
  // (BET-1328).
  useEffect(() => {
    if (!window.api.onMedia) return;
    const off = window.api.onMedia((payload) => {
      const sessionID = payload.sessionID ?? "";
      const messageID = payload.messageID ?? "";
      if (!sessionID || !messageID) return;
      // One switch on the payload's action (begin | show | fail); each routes
      // the same way — reduce the entry with the pure `applyMediaEvent` (which
      // carries the reserved-box metadata forward across begin → show /
      // begin → fail) keyed by messageID in the store.
      const reduce = (p: MediaEventPayload) => {
        const st = useStore.getState();
        const prev = st.inlineMedia[sessionID]?.[messageID];
        st.setMediaEntry(sessionID, messageID, applyMediaEvent(prev, p));
      };
      dispatchMedia(payload, { begin: reduce, show: reduce, fail: reduce });
    });
    return off;
  }, [apiGeneration]);

  // Inline widget bus (BET-1325). The box spine publishes ONE `widget` kind
  // with an `action` discriminator (today `show`; future `fail`) whenever a
  // widget is registered. Subscribe ONCE here (not from inside ChatPanel —
  // panels mount/unmount per session) and route the state into the store keyed
  // sessionId → messageId, exactly mirroring the `media` path above. The
  // entries are derived by the pure `applyWidgetEvent` reducer, so no logic
  // lives in the subscription callback. Routing fields are sessionId /
  // messageId (lowercase `d`, NOT the media kind's upper `ID`) per the shared
  // casing contract in src/shared/types.ts (BET-1328).
  useEffect(() => {
    if (!window.api.onWidget) return;
    const off = window.api.onWidget((payload) => {
      const sessionId = payload.sessionId ?? "";
      const messageId = payload.messageId ?? "";
      if (!sessionId || !messageId) return;
      const reduce = (p: WidgetEventPayload) => {
        const st = useStore.getState();
        const prev = st.inlineWidgets[sessionId]?.[messageId];
        st.setWidgetEntry(sessionId, messageId, applyWidgetEvent(prev, p));
      };
      dispatchWidget(payload, { show: reduce, fail: reduce });
    });
    return off;
  }, [apiGeneration]);

  // Desktop OS notifications. manta-server's router (push.mjs) decides WHICH
  // device(s) get a notification (no duplicates) and forwards a desktop directive
  // → main → IPC here. We add the final local
  // suppression — if this window is focused AND already showing that exact
  // session, the user is looking at it, so don't pop an OS notification — then
  // show it via the Notification API and deep-link to the session on click.
  useEffect(() => {
    if (!window.api.onDesktopNotify) return;
    const off = window.api.onDesktopNotify((payload) => {
      // Diagnostic log (BET-211): record every directive we receive along
      // with the live Notification.permission value, so the next "no
      // notification" report is a one-Axiom-query lookup by `source=desktop`
      // tag rather than guess-and-check. Mirrors BET-207/210 observability.
      console.log(
        "[desktop-notify] received",
        payload.tag,
        "perm=",
        Notification.permission,
      );
      // WM-P9: a ping is the new shell's to place: a toast when the window is in front, nothing while that project is on screen, else the OS banner below
      const wmRoute = wmPingsRef.current.route(payload);
      if (wmRoute === "suppress" || wmRoute === "toast") return;
      const sid = payload.sessionId;
      if (document.hasFocus() && sid && activeChatRef.current === sid) return;
      if (typeof Notification === "undefined") return;
      if (Notification.permission !== "granted") return;
      const show = () => {
        try {
          const n = new Notification(payload.title || "Manta UI", {
            body: payload.body || "",
            tag: payload.tag,
          });
          n.onclick = () => {
            try {
              window.focus();
            } catch {
              /* no-op */
            }
            if (wmPingsRef.current.follow(payload)) return; // WM-P9: a ping leads to its Home card, artifact or task
            // A routine notification carries only the run id: the pane resolves its routine and
            // opens the routine page with that run selected (spec §5.4).
            if (payload.routineRunId) {
              openRoutineRunRef.current(payload.routineRunId);
              return;
            }
            if (!sid) return;
            for (const p of projectsRef.current) {
              const w = p.windows.find((win) => win.opencodeSessionId === sid);
              if (w) {
                setActive(p.tmuxSession, w.index);
                break;
              }
            }
          };
        } catch {
          /* Notification construction can throw if permission was revoked */
        }
      };
      show();
    });
    return off;
  }, [setActive, setRoutinesView]);

  // BET-211: request Notification permission ONCE at startup, not lazily on
  // first event. The lazy request raced with the first directive arriving —
  // macOS would pop the OS prompt AFTER the renderer had already dropped the
  // notify, so the user never saw it. Settling permission at mount means the
  // first event always has a known `granted` / `denied` / `default` answer.
  useEffect(() => {
    if (typeof Notification === "undefined") return;
    if (Notification.permission !== "default") return;
    void Notification.requestPermission();
  }, []);

  // Without this, dropping a file anywhere outside the terminal area causes
  // Chromium to navigate the renderer to the file:// URL.
  useEffect(() => {
    const swallow = (e: DragEvent) => {
      if (Array.from(e.dataTransfer?.types ?? []).includes("Files"))
        e.preventDefault();
    };
    window.addEventListener("dragover", swallow);
    window.addEventListener("drop", swallow);
    return () => {
      window.removeEventListener("dragover", swallow);
      window.removeEventListener("drop", swallow);
    };
  }, []);

  // The Explorer's window keys only apply while a chat pane is the visible view.
  const explorerKeysLive =
    activeChatSessionId != null && mode === "chat" && !paneAside && !settingsOpen;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      if (!meta) return;

      if (e.key === "," && !e.shiftKey && !e.altKey) {
        setSettingsOpen(true);
        e.preventDefault();
        return;
      }
      // Cmd+B = hide / show the left sidebar, on every pane (Settings is a
      // modal over the shell, so it keeps its own keys).
      if ((e.key === "b" || e.key === "B") && !e.shiftKey && !e.altKey && !settingsOpen) {
        toggleSidebarHidden();
        e.preventDefault();
        return;
      }
      // File explorer keys. Chat pane only (the Explorer exists per chat
      // session). `code` rather than `key`: ⌥E types a dead key on macOS.
      if ((e.code === "KeyE" || e.key.toLowerCase() === "e") && explorerKeysLive) {
        const sid = activeChatSessionId;
        if (!sid) return;
        if (!e.shiftKey && !e.altKey) {
          toggleExplorer(sid);
          e.preventDefault();
          return;
        }
        // ⇧⌘E and ⌥⌘E act on an OPEN Explorer only.
        if (shownRightPanel(sid) === "explorer") {
          if (e.shiftKey && !e.altKey) {
            toggleExpanded(sid);
            e.preventDefault();
            return;
          }
          if (e.altKey && !e.shiftKey) {
            if (!toggleTree(sid)) pushAppToastStore({ message: TREE_TOO_NARROW_REASON });
            e.preventDefault();
            return;
          }
        }
      }
      // Option+Cmd+Up/Down = step through (project, window) tuples in sidebar
      // order, wrapping around at both ends.
      if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        const flat = flatSessions(projects, { project: activeProjectName, windowIndex: activeProjectName ? activeWindowByProject[activeProjectName] : undefined });
        if (flat.length === 0) return;
        const curIdx = activeProjectName
          ? flat.findIndex(
              (f) =>
                f.project.tmuxSession === activeProjectName &&
                f.window.index === activeWindowByProject[activeProjectName],
            )
          : -1;
        const dir = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          curIdx < 0
            ? dir === 1 ? 0 : flat.length - 1
            : (curIdx + dir + flat.length) % flat.length;
        const target = flat[nextIdx];
        if (target && nextIdx !== curIdx) {
          jumpToWindow(target.project.tmuxSession, target.window.index);
        }
        e.preventDefault();
        return;
      }
      // Cmd+N = new workspace (project)
      if ((e.key === "n" || e.key === "N") && !e.shiftKey && !e.altKey) {
        sidebarRef.current?.openNewProject();
        e.preventDefault();
        return;
      }
      // Cmd+T = new session in active project
      if ((e.key === "t" || e.key === "T") && !e.shiftKey && !e.altKey) {
        sidebarRef.current?.openNewSessionInActive();
        e.preventDefault();
        return;
      }
      // Cmd+K = session search palette (BET-414)
      if ((e.key === "k" || e.key === "K") && !e.shiftKey && !e.altKey) {
        sidebarRef.current?.openPalette();
        e.preventDefault();
        return;
      }
      // Cmd+F = conversation search. Chat-scoped like ⌘I: terminal mode keeps
      // xterm's own ⌘F (Terminal.tsx find), Settings keeps its ⌘F filter (it
      // binds while open, so we bail when settingsOpen). Same key toggles closed.
      if (
        (e.key === "f" || e.key === "F") &&
        !e.shiftKey &&
        !e.altKey &&
        !e.defaultPrevented &&
        !settingsOpen &&
        activeChatSessionId != null &&
        mode === "chat"
      ) {
        setSearchOpen((v) => !v);
        e.preventDefault();
        return;
      }
      // Cmd+I = toggle the Artifacts panel (BET-659). Only meaningful when a
      // chat pane is active — the panel + its header toggle exist only there.
      if (
        (e.key === "i" || e.key === "I") &&
        !e.shiftKey &&
        !e.altKey &&
        activeChatSessionId != null &&
        mode === "chat"
      ) {
        toggleArtifacts(activeChatSessionId);
        e.preventDefault();
        return;
      }
      // Cmd+1..9 = jump to nth (project, window) tuple in sidebar order
      if (/^[1-9]$/.test(e.key) && !e.altKey) {
        const idx = parseInt(e.key, 10) - 1;
        const flat = flatSessions(projects, { project: activeProjectName, windowIndex: activeProjectName ? activeWindowByProject[activeProjectName] : undefined });
        const target = flat[idx];
        if (target) {
          jumpToWindow(target.project.tmuxSession, target.window.index);
          e.preventDefault();
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [projects, activeProjectName, activeWindowByProject, jumpToWindow, settingsOpen, activeChatSessionId, mode, explorerKeysLive, pushAppToastStore]);

  // Generic "open Settings on section X" bridge, the same window-CustomEvent
  // convention as the schedules/secrets bridges. The composer-level menus
  // dispatch it; App owns the Settings modal, so it consumes it here — it
  // validates the requested section and falls back to General on garbage.
  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<{ section?: string }>).detail;
      const requested = detail?.section
        ? SETTING_SECTIONS.find((s) => s.id === detail.section)?.id
        : undefined;
      setSettingsSection(requested ?? "general");
      setSettingsOpen(true);
    };
    window.addEventListener("manta-open-settings", handler as EventListener);
    return () =>
      window.removeEventListener("manta-open-settings", handler as EventListener);
  }, []);

  // The agent conversation's "Profile" button (profile v5): same window-CustomEvent convention; the agent's profile page replaces the
  // chat pane, and the agent's rows / the profile's Chat button come back.
  useEffect(() => {
    const handler = (ev: Event) => {
      const slug = (ev as CustomEvent<{ slug?: string }>).detail?.slug;
      if (!slug) return;
      if (wm) {
        // the new shell's agent page
        setRoutinesViewRaw(null);
        setAgentsViewRaw(null);
        setWmView({ page: "agent", slug });
      } else setAgentsView({ page: "profile", slug });
    };
    window.addEventListener("manta-open-agent-profile", handler);
    return () => window.removeEventListener("manta-open-agent-profile", handler);
  }, [setAgentsView, wm]);

  // BET-869: the "Review changes" button in the branch popover opens the
  // artifacts panel (ArtifactsPanel separately switches itself to its Review
  // tab). Same window-CustomEvent convention as manta-open-settings above.
  useEffect(() => {
    const handler = () => setRightPanel(activeChatRef.current, "artifacts");
    window.addEventListener("manta-open-review", handler);
    return () => window.removeEventListener("manta-open-review", handler);
  }, []);

  // A path link anywhere in a transcript asks for its owner session's Explorer.
  // The owner was captured when the link rendered, so the open never lands in
  // "whichever session is active when it arrives".
  useEffect(() => {
    const handler = (ev: Event) => {
      const req = (ev as CustomEvent<OpenFileRequest>).detail;
      if (req?.owner?.sessionId && req.abs) openFileFromTranscript(req);
    };
    window.addEventListener(EXPLORER_OPEN_EVENT, handler);
    return () => window.removeEventListener(EXPLORER_OPEN_EVENT, handler);
  }, []);

  // A terminal absolute-path click (and httpApi.peekRemoteFile) opens the file
  // in the existing artifact preview overlay: terminal windows get no Explorer.
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  useEffect(() => {
    const handler = (ev: Event) => {
      const path = (ev as CustomEvent<{ path?: string }>).detail?.path;
      if (path) setPreviewPath(path);
    };
    window.addEventListener(PREVIEW_PATH_EVENT, handler);
    return () => window.removeEventListener(PREVIEW_PATH_EVENT, handler);
  }, []);
  const previewArtifacts = useMemo(
    () => (previewPath ? [artifactForPath(previewPath)] : []),
    [previewPath],
  );

  const activeWinName = activeProject?.windows.find(
    (w) => w.index === activeWindowByProject[activeProjectName!],
  )?.name ?? null;

  // Full-screen onboarding replaces the entire shell (no sidebar/header/footer).
  // finishOnboarding clears the force flag + re-reads config → normal shell,
  // no app restart.

  // ===== Banner collapse (BET-416 §E, unified-update stage 3) =====
  //
  // At most ONE full-width bar is visible, chosen by severity
  // (reconnecting > incompatible > updates). The five update banner kinds
  // (version skew, update failed, server update, plus the folded "behind"
  // compat variant) collapse into ONE `updates` banner whose copy comes from
  // the pure `describeUpdateBanner(targets, {mandatory, failure})` in
  // src/shared/updateTargets.mjs. "Update available" (a downloaded desktop
  // auto-update) is NOT a bar — it is demoted to a small --accent dot on the
  // Settings entry in the sidebar footer (see Sidebar.tsx, reads `updatePrompt`
  // from the store); the bar is reserved for states that actually block you.
  const reconnecting = connectionState.state !== "connected" && connectionState.state !== "idle";
  const incompatible =
    boxIncompatible || (showCompatibilityCard && compatibilityVariant === "incompatible");
  // `mandatory` is the old version-skew guard — this client no longer meets the
  // box's minClient, so the "must update" banner is non-dismissible. It is a
  // FLAG on the aggregate, not its own banner.
  const mandatory = chooseUpdateSkewVariant(clientVersion, serverMinClient) === "outdated";
  const updateBanner = describeUpdateBanner(updateTargets, {
    mandatory,
    failure: updateError?.message ?? null,
  });
  const bannerState: BannerState = {
    reconnecting,
    incompatible,
    updates: updateBanner !== null,
  };
  const activeBanner = pickBanner(bannerState);

  // BET-640: running the box's self-update can now fail EARLY (before the
  // server restart) — e.g. a packaged box that can't resolve its release
  // manifest, or a git box whose fetch dies. The RPC resolves {ok:false} in
  // that case; surface it in the `updates` banner's danger tone via
  // `updateError` instead of silently reporting success and leaving the box
  // stale.
  //
  // Restarting opencode ends every in-flight agent turn, so a box self-update
  // is gated behind an explicit confirm. Two entry points:
  //   - Settings → About's per-row "Update & restart" is a STANDALONE box
  //     update: it opens `confirmServerUpdate` → applyServerUpdate() and never
  //     touches a desktop build (updateAllRunRef stays false, so the
  //     desktop-install gate below never fires).
  //   - The unified banner's "Update"/"Update all" goes through `runUpdateAll`
  //     below, which shows its own "Update everything?" confirm when the plan
  //     is disruptive.
  const [confirmServerUpdate, setConfirmServerUpdate] = useState(false);

  // The right slot (Explorer vs Artifacts) and the sidebar flag live in
  // explorerStore; `setRightPanel` is the only writer. The Artifacts open flag
  // keeps its global `manta:artifacts:open` key there.
  const shownRight = useShownRightPanel(activeChatSessionId);
  const sidebarHidden = useSidebarHidden();

  // BET-713 fix: a SUCCESSFUL box self-upgrade restarts manta-server before the
  // `server:update-apply` RPC resolves, so the renderer's fetch dies with a bare
  // "Failed to fetch". That restart is the success signal, not a failure — we
  // only raise the update-failed banner for a STRUCTURED early failure
  // (`{ok:false, error}`) the RPC reports.
  //
  // The graceful flow: while `boxUpgrading` the server-update banner renders an
  // in-flight state (determinate steps while the box streams them, then an
  // indeterminate "Restarting the box…" once the restart drops the connection —
  // the frozen-step look is avoided because the server properly dies mid-step
  // 5/6 and the bar must not sit on a stale step). On reconnect we re-fetch the
  // version; once the box is no longer "behind" the whole banner + any stale
  // error/progress clear.
  const [boxUpgrading, setBoxUpgrading] = useState(false);

  // BET-1195: the DESKTOP leg's terminal INSTALL / app-restart beat — the
  // analogue of `boxRestarting`. Set right before `autoUpdateInstall()` (which
  // quits + reinstalls), it puts the bar into a non-dismissible, indeterminate
  // "Restarting Manta Desktop…" state. quitAndInstall gives no progress events,
  // so it is intentionally never cleared — the app dies a moment later, and
  // this is deliberately the last thing the user sees.
  const [desktopRestarting, setDesktopRestarting] = useState(false);

  // runUpdateAll state (stage 3, BET-1098). `updateAllRunRef` is true while a
  // run's DESKTOP install is pending; `updateAllBoxConfirmed` is true once the
  // box leg (if any) has completed AND the connection is confirmed back. A
  // standalone box update (Settings → About's "Update & restart") leaves
  // updateAllRunRef false, so the desktop-install gate never fires for it. The
  // confirm modal is promise-based so the orchestrator can await the choice.
  const updateAllRunRef = useRef(false);
  const updateAllBoxConfirmed = useRef(false);
  const updateAllResolvers = useRef<{ resolve: (ok: boolean) => void } | null>(null);

  // The box version at the moment the upgrade was started. The in-flight state
  // ends when the box comes back reporting a DIFFERENT one — see
  // boxUpgradeLanded. A ref, not state: it is click-scoped, must not trigger a
  // render, and must be readable in the effect without being a dependency.
  const upgradeFromVersionRef = useRef<string | null>(null);
  const [updateAllConfirmBody, setUpdateAllConfirmBody] = useState<string | null>(null);

  // Step 4 of runUpdateAll: once the desktop download has landed (updatePrompt
  // set) AND any box leg has completed + reconnected, restart into the new
  // desktop build. Idempotent — clears the run ref so it fires at most once.
  const finishUpdateAllOnce = () => {
    if (!updateAllRunRef.current) return;
    if (!useStore.getState().updatePrompt) return;
    if (!updateAllBoxConfirmed.current) return;
    updateAllRunRef.current = false;
    // BET-1195: the install/restart beat. Set BEFORE autoUpdateInstall — the
    // bar flips to the indeterminate "Restarting Manta Desktop…" state (the
    // desktop analogue of boxRestarting) as the last thing the user sees; the
    // window quits a moment later, so this state is never cleared by design.
    setDesktopRestarting(true);
    void window.api.autoUpdateInstall();
  };

  // Reconnect after a box self-upgrade → re-fetch the version pair so the
  // compatibility check re-evaluates against the box's NEW version. `boxUpgrading`
  // stays true until the refetch confirms the box advanced (bind in the reconcile
  // effect below) so the banner never flashes back to a re-clickable state mid-restart.
  useEffect(() => {
    if (connectionState.state !== "connected" && connectionState.state !== "idle") return;
    if (!boxUpgrading) return;
    setUpdateRefreshKey((k) => k + 1);
  }, [connectionState.state, boxUpgrading]);

  // Once the box restarts onto a DIFFERENT build than the one the upgrade was
  // started from (see boxUpgradeLanded — an edge, never the version-relationship
  // level), end the in-flight state and clear any stale update-failed banner +
  // frozen progress: the upgrade landed. A REAL early failure leaves the box on
  // the same build, so the state is instead cleared directly in applyServerUpdate
  // and the actionable banner persists for retry.
  useEffect(() => {
    if (!boxUpgrading) return;
    if (!boxUpgradeLanded(upgradeFromVersionRef.current, serverVersion)) return;
    setBoxUpgrading(false);
    useStore.getState().setUpdatingTarget(null);
    useStore.getState().setServerUpdateProgress(null);
    setUpdateError(null);
    // The box run has completed and the connection is confirmed back (the
    // reconnect refetch advanced the version). If runUpdateAll has a desktop
    // install waiting on the box leg, fire it now.
    updateAllBoxConfirmed.current = true;
    finishUpdateAllOnce();
  }, [boxUpgrading, serverVersion]);

  // Safety net: never leave the banner stuck in the in-flight state (e.g. the box
  // reconnected but somehow never advanced). Cap it; the user can then retry.
  useEffect(() => {
    if (!boxUpgrading) return;
    const t = setTimeout(() => {
      setBoxUpgrading(false);
      useStore.getState().setUpdatingTarget(null);
      useStore.getState().setServerUpdateProgress(null);
    }, BOX_UPGRADE_MAX_MS);
    return () => clearTimeout(t);
  }, [boxUpgrading]);

  // True while the box is restarting mid-upgrade (connection dropped). Drives the
  // indeterminate "Restarting the box…" presentation instead of a frozen step.
  const boxRestarting =
    boxUpgrading && connectionState.state !== "connected" && connectionState.state !== "idle";

  // OpenCode V2 cutover (slice C4): the blocking upgrade screen. Shown when the
  // box is on an older wire major than this desktop (K4 → "Upgrade box", which
  // raises the SAME confirm + applyServerUpdate flow every other box update
  // uses — it never calls serverUpdateApply itself), and then whenever the box
  // reports an upgrade in progress / failed / rolled back (K3), or refuses a
  // call with 503 {upgrade:true}. Rendered as a full-window overlay at the end
  // of this component; the shell stays mounted underneath so its state
  // survives and is simply re-read when the gate clears.
  const upgradeGate = useUpgradeGate({
    boxNeedsUpgrade: boxNeedsMajorUpgrade({ clientVersion, boxVersion: serverVersion }),
    boxUpdating: boxUpgrading,
    boxUpdateError: updateError?.message ?? null,
    boxUpdateProgress: serverUpdateProgress,
    apiGeneration,
    onCleared: () => {
      // The migration finished: the box's version and every list this shell
      // loaded against a mid-migration box (503s) are stale.
      setUpdateRefreshKey((k) => k + 1);
      void refresh();
    },
  });
  // The version was read before a box restart can have changed it. While the
  // gate is up, re-read it every time the stream (re)connects so the K4 test
  // clears once the box is on the new major.
  useEffect(() => {
    if (upgradeGate.visible && upgradeGate.connected) setUpdateRefreshKey((k) => k + 1);
  }, [upgradeGate.visible, upgradeGate.connected]);

  // "What's new" after an update: fetched on connect / reconnect / gate clear, and
  // held back while anything else owns the screen. Settings → About opens it by
  // hand (`showEntry`).
  const whatsNew = useWhatsNew({
    connected: connectionState.state === "connected",
    apiGeneration,
    gateVisible: upgradeGate.visible,
    blocked:
      settingsOpen ||
      searchOpen ||
      previewPath != null ||
      confirmServerUpdate ||
      updateAllConfirmBody != null ||
      resumeModalOpen,
  });

  // BET-1195: the DESKTOP leg's presentation, decided by the pure shared helper
  // (`desktopUpdateBusy`) so the banner and Settings can never disagree. null
  // while no desktop update is running; otherwise the download label/progress
  // or the terminal "Restarting Manta Desktop…" beat.
  const desktopBusy = desktopUpdateBusy({
    updatingTargetId,
    desktopDownloadPercent,
    desktopRestarting,
  });

  const applyServerUpdate = async () => {
    upgradeFromVersionRef.current = serverVersion;
    setBoxUpgrading(true);
    // Mark the server row as the in-flight target so Settings' per-target
    // spinner actually renders ("updating"). boxUpgrading alone only made the
    // row "busy" (disabled, NO spinner), which is exactly the missing server
    // loading state. Cleared on the reconcile / cap / early-failure paths below.
    useStore.getState().setUpdatingTarget("server");
    try {
      const res = await window.api.serverUpdateApply();
      if (res && res.ok === false) {
        useStore.getState().setUpdatingTarget(null);
        setBoxUpgrading(false);
        setUpdateError({ message: res.error || "Server update failed", raw: res.error ?? "" });
      }
    } catch (e) {
      // A bare connection error is the box restarting itself mid-update (the
      // success path) — swallow it; the reconnect + version re-check above
      // resolves the real outcome. Structured failures still raise the banner.
      if (isTransientUpdateNetworkError(e)) return;
      useStore.getState().setUpdatingTarget(null);
      setBoxUpgrading(false);
      setUpdateError({
        message: e instanceof Error ? e.message : String(e),
        raw: String(e),
      });
    }
  };

  // ===== Per-row CLI update (BET-1159) =====
  //
  // The renderer half of "click one CLI row, upgrade just that CLI". Exactly
  // one target updates at a time — the busy gate (any update in flight,
  // including a box upgrade) serializes against overlap. `updatingTargetId`
  // (set via the shared store) drives the row's spinner + disabled state while
  // the RPC is in flight; the server RPC (BET-1162) never rejects, so a
  // failure is read off `res.ok`. BET-1160/1161 already own the store slice
  // (`updatingTargetId`/`targetUpdateErrors`) and the per-row loading states;
  // this is only the CLI routing.
  const runCliUpdate = async (t: UpdateTarget) => {
    if (updatingTargetId != null || boxUpgrading) return;
    useStore.getState().setUpdatingTarget(t.id);
    try {
      const res = await window.api.serverCliUpdate(t.id);
      if (res && res.ok === false) {
        useStore.getState().setTargetUpdateError(t.id, res.error ?? "Update failed");
      } else {
        // The server invalidated its CLI-detector cache on success, so a fresh
        // probe now reflects the new version. AWAIT it BEFORE clearing the
        // loading state — otherwise the row re-renders the stale pre-upgrade
        // target for a frame and flickers back to the "Update" button.
        await refreshUpdateTargets().catch(() => {});
      }
    } catch (e) {
      // Defensive: the RPC's contract is to never reject, but a bare
      // connection error would strand the spinner forever. Record it as the
      // per-row error and let the row recover, never leave `updatingTargetId`
      // stuck.
      useStore.getState().setTargetUpdateError(
        t.id,
        e instanceof Error ? e.message : "Update failed",
      );
    } finally {
      useStore.getState().setUpdatingTarget(null);
    }
  };

  // ===== Desktop download (BET-1195) =====
  //
  // The ONE shared runner for the desktop download leg, used by BOTH call sites
  // (runUpdateAll's desktop leg and handleTargetUpdate's `desktop` branch — a
  // desktop update applied once through a second, subtly different copy is how
  // this feature lost its loading state the first time). It sets the shared
  // in-flight state (`updatingTargetId = "desktop"` + a 0% seed), runs the
  // download, and clears that state on EVERY terminal path as the never-stuck
  // invariant demands:
  //   - download resolves   → the `update-downloaded` event set updatePrompt;
  //                           the row/banner recover to the "restart" state.
  //   - download rejects    → clear + surface via the per-row error so the
  //                           row/banner recover to a retryable button (a bare
  //                           `.catch(()=>{})` would otherwise WEDGE the busy
  //                           state we just introduced).
  // The install/restart beat is NOT this function's job (it is App-level
  // finishUpdateAllOnce / the caller's), so it needs no knowledge of it.
  const runDesktopDownload = async () => {
    useStore.getState().setUpdatingTarget("desktop");
    useStore.getState().setDesktopDownloadPercent(0);
    try {
      await window.api.autoUpdateDownload();
      useStore.getState().setUpdatingTarget(null);
      useStore.getState().setDesktopDownloadPercent(null);
    } catch (e) {
      useStore.getState().setUpdatingTarget(null);
      useStore.getState().setDesktopDownloadPercent(null);
      useStore.getState().setTargetUpdateError(
        "desktop",
        e instanceof Error ? e.message : "Update download failed",
      );
    }
  };

  // The ONE per-target update router, shared by the Settings rows and the
  // banner's single-target path (BET-1159). Routes by target id — the only
  // discriminator (`isCliTarget`, never label or disruption). `desktop` keeps
  // its download, `server` keeps the box flow unchanged; every CLI id runs the
  // per-CLI upgrade above.
  const handleTargetUpdate = (t: UpdateTarget) => {
    if (isCliTarget(t)) {
      void runCliUpdate(t);
      return;
    }
    if (t.id === "desktop") {
      void runDesktopDownload();
      return;
    }
    // server — the box's own self-update flow (confirm → applyServerUpdate).
    setConfirmServerUpdate(true);
  };

  // ===== The ONE update action: runUpdateAll (stage 3, BET-1098) =====
  //
  // Desktop install is terminal and runs LAST — nothing can follow it. The
  // desktop bytes download concurrently with the box work, then the box leg
  // runs (with the destructive restart gated behind one confirm), then the
  // new desktop build installs once the box has completed AND reconnected.
  const runUpdateAll = async () => {
    const plan = planUpdateAll(updateTargets);

    // 1. One confirm if anything disruptive is about to happen. Cancelling
    //    cancels the WHOLE run — and because the desktop leg only STARTS after
    //    this point, a cancelled run has started nothing, so no desktop
    //    in-flight state is ever set (the never-stuck invariant). A CLI-only
    //    update (needsConfirm false) shows NO dialog at all: nothing disruptive
    //    happens, so nothing interrupts.
    if (plan.needsConfirm) {
      const ok = await new Promise<boolean>((resolve) => {
        updateAllResolvers.current = { resolve };
        setUpdateAllConfirmBody(plan.confirmBody.join(" "));
      });
      if (!ok) return;
    }

    if (plan.desktopInstall) updateAllRunRef.current = true;

    // 2. Desktop download in flight CONCURRENTLY with the box work — free
    //    wall-clock time. runDesktopDownload owns the desktop in-flight state
    //    and clears it on every terminal path. A rejection here degrades to "no
    //    desktop install at the end"; it must not abort the box leg.
    if (plan.desktopDownload) {
      void runDesktopDownload();
    }

    // 3. Box leg. `applyServerUpdate` owns boxUpgrading / serverUpdateProgress /
    //    boxRestarting / the 120s cap / isTransientUpdateNetworkError — reused
    //    wholesale. The reconnect + success-reconcile effects resolve the real
    //    outcome; `updateAllBoxConfirmed` flips true there (connection back),
    //    which is what releases the desktop install.
    if (plan.box) {
      updateAllBoxConfirmed.current = false;
      await applyServerUpdate();
    }

    // No box leg → nothing to wait for: mark the box confirmed now so the
    // desktop install fires as soon as the download lands (updatePrompt).
    if (!plan.box && plan.desktopInstall) {
      updateAllBoxConfirmed.current = true;
      finishUpdateAllOnce();
    }
  };

  // Desktop install fires the moment the download lands when there is no box
  // leg to wait on. For a boxed run this is inert until the reconcile effect
  // sets updateAllBoxConfirmed (connection confirmed back); both paths converge
  // on the idempotent finishUpdateAllOnce.
  useEffect(() => {
    finishUpdateAllOnce();
  }, [updatePrompt]);

  // The unified `updates` banner's action. The danger tone means "update
  // failed" → the only sensible action is a manual download. A SINGLE available
  // CLI target is precisely that CLI's per-row upgrade (BET-1159) — route it
  // through the per-target router instead of the whole-box run. Everything else
  // (mandatory, or 2+ available / mixed) runs the ONE orchestrator.
  const onUpdateBannerAction = () => {
    if (updateBanner?.tone === "danger") {
      void window.api.openExternal("https://mantaui.com/downloads/Manta-latest.dmg");
      return;
    }
    const avail = updateTargets.filter((t) => t.available && !t.manual);
    if (avail.length === 1 && isCliTarget(avail[0])) {
      handleTargetUpdate(avail[0]);
      return;
    }
    void runUpdateAll();
  };

  // "Remind me later": clear the failure + any server announce + the unified
  // list, so the banner hides until the next refresh (reconnect or the
  // Settings button). The sidebar --accent dot (updatePrompt) is untouched.
  const onUpdateBannerDismiss = () => {
    setUpdateError(null);
    setServerUpdatePrompt(null);
    useStore.getState().setUpdateTargets([]);
  };

  // BET-459: when a chat session is the visible pane, the SessionHeader owns
  // the single top-of-pane row (breadcrumb + mode toggle) — the app titlebar
  // is hidden so the two don't stack. Non-chat panes (terminal / AI-TUI /
  // new-session) keep the titlebar's drag region + breadcrumb + toggle.
  const isChatPaneActive = activeChatSessionId != null && mode === "chat";
  // The active chat session's working directory — the review pane resolves its
  // linked PR from it (BET-792).
  const activeChatCwd = activeChatSessionId
    ? (resolveSessionOwner(projects, activeChatSessionId)?.cwd ?? null)
    : null;

  // Which top banners render (the four renders below read these same flags).
  // The window's top-left corner then belongs to the banner, not the pane
  // headers under it (spec 2026-11-03 §1).
  const showReconnecting = !showOnboarding && activeBanner === "reconnecting";
  const showIncompatible = !showOnboarding && activeBanner === "incompatible";
  const showInFlightUpdate = !showOnboarding && (boxUpgrading || updatingTargetId != null || desktopRestarting);
  const showUpdates =
    !showOnboarding && activeBanner === "updates" && updateBanner !== null && !boxUpgrading && updatingTargetId == null;
  const topBannerShown = showReconnecting || showIncompatible || showInFlightUpdate || showUpdates;

  useTitleBarOverlaySync(shownRight);

  return (
    // data-screen is the visual harness's handle on the app shell (see
    // scripts/visual/screens.mjs), matching NewSessionScreen's. One stable
    // attribute per screen root, so the harness never depends on a class name
    // or a DOM position — both of which a redesign is expected to change.
    <div
      data-screen="session"
      className="h-full w-full flex bg-bg text-text relative"
      // The OS window controls overlay the app's corners (macOS traffic lights
      // top-left while the sidebar is hidden). Exactly one element owns each
      // corner — the banner if one shows, else the pane header — and reads these.
      style={cornerInsetVars({ isMac: IS_MAC, sidebarHidden, bannerShown: topBannerShown }) as CSSProperties}
    >
      <Sidebar
        ref={sidebarRef}
        hidden={sidebarHidden || narrowWm}
        onOpenSettings={() => setSettingsOpen(true)}
        onNewProject={openNewProject}
        onNewSessionInProject={openNewSessionInProject}
        onOpenResumeModal={() => setResumeModalOpen(true)}
        onOpenRoutines={openSchedules}
        routinesBadge={routinesBadge}
        routinesOpen={routinesView != null}
        agentsView={agentsView}
        needsBadge={needsBadge}
        fleetCount={fleetCount}
        onOpenAgents={setAgentsView}
        wmRail={wmRailEl()}
      />
      <main className="flex-1 flex flex-col min-w-0">
        {/* At most ONE full-width bar (BET-416 §E). `activeBanner` is the
            single highest-severity condition across reconnecting / incompatible
            / updates. The `updates` bar collapses all five old update kinds
            (version skew / update failed / server update / behind-compat /
            desktop) — its copy comes from describeUpdateBanner and renders via
            the SAME UpdateBar with a tone + busy/progress surface. "Update
            available" (a downloaded desktop auto-update) is no longer a bar —
            it is a small --accent dot on the Settings entry in the sidebar
            footer; the bar is reserved for states that actually block you. */}
        {showReconnecting && (
          <ReconnectingBanner
            state={connectionState}
            onRetryNow={() => window.api.connectionRetryNow()}
          />
        )}
        {showIncompatible && (
          <UpdateBar
            text={
              <>
                This server (v
                <span className="font-medium text-text">
                  {serverVersion ?? "?"}
                </span>
                ) is not supported by this app (v
                <span className="font-medium text-text">
                  {clientVersion ?? "?"}
                </span>
                ).
              </>
            }
            actionLabel="Learn more"
            onAction={() => {
              void window.api.openExternal("https://mantaui.com/install");
            }}
            onDismiss={() => {
              setBoxIncompatible(false);
              dismiss();
            }}
          />
        )}
        {/* In-flight update bar — rendered UNCONDITIONALLY (not gated on
            `activeBanner`) so banner priority can't hide it. When the box
            restarts itself at the end of an update the events link drops,
            which flips `activeBanner` to the higher-priority `reconnecting` and
            UNMOUNTS an `activeBanner === "updates"`-gated bar — so without this
            the loader vanished exactly at the restart phase, when a loading
            state matters most. `boxUpgrading` stays true until the version
            re-check confirms the box advanced (or the 120s cap / a real early
            failure). */}
        {showInFlightUpdate && (
          <UpdateBar
            text={updateBanner?.text ?? "Updating…"}
            actionLabel={updateBanner?.actionLabel ?? "Update"}
            onAction={onUpdateBannerAction}
            dismissible={false}
            tone={updateBanner?.tone}
            busy
            // BET-1195: each in-flight leg presents its own bar. The box leg
            // keeps its determinate step progress / "Restarting the server…";
            // the DESKTOP leg (the gap BET-1160 left) shows its download percent
            // while downloading and the terminal "Restarting Manta Desktop…"
            // beat before install — both from the shared `desktopUpdateBusy`
            // helper so this bar and Settings always agree.
            progress={
              boxUpgrading
                ? !boxRestarting
                  ? serverUpdateProgress ?? undefined
                  : undefined
                : desktopBusy?.progress ?? undefined
            }
            busyLabel={
              boxUpgrading
                ? boxRestarting
                  ? "Restarting the server…"
                  : "Updating…"
                : desktopBusy?.busyLabel ?? "Updating…"
            }
          />
        )}
        {showUpdates && updateBanner && (
          <UpdateBar
            text={updateBanner.text}
            actionLabel={updateBanner.actionLabel}
            onAction={onUpdateBannerAction}
            onDismiss={onUpdateBannerDismiss}
            dismissible={updateBanner.dismissible}
            tone={updateBanner.tone}
            // BET-1160: treat ANY in-flight update (a per-CLI run sets
            // updatingTargetId; the box leg sets boxUpgrading) as busy — the
            // action is disabled and the bar shows its in-flight progress. The
            // boxUpgrading determinate/indeterminate surface is unchanged.
            busy={boxUpgrading || updatingTargetId != null}
            progress={boxUpgrading && !boxRestarting ? serverUpdateProgress ?? undefined : undefined}
            busyLabel={boxRestarting ? "Restarting the server…" : "Updating the server…"}
          />
        )}
        {/* The Routines and Agents panes carry their own header; this one would
            stack above it naming the hidden terminal. */}
        {!isChatPaneActive && !paneAside && (
        <div
          className="titlebar-drag h-11 border-b border-border flex items-center pr-4 gap-2 min-w-0"
          style={{ paddingLeft: "max(var(--sp-4), var(--pane-inset-x, 0px))" }}
        >
          <SidebarRevealButton />
          <div className="text-meta text-text-muted flex items-center gap-2 min-w-0">
            {activeProjectName && (
              <span className="text-text-faint shrink-0">
                {activeProjectName}
                {activeWinName && ` / ${activeWinName}`}
              </span>
            )}
            {/* Connection status pill — only shown when the events WS is in a
                non-connected state (reconnecting / stalled / closed). The
                controller fires onState on every transition, so this reflects
                live state without polling. Hidden in SSH mode (no WS) and
                when connected (no signal needed). The full-width
                ReconnectingBanner above surfaces the same state with more
                detail (attempt count, next-backoff delay, Retry button); the
                pill is kept for at-a-glance context inside the titlebar. */}
            {connectionState.state !== "connected" &&
              connectionState.state !== "idle" && (
                <span
                  className="shrink-0 text-text-faint"
                  title={describeConnection(connectionState)}
                >
                  · {describeConnection(connectionState)}
                </span>
              )}
            {/* BET-678: the box's tmux is unreachable — its last refresh tick
                failed. Keep serving the last-known session list but surface a
                subtle amber marker so "stale data" isn't read as "the box is
                empty". */}
            {boxStale && (
              <span
                className="shrink-0 inline-flex items-center gap-1 text-text-faint"
                title="The server's tmux is unreachable — showing the last known session list."
              >
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full shrink-0 bg-warn"
                  aria-hidden="true"
                />
                last known state
              </span>
            )}
          </div>

          {/* Session-mode toggle (BET-459): a terminal glyph that swaps
              Terminal ↔ Chat — the icon-button presentation of the old
              <select>, keeping its accessible name. WebkitAppRegion opts out
              of the titlebar's Electron drag region so the button is
              clickable. Only shown for an active chat session (the non-chat
              pane header). */}
          {activeChatSessionId && (
            <button
              type="button"
              onClick={() => setMode(mode === "terminal" ? "chat" : "terminal")}
              className="text-text-faint hover:text-text hover:bg-fill-hover rounded-xs p-1 inline-flex items-center ml-auto"
              style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
              title={`Switch to ${mode === "terminal" ? "Chat" : "Terminal"}`}
              aria-label={mode === "terminal" ? "Chat" : "Terminal"}
            >
              <TerminalIcon size={16} aria-hidden="true" />
            </button>
          )}
          {/* Trailing spacer — Windows paints min/max/close over the top-right
              of the window; this keeps the mode button from sliding under
              them. Zero-width everywhere else. */}
          <div className="titlebar-inset-right" />
        </div>
      )}
        {/* Narrow new shell (plan row 27): the ≡ above any page that has no top bar of its own (Home has its own). It is the shell's, not the chat header's. */}
        {narrowWm && !wmHome && wmTeamView == null && !wmArtifactsPage && wmSchedulesView == null && !wmProject.view && <WmNarrowBar open={wmDrawerOpen} onOpen={() => setWmDrawerOpen(true)} />}
        {/* A project's page (P2): its own top bar (breadcrumb and tabs) over whichever tab is showing. */}
        {wmProject.view && wmSession == null && (
          <ProjectTopBar
            name={wmProject.name}
            tab={wmProject.view.tab}
            busy={wmProject.busy}
            onTab={(t) => void wmProject.selectTab(t)}
            onOpenMenu={narrowWm ? () => setWmDrawerOpen(true) : undefined}
            menuOpen={wmDrawerOpen}
          />
        )}
        {/* A terminal opened from the Sessions tab (P5): today's terminal, full height, under a bar of its own. */}
        {wmProject.view && wmSession?.kind === "terminal" && (
          <TerminalBar
            project={wmProject.name}
            tmuxSession={wmSession.tmuxSession}
            windowIndex={wmSession.windowIndex}
            onChat={() => void wmProject.selectTab("conversation")}
            onClose={() => wmProject.sessions?.back()}
            onOpenMenu={narrowWm ? () => setWmDrawerOpen(true) : undefined}
            menuOpen={wmDrawerOpen}
          />
        )}
        <div className="flex-1 relative">
          {projects.length === 0 && !loaded ? (
            // Config hasn't arrived yet. `loaded` is false on the FIRST paint
            // (it flips in applyConfig, after main.tsx's async configGet), so
            // without this gate the zero-project branch below mounts for one
            // commit on every boot — including a fresh, unpaired install where
            // `window.api` is still the preload OS-bridge subset. The
            // composer's mount effect then called httpApi-only methods and
            // threw "opencodeModels is not a function" from the commit phase,
            // unmounting the tree BEFORE onboarding could ever render (the
            // whole app went blank on first launch). Onboarding needs `loaded`
            // too, so neither branch may render until config is in.
            <div className="h-full w-full flex items-center justify-center">
              <MantaLoader size="screen" />
            </div>
          ) : projects.length === 0 ? (
            // Zero-project state (BET-416 §F / BET-417 §A): the new-session
            // composer IS the app's zero state. An unpaired config routes to
            // onboarding, so this branch is only reached when the box IS
            // paired but has no projects yet. The auto-create effect above
            // guarantees an active new-project draft here; use it when present
            // (and render a blank for the one frame before it lands).
            activeDraft ? (
              <NewSessionScreen draftId={activeDraft.id} />
            ) : (
              <div className="h-full w-full flex items-center justify-center">
                <MantaLoader />
              </div>
            )
          ) : (
            <>
              {/* Terminal / AI-TUI layer (BET-138, BET-347): one per
                  (tmuxSession, windowIndex, modeId) triple, kept mounted so
                  the shell/CLI stays warm. Adopted + manta-created windows
                  share this loop — `tmuxTarget` is the only diff (BET-347). */}
              {[...visitedModes.current.entries()].map(([key, m]) => {
                const isActiveThisMode =
                  !paneAside &&
                  activeProjectName === m.tmuxSession &&
                  activeWin?.index === m.windowIndex &&
                  mode === (m.modeId === "terminal" ? "terminal" : `tui:${m.modeId}`);
                const launcherDef = m.modeId === "terminal"
                  ? undefined
                  : availableLaunchers.find((l) => l.id === m.modeId);
                // The box resolves the saved launch options at spawn (WS11 D3); an older box is sent its own
                // flag defaults so no option is silently dropped.
                const launcher = launcherDef ? launcherSpawnPayload(launcherDef) : undefined;
                return (
                  <PanelShell key={`term:${key}`} active={isActiveThisMode}>
                    <Terminal
                      sessionKey={key}
                      cwd={m.cwd}
                      launcher={launcher}
                      tmuxTarget={m.tmuxTarget}
                      active={isActiveThisMode}
                    />
                  </PanelShell>
                );
              })}
              {/* Chat panels (opencode chat-mode windows): one per visited */}
              {/* session id, visible only when it's the active session AND */}
              {/* the active session's current mode is "chat". */}
              {visitedChatIds.map((sid) => {
                // owner is null if the window was killed remotely but manta
                // still has the panel mounted — fork/delete buttons
                // gracefully no-op then.
                const owner = resolveSessionOwner(projects, sid);
                const isActiveChat = !paneAside && sid === activeChatSessionId && mode === "chat";
                const ownerWinName = owner
                  ? (projects
                      .find((p) => p.tmuxSession === owner.tmuxSession)
                      ?.windows.find((w) => w.index === owner.windowIndex)?.name ?? null)
                  : null;
                return (
                  <PanelShell key={`chat:${sid}`} active={isActiveChat}>
                    <ExplorerSplit sessionId={sid} cwd={owner?.cwd ?? ""} active={isActiveChat && owner != null}>
                    <ChatPanel
                      sessionId={sid}
                      tmuxSession={owner?.tmuxSession ?? null}
                      windowIndex={owner?.windowIndex ?? null}
                      cwd={owner?.cwd ?? ""}
                      isActive={isActiveChat}
                      projectName={owner?.tmuxSession ?? null}
                      winName={ownerWinName}
                      mode={mode}
                      onModeChange={setMode}
                      availableLaunchers={availableLaunchers}
                      artifactsOpen={shownRightPanel(sid) === "artifacts"}
                      onToggleArtifacts={() => toggleArtifacts(sid)}
                      autoSubmit={
                        autoSubmitPrompt?.sid === sid ? autoSubmitPrompt : undefined
                      }
                      registerModelControl={registerModelControl}
                      unregisterModelControl={unregisterModelControl}
                      seedPrompt={seedPrompt?.sid === sid ? seedPrompt : undefined}
                    />
                    </ExplorerSplit>
                  </PanelShell>
                );
              })}
              {/* New-session DRAFT layer: shown over the always-mounted
                  session panels when a draft is the active view (user hit +
                  / Cmd+N/T). The session panels below stay mounted, so
                  switching back to a real session (setActive clears
                  activeDraftId) reveals it with state intact. The sidebar
                  stays visible so the user can click another session. */}
              <PanelShell key="routines" active={routinesView != null}>
                {routinesView && (
                  <RoutinesRoot
                    view={routinesView}
                    setView={setRoutinesView}
                    summary={routinesSummary}
                    error={routinesError}
                    reload={reloadRoutines}
                  />
                )}
              </PanelShell>
              {/* Agent pages (agent screens spec §2.1, §2.2): the Fleet page or one agent's profile, in the same slot as the
                  Routines pane. */}
              <PanelShell key="agents" active={agentsView != null}>
                {agentsView && <AgentsRoot view={agentsView} setView={setAgentsView} needs={needs} tasks={fleetTasks} />}
              </PanelShell>
              {/* The new shell's Home (UI build plan P1): the same slot as the Routines and Agents panes. */}
              <PanelShell key="wm-home" active={wmHome}>
                {wmHome && <Home needs={needs} onOpenNeedsPage={() => setAgentsView({ page: "needs" })} onOpenProject={wmProject.open} onOpenMenu={narrowWm ? () => setWmDrawerOpen(true) : undefined} menuOpen={wmDrawerOpen} />}
              </PanelShell>
              {/* A project's Overview (P2): the same slot. Its Conversation and File explorer tabs are the chat panel above. */}
              <PanelShell key="wm-project" active={wmProjectOverview || wmProjectArtifacts || wmProjectSessions}>
                {wmProjectOverview && wmProject.view && <Overview key={wmProject.view.slug} slug={wmProject.view.slug} name={wmProject.name} needs={needs} onOpenNeedsPage={() => setAgentsView({ page: "needs" })} />}
                {wmProjectArtifacts && wmProject.view && <ArtifactsScreen key={wmProject.view.slug} project={{ slug: wmProject.view.slug, name: wmProject.name }} />}
                {wmProjectSessions && wmProject.view && wmProject.sessions && wmSession == null && <SessionsTab key={wmProject.view.slug} slug={wmProject.view.slug} name={wmProject.name} tasks={fleetTasks} actions={wmProject.sessions} />}
                {wmProjectSessions && wmProject.view && wmProject.sessions && wmSession?.kind === "agent" && (
                  <AgentSessionView
                    key={`${wmProject.view.slug}:${wmSession.key}`}
                    slug={wmProject.view.slug}
                    name={wmProject.name}
                    sessionKey={wmSession.key}
                    tasks={fleetTasks}
                    onBack={wmProject.sessions.back}
                    onOpenTerminal={wmProject.sessions.openTerminal}
                    onOpenMenu={narrowWm ? () => setWmDrawerOpen(true) : undefined}
                    menuOpen={wmDrawerOpen}
                  />
                )}
              </PanelShell>
              {/* The global Artifacts screen (P3): the same slot. */}
              <PanelShell key="wm-artifacts" active={wmArtifactsPage}>
                {wmArtifactsPage && <ArtifactsScreen onOpenMenu={narrowWm ? () => setWmDrawerOpen(true) : undefined} menuOpen={wmDrawerOpen} />}
              </PanelShell>
              {/* The new shell's Team list and agent pages (P7): the same slot. */}
              {/* The new shell's Schedules list and a schedule's page (P8): the same slot. */}
              <PanelShell key="wm-schedules" active={wmSchedulesView != null}>
                {wmSchedulesView && <SchedulesRoot view={wmSchedulesView} setView={setWmView} summary={routinesSummary} error={routinesError} reload={reloadRoutines} onOpenMenu={narrowWm ? () => setWmDrawerOpen(true) : undefined} menuOpen={wmDrawerOpen} />}
              </PanelShell>
              <PanelShell key="wm-team" active={wmTeamView != null}>
                {wmTeamView && <TeamRoot view={wmTeamView} setView={setWmView} needs={needs} tasks={fleetTasks} onOpenMenu={narrowWm ? () => setWmDrawerOpen(true) : undefined} menuOpen={wmDrawerOpen} />}
              </PanelShell>
              {activeDraft && !routinesView && !agentsView && (
                <div className="absolute inset-0 z-30 bg-bg">
                  <NewSessionScreen draftId={activeDraft.id} />
                </div>
              )}
            </>
          )}
        </div>
      </main>
      {narrowWm && (
        <WmDrawer open={wmDrawerOpen} onClose={() => setWmDrawerOpen(false)}>
          {wmRailEl(() => setWmDrawerOpen(false))}
        </WmDrawer>
      )}
      {/* BET-723 §D4: ONE global toast host, rendered over every pane type
          (terminal / TUI / draft / chat) as a sibling of <main>. */}
      {/* WM-P9: the new shell draws its own toast region (work/WmToasts), top right, with the pings */}
      {!showOnboarding && (wm ? <WmToasts onOpen={wmPings.open} /> : <GlobalToasts />)}
      {/* The task side panel of the new shell (P2): one for the whole app; anything that names a task opens it (work/taskPanelStore). */}
      {wm && <WorkTaskPanel onShowWhere={wmProject.showWhere} />}
      {wm && <ArtifactPanels onShowWhere={wmProject.showWhere} />}
      {wm && <DecisionContextPanel />}
      {/* BET-659: the Artifacts panel — a fixed-width sibling of <main>, so a
          chat pane is required for it to show (there's no panel to open in a
          terminal). The outer shell is already `flex` and <main> is
          `flex-1 min-w-0`, so this needs no layout change. */}
      {isChatPaneActive && !paneAside && (
        <ArtifactsPanel
          sessionId={activeChatSessionId}
          cwd={activeChatCwd}
          open={shownRight === "artifacts"}
        />
      )}
      {/* An agent task's details (agent screens spec §2.5): the same right slot, so opening it closes Explorer / Artifacts. */}
      {isChatPaneActive && !paneAside && shownRight === "task" && (
        <TaskSidePanel sessionId={activeChatSessionId} />
      )}
      {/* The project chat's "All topics" (consolidated work, phase 3): the same right slot, so opening it closes Explorer / Artifacts / the task panel. */}
      {isChatPaneActive && !paneAside && shownRight === "topics" && activeChatSessionId && (
        <AllTopicsPanel sessionId={activeChatSessionId} />
      )}
      {settingsOpen && (
        <Settings
          onClose={() => setSettingsOpen(false)}
          initialSection={settingsSection}
          // Settings → About's "Update & restart" opens the SAME confirm the
          // update banner opens, so the box is only ever updated down one path
          // (confirm → applyServerUpdate → progress → 120s cap → transient-error
          // handling). Settings deliberately does not call serverUpdateApply()
          // itself; a second call site would be a second copy of all of that.
          onRequestServerUpdate={() => setConfirmServerUpdate(true)}
          // BET-1160: Settings needs the aggregate busy to disable its rows
          // while a box update runs (boxUpgrading is App-local, not in the
          // store); the per-target in-flight/error state it reads from the
          // store itself.
          busy={boxUpgrading || updatingTargetId != null}
          // BET-1159: per-row CLI updates. App owns the single-router
          // discriminator (`isCliTarget`) and the per-CLI run; Settings only
          // needs to delegate a CLI row to it.
          onCliUpdate={(t) => void runCliUpdate(t)}
          // BET-1195: the desktop row delegates to App's single desktop
          // download runner (runs through the shared store so Settings and the
          // banner can never disagree), and receives the App-local restart beat
          // so the row can't present a download that the banner says is
          // restarting.
          onDesktopUpdate={() => void runDesktopDownload()}
          desktopRestarting={desktopRestarting}
          // About → "What's new": close Settings, then show the newest entry.
          onShowWhatsNew={(entry) => {
            setSettingsOpen(false);
            whatsNew.showEntry(entry);
          }}
        />
      )}
      {previewPath && (
        <ArtifactPreview
          artifacts={previewArtifacts}
          index={0}
          onClose={() => setPreviewPath(null)}
          onDownload={(a) => void saveToDownloads(a.href)}
          onAttach={null}
        />
      )}
      {searchOpen && activeChatSessionId != null && (
        <SearchPalette
          sessionId={activeChatSessionId}
          projects={projects}
          onJumpToWindow={jumpToWindow}
          onClose={() => setSearchOpen(false)}
        />
      )}
      {/* OpenCode V2 cutover (C4): the blocking, non-dismissible upgrade screen.
          Placed BEFORE the confirm modals below so, at the same z-level, the
          "Update Manta Server?" confirm that its "Upgrade box" button raises
          paints above it. */}
      <UpgradeGate
        view={upgradeGate.view}
        onUpgradeBox={() => setConfirmServerUpdate(true)}
        onRetry={upgradeGate.retry}
        onRollback={upgradeGate.rollback}
      />
      {/* Box self-update confirm: restarting opencode ends every in-flight
          agent turn, so the destructive restart needs explicit consent before
          the update starts. */}
      <ConfirmModal
        open={confirmServerUpdate}
        title="Update Manta Server?"
        body="This restarts opencode, which will end every agent turn currently running in any session. Any unsaved work in a running turn is lost."
        confirmLabel="Update & restart"
        confirmTone="primary"
        onConfirm={() => {
          setConfirmServerUpdate(false);
          void applyServerUpdate();
        }}
        onCancel={() => setConfirmServerUpdate(false)}
      />

      {/* "Update everything?" (runUpdateAll). One confirm for the WHOLE run
          (desktop + box). The body is planUpdateAll's ordered sentences; the
          resolvers route the user's choice back to the awaiting orchestrator.
          Cancelling cancels the run including the desktop download in flight —
          it is simply never installed. */}
      <ConfirmModal
        open={updateAllConfirmBody != null}
        title="Update everything?"
        body={updateAllConfirmBody ?? ""}
        confirmLabel="Update"
        confirmTone="primary"
        onConfirm={() => {
          setUpdateAllConfirmBody(null);
          updateAllResolvers.current?.resolve(true);
          updateAllResolvers.current = null;
        }}
        onCancel={() => {
          setUpdateAllConfirmBody(null);
          updateAllResolvers.current?.resolve(false);
          updateAllResolvers.current = null;
        }}
      />

      {/* Resume after limit reset (BET-1049). Rendered at App level (like the
          toasts) so it works over any pane. Opened from the sidebar pill or
          the limit toast's "Keep going at reset"; closing stamps last-looked
          so "new" badges clear. The box supplies the rows (and their names). */}
      <UsageResumeModal open={resumeModalOpen} onClose={() => setResumeModalOpen(false)} />
      {whatsNew.view && (
        <WhatsNewModal
          key={whatsNew.view.entries[0].version}
          entries={whatsNew.view.entries}
          previous={whatsNew.view.previous}
          onClose={whatsNew.close}
          onOpenRoutines={openSchedules}
          onOpenSettings={(section) => {
            setSettingsSection(section);
            setSettingsOpen(true);
          }}
        />
      )}
    </div>
  );
}
