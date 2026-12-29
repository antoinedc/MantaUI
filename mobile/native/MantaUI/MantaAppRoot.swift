import Combine
import SwiftUI

// ===========================================================================
// S2 — application gate (BET-594).
//
// Routes the fresh install into the onboarding/joiner flow (§5), and a paired
// device into the main destination (the S3 session list replaces the current
// content shell). The capture harness's scenes (`MANTA_SCENE`/`MantaScene`)
// bypass the pair gate so the measurement fixtures remain reachable and the
// S4b baseline stays reproducible.
// ===========================================================================

@MainActor
struct MantaAppRoot: View {
    @EnvironmentObject private var store: MantaEventStore
    @EnvironmentObject private var sessionStore: SessionListStore
    @EnvironmentObject private var upgradeStore: UpgradeStore
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var flow: MantaOnboardingFlow
    /// C2: the app-wide router. Injected below on the root `Group`, so every
    /// screen — and every sheet or cover presented from one — can reach it.
    @StateObject private var navigator = MantaNavigator()
    /// WS11 D1: the app's one capability reader (`GET /api/version`), injected below.
    /// Refreshed on every (re)connect of the event stream, reset on a box change.
    @StateObject private var capabilities = BoxCapabilitiesStore.shared
    /// M-09-3: WS09's app-wide usage alerts + resume-after-limit presentation.
    @ObservedObject private var usageAlerts = UsageAlertsStore.shared
    /// M-10-1: the phone's own theme override (device-local; System follows the
    /// phone). Written by Settings → Appearance.
    @AppStorage(SettingsAppearance.storageKey) private var themePref = SettingsAppearance.systemValue
    @State private var paired: Bool
    /// A pairing payload that arrived while already paired — pending the
    /// "Switch box?" confirmation (BET-702).
    @State private var switchRequest: MantaPairing.PairPayload?
    /// Guards the once-per-launch outbox migration: prompts left `waiting`/
    /// `sending` when the process died become `.failed`. Must run exactly once,
    /// before any session screen reads the outbox (BET-1263).
    @State private var didFailStale = false

    init() {
        // UI-test / verification seam (BET-702): `MANTA_UI_FORCE_PAIRED` makes
        // the app boot into the paired destination WITHOUT touching the real
        // Keychain, so the "Switch box?" re-pair path is reachable from a
        // UITest with no persistent credentials write.
        let env = ProcessInfo.processInfo.environment
        let forcedPaired = env["MANTA_UI_FORCE_PAIRED"] == "1"
        let isPaired = forcedPaired ? true : (try? KeychainCredentialStore.shared.load()) != nil
        _paired = State(initialValue: isPaired)
        _flow = StateObject(wrappedValue: MantaOnboardingFlow(onPaired: {}))
    }

    private var tokens: Tokens {
        Tokens.scheme(colorScheme)
    }

    /// Scene selector for the capture harness. Prefers the launch environment,
    /// falls back to the app's UserDefaults (which is how the hierarchy leg's
    /// test-managed launch receives the same selection as the `simctl launch`
    /// screenshot leg). Mirrors RootView.harnessScene.
    private var scene: String? {
        if let s = ProcessInfo.processInfo.environment["MANTA_SCENE"], !s.isEmpty {
            return s
        }
        return UserDefaults.standard.string(forKey: "MantaScene")
    }

    var body: some View {
        Group {
            if let scene, scene.hasPrefix("onboarding") {
                // S2 joiner screens as measurement scenes (onboarding-<screen>).
                MantaOnboardingRoot(flow: flow, tokens: tokens)
                    .onAppear { flow.prepare(onboardingScene: scene) }
                    .onAppear {
                        flow.onPaired = commitPairing
                    }
            } else if let scene, scene == "chat-overflow-clear" {
                // BET-628 capture scene — raises the real ChatOverflowSheet so
                // the Clear confirmation (native action sheet) is captureable.
                ChatOverflowCaptureScene()
            } else if let scene, scene == "side-chat" {
                // A side chat's header and unavailable states, with invented data.
                LineCaptureScene()
            } else if let scene, scene == "chat-loading" {
                // D2 / BET-631 fixture: the transcript-shaped session-loading
                // skeleton as a deterministic measurement scene (real
                // `ChatLoadingSkeleton`, no live box required).
                ChatLoadingScene()
            } else if let scene, scene == "chat-markdown" {
                // BET-671 fixture: render the real `MantaProse` wrapper against a
                // sample turn (bold/italic/inline code, fenced code, table) —
                // the acceptance fixtures, no live box required.
                MantaProseCaptureScene()
            } else if let scene, scene == "step-rows" {
                // BET-1212 fixture: render the REAL step-group rows inside their
                // grouped container against a fixed sample (running + completed
                // steps, an expanded output well, a roll-up, a subagent row) —
                // so the tool-call grouping is measurable with no live box.
                MantaStepRowsCaptureScene()
            } else if let scene, scene == "asks-list" {
                // A project's side chats over invented lines, no box.
                AskListCaptureScene()
            } else if let scene, scene == "voice-note-stored" {
                // BET-1050 harness fixture: render the real `VoiceNotePlayerRow`
                // (the `.stored` waveform) for a finished note, so the stored/
                // playback path is evidenced on-device with no live box — the
                // overflow bug never touched this path, but the reviewer asked
                // to see it render post-change.
                VoiceNoteStoredCaptureScene()
            } else if let scene, !scene.isEmpty {
                // Capture-harness fixture mode — bypass the pair gate so the
                // measurement scenes stay reachable (S4b parent/child baseline).
                RootView()
            } else if paired {
                // Paired → main destination (S3): the session list. S4 wires
                // tap-open's chat to live data; S3 delivers the list, its
                // actions, and creation.
                SessionListView(store: sessionStore)
                    // M-07-3: the agent-file notice ("AI sent you a file") over the
                    // session list and any pushed chat; beneath the upgrade overlay.
                    .overlay(alignment: .bottom) {
                        if scene == nil { ArtifactAgentFileNotice() }
                    }
                    .onAppear {
                        if !didFailStale {
                            didFailStale = true
                            _ = PendingPromptStore.failStaleOnLaunch()
                        }
                        startModelPrefs()
                        store.start()
                    }
                    .task { await sessionStore.refresh() }
                    .task { await AppIconNumber.refresh() }
            } else {
                MantaOnboardingRoot(flow: flow, tokens: tokens)
                    .onAppear {
                        flow.onPaired = commitPairing
                    }
            }
        }
        // C4 (OpenCode V2 cutover): while the box migrates onto V2 every data
        // route answers 503, so a paired device shows the box's upgrade
        // instead — read-only, not dismissible, gone the moment the box says it
        // is done. Only over the paired destination: never over onboarding or a
        // capture-harness scene.
        .overlay {
            if paired, scene == nil, let model = upgradeStore.screen {
                UpgradeScreen(model: model, tokens: tokens)
                    .transition(.opacity)
            }
        }
        // M-09-3: the usage banner (90 % / limit) and the resume-after-limit sheet,
        // only over the paired destination.
        .overlay(alignment: .top) {
            if paired, scene == nil { UsageAlertBanner(store: usageAlerts) }
        }
        .sheet(isPresented: Binding(
            get: { paired && scene == nil && usageAlerts.resumeSheetPresented },
            set: { usageAlerts.resumeSheetPresented = $0 }
        )) {
            UsageResumeSheet(sessions: sessionStore, usage: usageAlerts)
        }
        .preferredColorScheme(SettingsAppearance.preference(for: themePref).colorScheme)
        .environmentObject(navigator)
        .environmentObject(capabilities)
        .modifier(VoiceAutoSend())
        .modifier(BoxPageLinks())
        .onReceive(store.$connectionState) { state in
            guard paired, scene == nil, state == .connected else { return }
            Task { await capabilities.refresh() }
        }
        // M-10-2: "Remove server" finished on this phone (its credentials are
        // gone). Tear down the box's stream and state and return to onboarding —
        // never leave the old box's sessions on screen.
        // Receive on the main queue: the notification can be posted from any thread, and this closure is
        // main-actor isolated (Swift 6 traps when it runs elsewhere).
        .onReceive(NotificationCenter.default.publisher(for: .mantaBoxRemoved).receive(on: DispatchQueue.main)) { _ in
            store.stop()
            capabilities.resetForBoxChange()
            sessionStore.resetForBoxChange()
            UsageAlertsStore.shared.resetForBoxChange()
            ChatModelCatalog.shared.resetForBoxChange()
            TranscriptMediaStore.shared.resetForBoxChange()
            navigator.reset()
            flow.isSwitching = false
            flow.backToEntry()
            paired = false
        }
        // S8 (BET-600): a pairing link — either the manta:// custom scheme or
        // the associated-domain universal link (https://app.mantaui.com/m/…)—
        // is parsed and fed into the S2 onboarding flow. Delivery happens via
        // onOpenURL (warm launch) and MantaPairingRouter (cold start through
        // the app delegate's continue userActivity); both converge here.
        // Coming back to the app re-syncs. Nothing observed the scene phase
        // before, so `MantaEventStore.resume()` — written for exactly this and
        // documented as "App foreground / resume" — had ZERO call sites: iOS
        // suspends the process, the /events socket dies, its timers stop, and
        // on return the app sat on whatever it had when it went away. Combined
        // with a list fetch that only ran once at launch, a session list that
        // went stale or blank stayed that way until the app was force-quit —
        // which is precisely the "kill and restart and they're back" symptom.
        .onChange(of: scenePhase) { phase in
            // Backgrounded: the events socket closes after a short grace and the reconnect give-up starts.
            if phase == .background, paired { store.enteredBackground() }
            guard phase == .active, paired else { return }
            MantaPushService.applyRegistrationState()
            store.resume()
            Task { await AppIconNumber.refresh() }
            Task { await sessionStore.refresh() }
            // Which AI CLIs are installed (and the user's launch flags) can change
            // while the app is away; not part of every list refresh (it is slow).
            Task { await sessionStore.refreshLaunchers() }
            Task { await upgradeStore.refresh() }
        }
        .onOpenURL { url in
            // A page link tapped in a chat (`PageMarkdown`), else a pairing link.
            if paired, PagePresenter.open(url: url) { return }
            _ = MantaPairingRouter.route(url)
        }
        .onReceive(MantaPairingRouter.shared.$pendingPayload) { payload in
            guard let payload else { return }
            // The staged payload is consumed here — clear it so link handling
            // isn't state-dependent (the same link must stage once).
            MantaPairingRouter.shared.pendingPayload = nil
            if paired {
                // Paired device + a pairing link = a re-pair onto a different
                // box. Present the "Switch box?" confirmation instead of
                // silently ignoring the link (BET-702).
                switchRequest = payload
            } else {
                flow.receive(payload: payload)
            }
        }
        .sheet(isPresented: Binding(
            get: { switchRequest != nil },
            set: { if !$0 { switchRequest = nil } }
        )) {
            if let request = switchRequest {
                MantaSwitchBoxSheet(
                    tokens: tokens,
                    currentHost: currentBoxHost,
                    newHost: newBoxHost(for: request),
                    onCancel: { switchRequest = nil },
                    onSwitch: { beginSwitch(request) }
                )
            }
        }
    }

    /// Shared completion for a successful pairing, fresh or re-pair. When the
    /// flow is in "Switch box" mode, first tear down the old box's event
    /// stream and wipe its session list so nothing from the previous box
    /// bleeds into the new one (BET-702).
    private var commitPairing: () -> Void {
        {
            if flow.isSwitching {
                store.stop()
                capabilities.resetForBoxChange()
                sessionStore.resetForBoxChange()
                UsageAlertsStore.shared.resetForBoxChange()
                ChatModelCatalog.shared.resetForBoxChange()
                TranscriptMediaStore.shared.resetForBoxChange()
                navigator.reset()
            }
            paired = true
            // Wire the box model-prefs mirror for the newly-paired box (also
            // runs the one-shot migration of the old device-local keys). The
            // session-list onAppear starts it again on a normal launch; both
            // are idempotent, and subscribing before `start()` means no event
            // can slip past the listener registration.
            startModelPrefs()
            store.start()
            MantaPushService.registerAfterPairing()
        }
    }

    /// Fetch the box model-prefs store once, subscribe to its `updated` bus
    /// event, and run the one-shot migration of the old UserDefaults keys.
    /// Idempotent — safe to call on every paired launch and after a re-pair.
    private func startModelPrefs() {
        ChatModelPrefs.shared.subscribe(to: store)
        ChatModelPrefs.shared.startIfNeeded()
        // M-09-3: WS09's alerts + catalogue bus subscriptions (idempotent; this
        // runs on every paired launch and after a re-pair).
        UsageAlertsStore.shared.bind(eventStore: store)
        ChatModelPrefs.migrateIfNeeded()
    }

    private var currentBoxHost: String {
        // The same verification seam feeds a synthetic current host so the
        // Switch box sheet has a real value to compare even without credentials.
        if let h = ProcessInfo.processInfo.environment["MANTA_UI_PAIR_HOST"], !h.isEmpty {
            return h
        }
        return (try? KeychainCredentialStore.shared.load())?.serverUrl ?? ""
    }

    private func newBoxHost(for payload: MantaPairing.PairPayload) -> String {
        MantaPairing.claimBaseURL(payload)?.absoluteString ?? ""
    }

    /// Begin the re-pair: route the new payload through the EXISTING claim
    /// path by mounting the onboarding flow (which renders linking + the typed
    /// failure screens). `flow.isSwitching` makes a success reset local state.
    private func beginSwitch(_ payload: MantaPairing.PairPayload) {
        switchRequest = nil
        flow.isSwitching = true
        flow.receive(payload: payload)
        paired = false
    }
}
