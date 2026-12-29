import SwiftUI
import UIKit
import PhotosUI
import UniformTypeIdentifiers

// ===========================================================================
// S5 — the composer (BET-597).
//
// The app's primary control, attached to the bottom of the chat screen. Three
// extras land here, all ported — none reimplemented:
//
//   1. Attachments — native PhotosPicker + UIDocumentPicker, uploaded through
//      the UNCHANGED `POST /api/upload?session=<project>` endpoint (raw bytes
//      + `X-Filename`, exactly as the desktop's uploadBuffer does), then sent
//      as FilePart attachments on `opencode:prompt`.
//   2. Model picker — per-session override (UserDefaults) with the configured
//      default as fallback; box data from `opencode:models`/`default-model`.
//   3. Voice — hold to record + dictate (insert at caret); voice notes are a
//      dedicated companion surface. The mic button is
//      hidden when no Groq key is configured (same as desktop).
//
// The device does NOT transcribe or classify — Groq runs on the box (voice:*
// RPCs). Every colour/spacing/radius/size resolves through the tokens.
// ===========================================================================

// `ComposerAttachment` lives in ComposerModels.swift (Foundation-only).

/// What the text box of a side chat does differently: it says who it is to, keeps its own prompt history, and
/// uploads under the main conversation's workspace.
struct ComposerLine {
    var ask: String
    var to: String
    var placeholder: String
    var uploadFolder: @MainActor () async throws -> String
}

struct ComposerView: View {
    let sessionId: String
    /// The box says a handoff is writing (one-conversation spec §4): the text box is read-only and nothing is sent.
    var paused: Bool = false
    let projectName: String
    let api: MantaAPIClient
    @ObservedObject var store: ChatSessionStore
    @ObservedObject var modelStore: ChatModelStore
    /// The plan-usage snapshot set (BET-824). The composer's band-coloured dot
    /// reads the 5-hour session window from it; the ring is the dot's only
    /// content — no percentage, no label.
    @ObservedObject var usageStore: UsageStore
    /// Multi-account: THIS conversation's seat's 5h window, when the box has
    /// assigned the conversation a seat and has a reading for it. The dot shows
    /// it in preference to the provider-wide snapshot, so a conversation on a
    /// busy seat is not painted with another seat's headroom. nil → today's
    /// behaviour (the provider snapshot).
    var seatUsageWindow: UsageWindow? = nil
    /// Tapped → the parent presents the usage sheet. Presented from the parent
    /// (not here) because ComposerView already presents the model sheet, and
    /// SwiftUI honours only one presentation per view on some versions.
    var onShowUsage: (() -> Void)? = nil
    /// Whether the transcript is scrolled up far enough that the round
    /// "scroll to bottom" control — in the model-selection row — should show.
    var showScrollToBottom: Bool = false
    /// Tapped → scroll the transcript to the newest message.
    var onScrollToBottom: (() -> Void)? = nil
    /// The user sent something (typed, a command or a voice note).
    var onUserSend: () -> Void = {}
    /// Reports the height of the glass input box PLUS the composer's own
    /// bottom padding — i.e. the distance from the glass box's top edge to
    /// the bottom of this view. ChatScreen sizes the under-composer scrim
    /// from this, so the fade starts exactly at the glass box's top edge,
    /// not at the top of the whole bottom stack (chip / cards / anchors
    /// excluded).
    var onGlassBoxHeightChange: (CGFloat) -> Void = { _ in }
    /// The session's working directory, threaded from the chat screen so the
    /// `@`-file typeahead searches within the session (BET-749). `findFiles`
    /// takes it directly; nil when the session
    /// hasn't been resolved yet.
    var sessionDirectory: String? = nil
    /// Performs a `/clear` (BET-749 slash palette). Optional: the chat screen
    /// owns clearing + re-navigation; the composer just triggers it.
    var onSlashClear: (() -> Void)? = nil
    /// Performs a `/fork` (BET-749 slash palette). Optional: the chat screen
    /// owns forking + navigation; the composer just triggers it.
    var onSlashFork: (() -> Void)? = nil
    /// Performs `/handoff [goal]` (auto-handoff §10.6) with the goal typed after
    /// the command, if any. Optional: when nil the palette does not list
    /// `/handoff` and a typed `/handoff` is an ordinary message — a command that
    /// could not act is never offered.
    var onSlashHandoff: ((String?) -> Void)? = nil
    /// A message (typed, spoken or a command) was sent: a handoff suggestion or failure leaves with it.
    var onMessageSent: () -> Void = {}
    /// Prompt-history identity (BET-1305): the tmux session + window index the
    /// persisted history is keyed by (NOT the opencode sessionId — /clear
    /// swaps the sessionId while the window survives). Both may be nil until
    /// the session resolves; helpers treat that as "no history".
    var historyTmuxSession: String? = nil
    var historyWindowIndex: Int? = nil
    /// Set in a side chat.
    var line: ComposerLine? = nil
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.layoutDirection) private var layoutDirection
    /// Shared glass identity for the composer box ⇄ locked-bar morph. Both
    /// `inputBox` and the locked surface carry this SAME id inside the one
    /// `GlassEffectContainer`, so their glass shapes morph into each other on
    /// the held→locked transition instead of cutting or stacking (BET-1089).
    @Namespace private var composerGlass

    /// The composer draft (BET-1353). Promoted from `@State` to a `@Binding`
    /// so the quote actions — which live on the transcript, in ChatScreen —
    /// can PREPEND a blockquote to whatever is already here. Storage moved up
    /// to ChatScreen's `ComposerTextController`; every existing writer of `text`
    /// inside this view (keyboard `@`/`/`, voice, caret insert, history,
    /// submit, file select, slash) writes through the binding unchanged.
    @Binding var text: String
    /// The attachment chips, owned by ChatScreen like `text`: a handoff that
    /// replaces this chat moves the unsent text AND the uploaded attachments to
    /// the successor's composer (auto-handoff §8), which only works if the
    /// screen — not this view — holds them.
    @Binding var attachments: [ComposerAttachment]
    /// Which paused takes `text` already has; owned with it, so a rebuilt view doesn't add them again.
    @Binding var keptTakes: DraftTakes
    @State private var showPhotoPicker = false
    @State private var showDocPicker = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var micAvailable = false
    /// The live translation of the mic's ongoing drag, fed to the held surface
    /// overlay so the hint shift + lock-glyph brightening track the finger.
    @State private var micTranslation: CGSize = .zero
    @State private var hint: String?
    @State private var showHint = false
    /// The composer field's focus (BET-1353). Promoted from `@FocusState` to a
    /// `FocusState.Binding` owned by ChatScreen so the quote actions can focus
    /// the composer after prepending a blockquote; reading it here stays legal
    /// (a `FocusState.Binding.wrappedValue` is a live Bool).
    var inputFocused: FocusState<Bool>.Binding
    @StateObject private var recorder = VoiceRecorder()
    /// Voice messages not sent yet: one card each (words on their way, heard
    /// words, no words, waiting for the box).
    @ObservedObject private var voiceOutbox = VoiceOutbox.shared
    @ObservedObject private var voiceSender = VoiceSender.shared
    /// High-water flag for a press whose permission prompt is still resolving —
    /// lets the mic's press-start re-check after the await so a second change
    /// doesn't double-request permission.
    @State private var recordingStartInFlight = false
    /// Auto-dismiss task for the currently shown hint — tied to the hint's own
    /// identity so a new hint cancels and restarts the 4 s timer.
    @State private var hintDismissTask: Task<Void, Never>?
    @State private var showModelPicker = false
    /// Whether the text has grown beyond the expand overlay's threshold — only
    /// gates the full-screen edit affordance, since the composer is always two
    /// rows (see `updateLayout`).
    @State private var isTall = false
    /// The near-full-screen editing sheet, opened by the expand control.
    @State private var showExpanded = false
    /// The active `@` / `@@` token the cursor is inside (nil when no mention is
    /// being composed) — BET-749 gap #10.
    @State private var activeMention: ComposerTypeahead.MentionAnchor?
    /// The remote typeahead sources: opencode commands + skills for the `/`
    /// palette, and the debounced `@` file / reference search (WS03).
    @StateObject private var sources = ComposerTypeaheadSources()
    /// Agents chosen from the `@@` typeahead, pending on the draft. Resolved
    /// against the final text at send; files and references are plain text and
    /// record nothing.
    @State private var agentMentionNames: [String] = []
    /// A send/command is being prepared (the command list may still be loading):
    /// a second Send is ignored until it settles.
    @State private var submitInFlight = false
    /// The "Run in background" choice for a typed known `/command` (F3).
    @State private var runInBackground = false
    /// The prompt-history up/down navigator (BET-1305). Re-seeded from the
    /// merged persisted + transcript history on each recall.
    @State private var navigator = ComposerHistoryNavigator(entries: [])
    /// True between "recalled prompt written into the editor" and the next
    /// `onChange(of: text)` pass — suppresses typeahead/slash detection so a
    /// recalled prompt containing @ or / never pops a palette.
    @State private var recallingHistory = false
    /// Drives the destructive confirm dialog before the existing `/clear` flow.
    @State private var showClearConfirm = false
    /// The draft as it was before the edit a paused composer is about to undo.
    @State private var heldDraft: String?
    private var tokens: Tokens { Tokens.scheme(colorScheme) }
    /// Whether the layout direction is right-to-left — mirrored for the
    /// slide-to-cancel gesture (the machine + progress helpers mirror dx).
    private var isRTL: Bool { layoutDirection == .rightToLeft }

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            // The pickers hang off a neutral, zero-size anchor. They cannot go
            // on the composer root (the model sheet is there) nor on the attach
            // button (a Menu is itself a presentation) — in both cases SwiftUI
            // runs one presentation and silently drops the others, which is
            // exactly how attaching a file came to do nothing at all.
            pickerAnchor
            expandAnchor
            // The `@`-file typeahead and the `/` slash palette float just above
            // the box (BET-749). At most one is active: `@` and `/` are disjoint
            // triggers, and each is nil unless its token is genuinely being
            // composed.
            if let palette = slashPalette {
                slashPaletteView(palette)
                    .transition(.opacity)
            }
            if let rows = mentionPopupRows {
                mentionTypeahead(rows)
                    .transition(.opacity)
            }
            // The jump-to-bottom control sits right above the composer,
            // centered — not in the control row. Shown only while scrolled up.
            if showScrollToBottom {
                HStack {
                    Spacer(minLength: 0)
                    scrollToBottomChip
                    Spacer(minLength: 0)
                }
            }
            // Failure/notice hints surface ABOVE the input row as a capsule.
            // Show/hide is driven by `showHint` through the composer's existing
            // `withAnimation` default, so no custom animation is needed.
            if showHint, let hint {
                hintCapsule(text: hint)
            }
            // Two-row composer (BET: model inside the composer): the text input
            // sits at the top and the control row — model selector + attach on
            // the LEFT, mic + send on the RIGHT — is pinned to the box's last
            // line, INSIDE the same glass as the input. Hence the composer is
            // two rows by default — type up top, act below — rather than a
            // one-row capsule with inline controls.
            //
            // While a voice take is active the input box is REPLACED in place
            // by the recording surface (BET-1028, decision #1) — same position,
            // same outer padding, so nothing in the layout jumps. The surface
            // renders the machine's `VoicePhase`; it owns no transition logic.
            // A completed take is transcribed, shows its words for a moment and
            // is sent as a message (the clip is not sent to the model). It stays
            // on the phone until the box has the message.
            ForEach(voiceOutbox.waiting(sessionId: sessionId)) { recording in
                voiceCard(recording)
                    .transition(.opacity)
            }
            keyboardBarRow
            backgroundToggleRow
            // ONE glass box, always. The composer stays MOUNTED while the take is
            // HELD (BET-1051) because the mic button owns the in-flight touch — but
            // that mounting lives INSIDE `inputBox`, whose contents swap for the
            // held surface. The hands-free phase is structurally different: it is
            // only ever entered after the finger is up (the mic's own `onEnded`),
            // so the composer and the locked bar must never coexist. BET-1082 tried
            // to crossfade them by stacking both in a ZStack with `inputBox` faded
            // to `.opacity(0)` — but a glass shape's fill is composited by the
            // shared `GlassEffectContainer`, so the faded box still contributed its
            // shape and the two fused into one compound blob. Fix (BET-1089): swap
            // structurally to exactly ONE BoxChrome shape and key the change on
            // `.glassEffectID` (the same id + namespace on both) so the glass
            // morphs instead of stacking or cutting.
            Group {
                if recorder.isHandsFree {
                    VoiceRecordingLockedView(
                        recorder: recorder,
                        tokens: tokens,
                        glassID: ("composer-box", composerGlass),
                        onTake: { take in sendTake(take.id) },
                        onDiscarded: {
                            UIAccessibility.post(notification: .announcement, argument: "Recording discarded")
                        }
                    )
                } else {
                    inputBox
                }
            }
            // Report the height of WHICHEVER glass box is currently mounted. Any
            // onGeometryChange owned by `inputBox` alone would silently freeze when
            // it unmounts for a locked take — the differently-sized locked bar
            // would be on screen while the transcript's under-box scrim kept the
            // composer's last height (BET-1089, scrim/inset).
            .onGeometryChange(for: CGFloat.self) { proxy in
                proxy.size.height
            } action: { height in
                onGlassBoxHeightChange(height + Metrics.spacing.sp2)
            }
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
        // The recording VoiceOver announcements + haptics, applied ONCE to this
        // persistent container so `lastAnnounced` survives the held-overlay ⇄
        // locked-bar swap without resetting (BET-1051).
        .modifier(VoiceFeedback(recorder: recorder))
        .modifier(ComposerPause(paused: paused, takes: draftTakes, emptied: text.isEmpty,
                                onPaused: closeForPause, onTakes: moveTakesToDraft, onEmptied: releaseTakes))
        .animation(.smooth(duration: 0.22), value: recorder.phase)
        .modifier(VoiceKeeping(recorder: recorder, outbox: voiceOutbox, sessionId: sessionId,
                               onCapped: sendTake, onError: hintState))
        // While this chat is on screen, heard words wait a moment before going.
        .task(id: sessionId) {
            let chat = sessionId
            voiceSender.watch(chat)
            defer { voiceSender.unwatch(chat) }
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 3_600_000_000_000) } catch { return }
            }
        }
        .onChange(of: voiceSender.sentCount) { _, _ in
            Task { await store.refreshVoiceNotes() }
        }
        // ONE presentation per view. The model sheet, the photo picker and the
        // file importer were all attached HERE, and SwiftUI honours only one of
        // them — which is why attaching a file silently did nothing. The two
        // pickers now hang off the attach button instead (see attachButton).
        .sheet(isPresented: $showModelPicker) {
            ModelPickerSheet(modelStore: modelStore)
        }
        // Attachment chips live inside the box, so adding/removing one moves
        // the box (and the control row beneath it) on the same curve as the
        // text growing — no snapping when a chip appears or is dismissed.
        .animation(.smooth(duration: 0.22), value: attachments.count)
        // Plan mode toggling inserts/removes the label row above the text area.
        // The box (and, in the locked path, whatever is pinned inside it)
        // resizes on the same curve — an attachment glides and a plan toggle no
        // longer snaps (BET-1210).
        .animation(.smooth(duration: 0.22), value: modelStore.planOn)
        .onChange(of: photoItems) { _ in
            Task { await processPhotos() }
        }
        .onChange(of: text) { _, newValue in
            // A recalled prompt (↑/↓) must never auto-open the @ or / palette.
            // The flag is consumed here so the NEXT normal keystroke restores
            // detection (BET-1305).
            if recallingHistory || paused {
                recallingHistory = false
            } else {
                // The user edited by typing (not ↑/↓ recall): exit history
                // cycling so the next ↑ treats the edited text as a fresh
                // draft instead of resuming the abandoned walk (BET-1305).
                navigator.reset()
                handleTextChange(newValue)
            }
            // The toggle's box resets when the first token stops being a known
            // command.
            if runInBackground, backgroundToggle == nil { runInBackground = false }
        }
        // The command list is per working directory: a directory that becomes
        // known (or changes) after the draft already starts with "/" reloads it.
        .onChange(of: sessionDirectory) { _, _ in
            if text.hasPrefix("/") {
                sources.ensureCommands(api: api, directory: sessionDirectory)
            }
        }
        .animation(.smooth(duration: 0.18), value: typeaheadOpen)
        // `initial: true`: a hint set while this view was unmounted (the loading
        // skeleton replaces the composer on open) must still surface on mount.
        .onChange(of: store.actionHint, initial: true) { _, hint in
            guard let hint else { return }
            surfaceHint(hint)
            store.actionHint = nil
        }
        .onAppear {
            modelStore.load()
            checkMicAvailability()
            // Deliberately NOT focusing the input here: raising the keyboard on
            // entry hides most of the transcript you opened the session to
            // read. Tapping the input is the way in, as in Messages.
        }
        .confirmationDialog("Clear this session?", isPresented: $showClearConfirm,
                            titleVisibility: .visible) {
            // One dialog for every entry point (keyboard bar, palette, typed
            // `/clear`). A successful clear rebuilds the screen with an empty
            // composer; a failed one leaves the draft (including a typed
            // `/clear`) in place next to the failure hint. Cancel changes nothing.
            Button("Clear", role: .destructive) {
                // M-03-9: the ownership check can resolve to a read-only job while
                // the dialog is open — re-evaluate before clearing.
                guard !paused, mutationGateAllows() else { return }
                onSlashClear?()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Starts a fresh session in this window.")
        }
    }

    // The composer's top hairline — and the ambient `RefetchSweep` that ran
    // along it during a background refetch (BET-630 D1) — are both gone with
    // the full-bleed bar: the floating box has no divider to sweep. The refetch
    // signal moved onto the box's border (see `boxChrome`), so the state is
    // still shown and still never shares an indicator with the running row.

    // MARK: - Input box + control row (two-row composer)

    /// One visual line of the input's font — the unit the layout switch is
    /// measured in. Taken from the font itself rather than guessed, so it
    /// tracks a type-scale change.
    private var lineHeight: CGFloat {
        MantaDynamicType.scaled(UIFont.systemFont(ofSize: Metrics.type.body).lineHeight)
    }

    /// The editor's measured height for a given number of text lines.
    ///
    /// The `+ sp2` is the editor's own internal padding and is the whole reason
    /// this helper exists — the previous mode-switch thresholds were bare
    /// multiples of `lineHeight` and ignored it, so every comparison was off by
    /// most of a line. Expressing the thresholds in LINES and converting here
    /// keeps them honest.
    private func editorHeight(forLines lines: CGFloat) -> CGFloat {
        lineHeight * lines + Metrics.spacing.sp2
    }

    /// Re-evaluate the layout from a fresh text height. `isTall` now only gates
    /// the expand overlay (the composer is always two rows), so a plain
    /// "more than two lines" threshold suffices — the hysteresis that used to
    /// guard a mode switch is gone because there is no mode switch to oscillate.
    private func updateLayout(for height: CGFloat) {
        let next = height > editorHeight(forLines: 2)
        guard next != isTall else { return }
        withAnimation(.smooth(duration: 0.22)) { isTall = next }
    }

    /// Corner radius: slightly MORE rounded on a single line (the resting
    /// state), easing back to the box's standard radius once the input grows
    /// past the `isTall` threshold. The radius animates with `isTall` (which
    /// flips under `withAnimation`), so the box breathes rather than snapping.
    private var cornerRadius: CGFloat {
        isTall ? Metrics.radius.lg : Metrics.radius.xl
    }

    /// The input box — the whole composer. The message (and attachment chips
    /// above it) sits at the top; the control row is pinned to the LAST LINE of
    /// the box, inside the same glass, so model + attach / mic + send read as
    /// the box's own footer rather than loose chrome below it.
    private var inputBox: some View {
        ZStack(alignment: .leading) {
            VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
                // Chips rail — ONLY when something is actually attached. When the
                // box is merely tall there is no rail; the expand control is an
                // overlay (below) and so needs no row of its own.
                if !attachments.isEmpty {
                    chipsRow
                        .frame(maxWidth: .infinity, alignment: .leading)
                        // Stop short of the expand control so a long chip list
                        // scrolls under its own clip instead of running into it.
                        .padding(.trailing, isTall ? Metrics.spacing.sp6 : 0)
                        .clipped()
                }

                // Plan mode label — one line above the text area so the mode stays
                // visible where you type (BET-952). Phones lose ambient state
                // fastest, so plan mode must be readable at a glance. The label
                // draws NO glyph — it shares the chip's slot above it, so a second
                // compass here would read as a duplicate control (BET-1210).
                if modelStore.planOn {
                    Text("Plan mode · edits blocked")
                        .font(.manta(size: Metrics.type.twoXS, weight: mantaFontWeight(Metrics.type.medium)))
                        .foregroundColor(tokens.accentTx)
                        .padding(.bottom, Metrics.spacing.spPx)
                        // Slide up into place + fade rather than popping, so the
                        // mode label reads as an introduction, not a cut (BET-1210).
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }

                // The message line.
                textArea
            }
            // Hidden, never unmounted: `controlRow` holds the mic button, and the
            // touch that started this take is still being delivered to it.
            .opacity(recorder.isHeld ? 0 : 1)

            if recorder.isHeld {
                VoiceRecordingHeldView(
                    recorder: recorder,
                    translation: micTranslation,
                    isRTL: isRTL,
                    tokens: tokens
                )
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        // The control row is pinned to the box's bottom edge with safeAreaInset
        // instead of living inside the growing VStack above. Its vertical
        // position therefore no longer depends on what appears above it — the
        // plan-mode label or an attachment chip — so toggling plan mode (or
        // adding a chip) grows/shrinks the box ABOVE the row and the plan chip
        // no longer jumps (BET-1210). BoxChrome below wraps this whole composite
        // (growing content + pinned row), so the row stays visually inside the
        // glass.
        .safeAreaInset(edge: .bottom, spacing: Metrics.spacing.sp2) {
            // Paused: the row keeps its place (the box keeps its size) and says why instead. A take already under
            // way keeps its mic: the finger is still on it.
            controlRow
                .opacity(recorder.isHeld || controlsLocked ? 0 : 1)
                .allowsHitTesting(!controlsLocked)
                .accessibilityHidden(controlsLocked)
                .overlay(alignment: .leading) {
                    if controlsLocked && !recorder.isHeld { pausedWhy }
                }
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
        .modifier(BoxChrome(cornerRadius: cornerRadius, stroke: paused ? tokens.borderSubtle : borderColor,
                            tint: paused ? tokens.fill : tokens.panel.opacity(0.35), glassID: ("composer-box", composerGlass)))
        // The expand control is an OVERLAY, not a row: it must sit in the top
        // right corner whether or not there are chips to share a line with, and
        // as an overlay it costs no vertical space when there are none.
        .overlay(alignment: .topTrailing) {
            if isTall && !recorder.isHeld {
                expandButton
                    .padding(.top, Metrics.spacing.sp2)
                    .padding(.trailing, Metrics.spacing.sp3)
            }
        }
    }

    /// The control row — model selector and attach grouped on the LEFT, mic +
    /// send on the RIGHT. Rendered inside `inputBox`, pinned to its last line,
    /// so it reads as the composer's footer: type in the box, act on its bottom
    /// line. The jump-to-bottom control lives above the composer, not here.
    private var controlRow: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            // Model + dot + attach sit close together; the dot hugs the model
            // label. Final order `[modelPill] [dot] [plan] [attach]` — the dot is
            // always present (textless), between the label and the paperclip.
            // The plan chip sits immediately after the model pill (BET-952).
            HStack(spacing: 0) {
                modelPill
                usageDot
            }
            planToggleChip
            attachButton
            Spacer(minLength: 0)
            if micAvailable {
                micButton
            }
            sendButton
        }
    }

    // MARK: - Keyboard bar (BET-1305, relocated)

    /// The composer's key row — prompt-history recall, the interrupt, the two
    /// palette triggers, and Clear. It used to be a
    /// `ToolbarItemGroup(placement: .keyboard)`, which handed the row to the
    /// SYSTEM keyboard bar: system tint, system metrics, none of our tokens.
    /// It is an ordinary row in the composer stack now, so it is ours to style.
    ///
    /// Gated on `inputFocused` alone, which reproduces the old visibility
    /// exactly: the keyboard placement existed only while the field had focus.
    /// Do not add further conditions — a second gate is a second thing that can
    /// disagree with the keyboard.
    @ViewBuilder
    private var keyboardBarRow: some View {
        if inputFocused.wrappedValue {
            HStack(spacing: Metrics.spacing.sp2) {
                keyboardBarKey("↑", identifier: "kb-up", enabled: !paused) { historyUp() }
                keyboardBarKey("↓", identifier: "kb-down", enabled: !paused) { historyDown() }
                keyboardBarButton("esc",
                                  identifier: "kb-esc",
                                  tint: store.running ? tokens.danger : tokens.tx3,
                                  enabled: store.running) { store.abort() }
                keyboardBarKey("@", identifier: "kb-at", enabled: !paused) { text += "@" }
                keyboardBarKey("/", identifier: "kb-slash", enabled: !paused) { text += "/" }
                Spacer(minLength: 0)
                if onSlashClear != nil {
                    keyboardBarButton("Clear",
                                      identifier: "kb-clear",
                                      tint: paused ? tokens.tx4 : tokens.danger,
                                      enabled: !paused) { showClearConfirm = true }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            // BET-1316: an opaque background band so the keys read as solid
            // instead of transparent over the transcript scrim. The composer's
            // outer VStack pads by sp3 horizontally, so bleed past it (and the
            // matching vertical margin) to make the band reach the composer's
            // edges rather than float as an inset chip. Mirrors the session
            // header's `.background(tokens.canvas)` + bottom hairline recipe.
            .padding(.horizontal, -Metrics.spacing.sp3)
            .padding(.vertical, -Metrics.spacing.sp2)
            .background(tokens.canvas)
            .overlay(alignment: .bottom) {
                Rectangle().fill(tokens.borderSubtle).frame(height: 1)
            }
        }
    }

    /// A filled key: one character the row types or steps with. Square, sized to
    /// `chatHeaderBtn` like every other button in this composer.
    private func keyboardBarKey(_ label: String,
                                identifier: String,
                                enabled: Bool,
                                action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.manta(size: Metrics.type.body,
                             weight: mantaFontWeight(Metrics.type.medium)))
                .foregroundColor(enabled ? tokens.tx2 : tokens.tx4)
                .frame(width: Metrics.type.chatHeaderBtn,
                       height: Metrics.type.chatHeaderBtn)
                .background(tokens.fill,
                            in: RoundedRectangle(cornerRadius: Metrics.radius.md,
                                                 style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityIdentifier(identifier)
    }

    /// A plain word button: no fill, so a word never reads as a key you type.
    /// `enabled` drives `.disabled`, which is the ONLY gate — the action body
    /// must not re-check the same condition.
    private func keyboardBarButton(_ label: String,
                                   identifier: String,
                                   tint: Color,
                                   enabled: Bool,
                                   action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.manta(size: Metrics.type.body,
                             weight: mantaFontWeight(Metrics.type.medium)))
                .foregroundColor(tint)
                .padding(.horizontal, Metrics.spacing.sp2)
                .frame(minWidth: Metrics.type.chatHeaderBtn,
                       minHeight: Metrics.type.chatHeaderBtn)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Plan-usage dot (BET-824)

    /// The band-coloured ring beside the model name, filled clockwise from
    /// 12 o'clock to the session window's percentage (a solid disc at/over
    /// 100). Colour + fraction only — no number, no label, ever. It tracks
    /// the 5-hour `session` window, always (a dot that silently switched
    /// windows would force a tap to know what the colour meant). Hidden when
    /// there is no session window.
    @ViewBuilder
    private var usageDot: some View {
        if let window = seatUsageWindow ?? UsageMeters.sessionWindow(usageStore.snapshots) {
            Button { onShowUsage?() } label: {
                MeterRing(pct: window.pct,
                          color: UsageMeters.band(window).map { MeterRing.tint($0, tokens) } ?? tokens.tx4,
                          diameter: 13,
                          lineWidth: 2.5,
                          track: tokens.borderSubtle)
            }
            .buttonStyle(.plain)
            // 44pt tap target around the 13pt ring — colour+fill costs no
            // width and survives accessibility type sizes.
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
            .accessibilityLabel("Plan usage")
            .accessibilityIdentifier("usage-dot")
        }
    }

    /// Accent while a background refetch is in flight, and never while a turn
    /// runs — the two states must not share an indicator (BET-630 D1).
    private var borderColor: Color {
        // Plan mode tints the whole glass box with the accent tone so the mode
        // is visible where you type (BET-952). Same tone as the "on" state.
        if modelStore.planOn { return tokens.accent }
        return store.refreshing && !store.running ? tokens.accent : tokens.borderSubtle
    }

    /// The plan-mode capsule in the control row, immediately after the model
    /// pill (BET-952). Deliberately a per-turn, consequential control, so it
    /// lives in the composer row — NOT the model sheet. Hidden entirely when
    /// unavailable-and-off (the iOS convention used for fast on a narrow
    /// screen), so a box with no plan agent shows no greyed chip.
    @ViewBuilder
    private var planToggleChip: some View {
        let plan = modelStore.planToggle
        if !plan.available && !plan.on {
            EmptyView()
        } else {
            Button {
                modelStore.setPlan(!plan.on)
            } label: {
                // Same shape as attach and mic: a bare glyph on a fixed
                // `chatHeaderBtn` square, with a fill ONLY when it is on. A
                // resting fill made this the one control in the row that read as
                // a button rather than an affordance, and the label made it the
                // one control whose width changed when its state did — which is
                // the whole "animation" on toggle. Fixed frame, no text: the only
                // thing that changes is the background.
                Image(systemName: planIcon)
                    .font(.system(size: Metrics.type.body, weight: .medium))
                    .foregroundColor(plan.on ? tokens.accentTx : tokens.tx2)
                    .frame(width: Metrics.type.chatHeaderBtn, height: Metrics.type.chatHeaderBtn)
                    .background(plan.on ? tokens.accentSoft : Color.clear, in: Circle())
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // A lit-but-unavailable chip is honest, not toggleable: the plan
            // agent vanished mid-toggle, so it must not be clickable to "off".
            .disabled(!plan.available)
            .accessibilityLabel("Plan mode")
            .accessibilityHint(plan.title)
            .accessibilityIdentifier("plan-mode-toggle")
        }
    }

    /// The plan chip glyph — `compass.drawing` (the SF counterpart of the
    /// desktop `DraftingCompass`), falling back to `pencil.and.ruler` when the
    /// symbol is unavailable on the deployment target.
    private var planIcon: String {
        UIImage(systemName: "compass.drawing") != nil ? "compass.drawing" : "pencil.and.ruler"
    }

    /// The message field at the top of the box. It reports its own height so
    /// `isTall` can gate the expand overlay once the text wraps past two lines.
    private var textArea: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let line {
                Text("To: \(line.to)")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
                    .padding(.leading, 5)
            }
            editorField
        }
    }

    private var editorField: some View {
        ZStack(alignment: .topLeading) {
            if text.isEmpty {
                Text(line?.placeholder ?? "Message…")
                    .font(.manta(size: Metrics.type.body))
                    .foregroundColor(tokens.tx4)
                    .padding(.top, 8)
                    .padding(.leading, 5)
                    .allowsHitTesting(false)
            }
            TextEditor(text: editorText)
                .font(.manta(size: Metrics.type.body))
                .foregroundColor(tokens.tx1)
                .scrollContentBackground(.hidden)
                .frame(minHeight: lineHeight + Metrics.spacing.sp2,
                       maxHeight: lineHeight * 6)
                .fixedSize(horizontal: false, vertical: true)
                .focused(inputFocused)
                .accessibilityIdentifier("composer-input")
                // `onGeometryChange` rather than a PreferenceKey +
                // `onPreferenceChange`: under Swift 6 that pair reports the
                // height through a @Sendable closure, which cannot write to
                // this view's @State without hopping actors. This modifier is
                // the iOS 18 replacement built for exactly this and runs on the
                // main actor already.
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.size.height
                } action: { height in
                    updateLayout(for: height)
                }
        }
    }

    /// Opens the near-full-screen editing sheet. Only shown once the message is
    /// long enough (past the `isTall` threshold) for the small box to be the
    /// constraint.
    private var expandButton: some View {
        Button {
            showExpanded = true
        } label: {
            Image(systemName: "arrow.up.left.and.arrow.down.right")
                .font(.system(size: Metrics.type.small, weight: .semibold))
                .foregroundColor(tokens.tx3)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Expand composer")
        .accessibilityIdentifier("composer-expand")
    }

    /// The expanded sheet hangs off its OWN zero-size anchor. It cannot go on
    /// the composer root, which already carries the model-picker sheet — when
    /// two sheet-family presentations sit on one view SwiftUI honours only one
    /// of them, which is the bug that once made attaching a file do nothing.
    private var expandAnchor: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .sheet(isPresented: $showExpanded) { expandedComposer }
    }

    /// Near-full-screen editing surface: the text fills the sheet, a collapse
    /// control sits top-right and send sits bottom-right. Sending closes the
    /// sheet, because the message it was opened to write is gone.
    private var expandedComposer: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp3) {
            HStack {
                Spacer(minLength: 0)
                Button {
                    showExpanded = false
                } label: {
                    Image(systemName: "arrow.down.right.and.arrow.up.left")
                        .font(.system(size: Metrics.type.body, weight: .semibold))
                        .foregroundColor(tokens.tx2)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Collapse composer")
            }
            if !attachments.isEmpty { chipsRow }
            TextEditor(text: editorText)
                .font(.manta(size: Metrics.type.body))
                .foregroundColor(tokens.tx1)
                .scrollContentBackground(.hidden)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityIdentifier("composer-input-expanded")
            HStack(spacing: Metrics.spacing.sp2) {
                attachButton
                Spacer(minLength: 0)
                if micAvailable { micButton }
                expandedSendButton
            }
            .opacity(controlsLocked ? 0 : 1)
            .allowsHitTesting(!controlsLocked)
            .accessibilityHidden(controlsLocked)
            .overlay(alignment: .leading) {
                if controlsLocked { pausedWhy }
            }
        }
        .padding(Metrics.spacing.sp4)
        .background(tokens.panel.ignoresSafeArea())
        .presentationDetents([.large])
    }

    /// The expanded editor's send. Idle: Send. While a turn runs the same two
    /// ways out as the compact composer: tap = Send now, long-press = Send after
    /// this turn.
    @ViewBuilder
    private var expandedSendButton: some View {
        if store.running && !isBackgroundRun {
            Menu {
                Button {
                    submit(delivery: .queue)
                    showExpanded = false
                } label: {
                    Label("Send after this turn", systemImage: "text.append")
                }
            } label: {
                sendGlyph(filled: canSend, systemName: "arrow.up")
            } primaryAction: {
                submit(delivery: .steer)
                showExpanded = false
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel("Send now")
            .accessibilityHint("Long press for Send after this turn")
        } else {
            Button {
                submit()
                showExpanded = false
            } label: {
                sendGlyph(filled: canSend, systemName: "arrow.up")
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel(isBackgroundRun ? "Run in background" : "Send")
        }
    }

    // MARK: - Model pill → cockpit sheet (BET-894)

    /// The composer chip: a plain button anchored on a filled capsule. The
    /// capsule is ONE token — "✦ Opus 4.7 · High" plus a bolt when fast — with
    /// a fill, so the resolved (model · effort · fast) triple reads at a glance
    /// and the model name can never wrap. Tapping opens the model sheet, whose
    /// cockpit hosts the effort/fast controls + recents that a SwiftUI `Menu`
    /// (a UIKit menu) cannot lay out — see `ModelPickerSheet`'s header comment.
    private var modelPill: some View {
        Button { showModelPicker = true } label: {
            chipLabel
        }
        .accessibilityLabel("Model")
        .accessibilityIdentifier("model-picker")
    }

    /// The chip's single-line label: "✦ Opus 4.7 · High" + bolt when fast.
    /// `.lineLimit(1)` is load-bearing — the model name must never wrap at any
    /// Dynamic Type size. It must NOT be paired with `.fixedSize(horizontal:)`:
    /// that pins the text to its natural width, so a long name pushes the control
    /// row past the composer box and off the screen edge instead of truncating.
    private var chipLabel: some View {
        HStack(spacing: Metrics.spacing.sp1) {
            if modelStore.loaded {
                Image(systemName: "sparkles")
                    .font(.system(size: Metrics.type.xs, weight: .medium))
                Text(resolvedChipText)
                    .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.medium)))
                    .lineLimit(1)
                    .truncationMode(.tail)
                if isFastActive {
                    Image(systemName: "bolt.fill")
                        .font(.system(size: Metrics.type.xs, weight: .semibold))
                }
            } else {
                // Box-wide model list still arriving — show an explicit
                // loading state rather than a misleading "Default".
                ProgressView()
                    .controlSize(.mini)
                    .accessibilityLabel("Loading models")
            }
        }
        .foregroundColor(tokens.accentTx)
        .padding(.vertical, Metrics.spacing.sp1)
        .padding(.horizontal, Metrics.spacing.sp2)
        .background(tokens.accentSoft, in: Capsule())
    }

    private var activeModel: OpencodeModel? {
        ChatModel.activeModel(modelStore.models, override: modelStore.override, configuration: modelStore.configDefault, provider: modelStore.defaultModel)
    }

    private var isFastActive: Bool {
        guard let active = activeModel else { return false }
        return ChatModel.isFastModelID(active.id)
    }

    /// The chip's resolved triple as a single run: "Opus 4.7 · High" (the ⚡
    /// is a separate bolt glyph). One run, never two — three axes with only
    /// one visible is how a quota gets burned on max effort unnoticed.
    private var resolvedChipText: String {
        guard let model = activeModel else { return "Default" }
        var parts = [ChatModel.shortName(model.name)]
        if let variant = modelStore.variant, !variant.isEmpty {
            parts.append(ChatModel.effortLabel(variant))
        }
        return parts.joined(separator: " · ")
    }

    // MARK: - Scroll to bottom

    /// The round glass "jump to bottom" control — floats centered just above
    /// the composer (not in the control row). Round and small (sized to the
    /// model chip's height) so it stays a secondary affordance that does not
    /// compete with the composer controls.
    private var scrollToBottomChip: some View {
        Button {
            onScrollToBottom?()
        } label: {
            Image(systemName: "arrow.down")
                .font(.system(size: Metrics.type.xs, weight: .semibold))
                .foregroundColor(tokens.tx1)
                .frame(width: Self.scrollChipDiameter, height: Self.scrollChipDiameter)
        }
        .buttonStyle(.glass)
        .clipShape(.circle)
        .accessibilityLabel("Scroll to bottom")
    }

    /// Diameter of the round scroll control — the model chip's height (one
    /// line of its small text plus its vertical padding), so chip and control
    /// read as one aligned row.
    private static let scrollChipDiameter: CGFloat =
        UIFont.systemFont(ofSize: Metrics.type.small).lineHeight + Metrics.spacing.sp1 * 2

    // MARK: - Attach

    private var attachButton: some View {
        Menu {
            Button {
                showPhotoPicker = true
            } label: {
                Label("Photo", systemImage: "photo")
            }
            Button {
                showDocPicker = true
            } label: {
                Label("File", systemImage: "doc")
            }
        } label: {
            // No filled circle behind the glyph: inside the composer box these
            // are secondary controls, and a dark disc on a glass surface read
            // as a hole punched in it. Send keeps its fill — it is the one
            // primary action here. Tint still carries the attached state.
            Image(systemName: "paperclip")
                .font(.system(size: Metrics.type.body, weight: .medium))
                .foregroundColor(attachments.isEmpty ? tokens.tx2 : tokens.accentTx)
                .frame(width: Metrics.type.chatHeaderBtn, height: Metrics.type.chatHeaderBtn)
                .contentShape(Rectangle())
                .accessibilityLabel("Attach")
        }
        .accessibilityIdentifier("attach-button")
    }

    /// A picked file shows a placeholder chip immediately, then resolves it via
    /// a background read + upload. Before, the file was read and uploaded
    /// before anything appeared, so a large file read looked like nothing
    /// happened.
    private func handleDocument(_ result: Result<URL, Error>) {
        guard case .success(let url) = result else { return }
        if paused { return surfaceHint(HandoffWords.blocked) }
        let accessed = url.startAccessingSecurityScopedResource()
        let filename = url.lastPathComponent
        let mime = ChatVoice.mime(forFilename: filename)
        let placeholder = ComposerAttachment(
            filename: filename, mime: mime, remotePath: nil,
            isImage: mime.hasPrefix("image/"))
        attachments.append(placeholder)
        let id = placeholder.id
        Task {
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            do {
                let folder = try await uploadFolder()
                let remote = try await api.upload(project: folder, filename: filename, fileURL: url)
                await MainActor.run { completeAttachment(id: id, remote: remote, mime: nil) }
            } catch {
                await MainActor.run { failAttachment(id: id, hint: Self.uploadFailureHint(error, else: "Upload failed")) }
            }
        }
    }

    private func uploadFolder() async throws -> String {
        guard let line else { return projectName }
        return try await line.uploadFolder()
    }

    /// Phase-then-load for the PhotosPicker: placeholder chips for EVERY
    /// selected photo appear on the same tick the picker dismisses, then each
    /// is read + uploaded and resolved in place. Previously each photo was
    /// loaded and uploaded before its chip appeared, so the first (and slowest
    /// — `loadTransferable(type: Data.self)` pulls the full-resolution image)
    /// stage read as a dead tap.
    ///
    /// `@MainActor`: the awaited read/upload suspend but this keeps every
    /// `@State` mutation on the main actor without `MainActor.run` hops.
    @MainActor
    private func processPhotos() async {
        struct Pending {
            let item: PhotosPickerItem
            let id: UUID
            let filename: String
        }

        let picked = photoItems
        photoItems = []
        // Picked as the pause began.
        if paused, !picked.isEmpty { return surfaceHint(HandoffWords.blocked) }

        // Phase 1 — one placeholder per photo, synchronously, so there is
        // never a gap with nothing on screen.
        var pending: [Pending] = []
        for (index, item) in picked.enumerated() {
            let filename = "photo-\(Int(Date().timeIntervalSince1970 * 1000))-\(index).jpg"
            let placeholder = ComposerAttachment(
                filename: filename, mime: "image/jpeg", remotePath: nil, isImage: true)
            attachments.append(placeholder)
            pending.append(Pending(item: item, id: placeholder.id, filename: filename))
        }

        // Phase 2 — read + upload each, resolving its chip in place.
        for entry in pending {
            guard let data = try? await entry.item.loadTransferable(type: Data.self) else {
                failAttachment(id: entry.id, hint: "Couldn't load photo")
                continue
            }
            let mime = ChatVoice.mime(forImageData: data)
            do {
                let folder = try await uploadFolder()
                let remote = try await api.upload(project: folder, filename: entry.filename, data: data)
                completeAttachment(id: entry.id, remote: remote, mime: mime)
            } catch {
                failAttachment(id: entry.id, hint: Self.uploadFailureHint(error, else: "Photo upload failed"))
            }
        }
    }

    /// Move a placeholder chip to its ready state once the remote path is
    /// known. No-op if the user removed the chip meanwhile (a removed upload
    /// never resurfaces).
    @MainActor
    private func completeAttachment(id: UUID, remote: String, mime: String?) {
        guard let index = attachments.firstIndex(where: { $0.id == id }) else { return }
        attachments[index].remotePath = remote
        if let mime { attachments[index].mime = mime }
    }

    /// Drop a failed placeholder (the chip never shows a dead state) and
    /// surface the reason.
    @MainActor
    private func failAttachment(id: UUID, hint: String) {
        guard attachments.contains(where: { $0.id == id }) else { return }
        attachments.removeAll { $0.id == id }
        surfaceHint(hint)
    }

    /// The server's own sentence when it gave one (a full disk, say), else `fallback`.
    private static func uploadFailureHint(_ error: Error, else fallback: String) -> String {
        if case MantaError.server(let sentence) = error { return sentence }
        return fallback
    }

    /// Zero-size host for the photo/file pickers. See the call site.
    private var pickerAnchor: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .photosPicker(isPresented: $showPhotoPicker, selection: $photoItems, maxSelectionCount: 5, matching: .images)
            .fileImporter(isPresented: $showDocPicker, allowedContentTypes: [.item]) { result in
                handleDocument(result)
            }
    }

    private var chipsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Metrics.spacing.sp1) {
                ForEach(attachments) { attachment in
                    HStack(spacing: Metrics.spacing.sp1) {
                        // A placeholder chip (upload in flight) swaps the icon
                        // for a spinner so the "something is happening" is
                        // explicit instead of a static photo glyph.
                        if attachment.isUploading {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(tokens.accentTx)
                        } else {
                            Image(systemName: attachment.isImage ? "photo" : "doc")
                                .font(.system(size: Metrics.type.twoXS))
                                .foregroundColor(tokens.accentTx)
                        }
                        Text(ChatVoice.chipLabel(forFilename: attachment.filename))
                            .font(.manta(size: Metrics.type.twoXS))
                            .foregroundColor(tokens.accentTx)
                        Button {
                            attachments.removeAll { $0.id == attachment.id }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: Metrics.type.twoXS))
                                .foregroundColor(tokens.accentTx)
                        }
                        .buttonStyle(.plain)
                        .disabled(paused)
                    }
                    .padding(.horizontal, Metrics.spacing.sp2)
                    .padding(.vertical, Metrics.spacing.sp1)
                    .background(tokens.accentSoft, in: Capsule())
                }
            }
        }
        .accessibilityIdentifier("attachment-chips")
    }

    // MARK: - Voice

    private var micButton: some View {
        VoiceMicButton(recorder: recorder, available: micAvailable, translation: $micTranslation, tokens: tokens,
                       onStart: startRecordingIfPermitted, onHandsFree: startHandsFreeRecording, onTake: sendTake)
    }

    private func startRecordingIfPermitted() {
        guard !paused, micAvailable, !recorder.isRecording, !recordingStartInFlight else { return }
        recordingStartInFlight = true
        Task {
            let granted = await recorder.requestPermission()
            guard granted else {
                recordingStartInFlight = false
                hintState("Microphone permission is required")
                return
            }
            // The finger may have lifted while the permission prompt was up; if
            // it did, the mic gesture's onEnded (which continues to own the
            // touch — see BET-1051) releases the take normally.
            recordingStartInFlight = false
            recorder.sessionId = sessionId
            recorder.start()
        }
    }

    private func startHandsFreeRecording() {
        guard !paused, micAvailable, !recorder.isRecording, !recordingStartInFlight else { return }
        recordingStartInFlight = true
        Task {
            let granted = await recorder.requestPermission()
            recordingStartInFlight = false
            guard granted else {
                hintState("Microphone permission is required")
                return
            }
            recorder.sessionId = sessionId
            recorder.startHandsFree()
        }
    }

    @ViewBuilder
    private func voiceCard(_ recording: VoiceRecording) -> some View {
        let id = recording.id
        if recording.isHeard {
            VoiceHeardCard(
                words: recording.words ?? "",
                tokens: tokens,
                onSend: { words in
                    guard !paused else { return surfaceHint(HandoffWords.blocked) }
                    onUserSend()
                    runVoice { await voiceSender.sendNow(id, words: words) }
                },
                onFix: { voiceSender.waitForTap(id) },
                onDrop: { dropVoice(id) })
        } else if recording.unheard == true {
            VoiceUnheardRow(
                tokens: tokens,
                onTryAgain: { retryVoice(id) },
                onType: {
                    dropVoice(id)
                    inputFocused.wrappedValue = true
                })
        } else if recording.draftWords == nil {
            // A refusal keeps its own words; anything else goes by itself (a take for the draft is never sent).
            let waitsForBox = recording.boxId != nil && recording.error != nil && recording.toDraft != true
                && recording.needsTap != true && !voiceOutbox.stuck.contains(id)
            VoiceNotePendingRow(
                peaks: recording.peaks,
                durationMs: recording.durationMs,
                error: waitsForBox ? "It sends by itself when your box answers." : recording.error,
                tokens: tokens,
                onRetry: recording.error != nil ? { retryVoice(id) } : nil,
                // Not while the box has the audio and no words yet: that row is Retry only.
                onDiscard: recording.noteID == nil || recording.messageID != nil ? { dropVoice(id) } : nil)
        }
    }

    private func retryVoice(_ id: String) {
        let paused = paused
        runVoice { await voiceSender.retry(id, paused: paused) }
    }

    /// A finished take. What would have gone with the words is kept with the
    /// recording, so it survives until the message is sent.
    private func sendTake(_ id: String) {
        // Ended during the pause: the words go to the draft, unsent; what was attached stays where it is.
        if paused {
            voiceSender.takeForDraft(id)
            runVoice { await voiceSender.process(id) }
            return
        }
        // A message joining a running turn takes no model or agent.
        let idle = !store.running
        let ready = readyAttachments()
        voiceSender.take(id,
                         model: idle ? modelStore.promptModel : nil,
                         agent: idle && modelStore.planToggle.on ? modelStore.planToggle.agent : nil,
                         attachments: ready)
        attachments.removeAll { !$0.isUploading }
        onUserSend()
        onMessageSent()
        runVoice { await voiceSender.process(id) }
    }

    // MARK: - Paused for a handoff

    private var controlsLocked: Bool { paused && !recorder.isRecording }

    private var pausedWhy: some View {
        Text(HandoffWords.pausedWhy(draft: text))
            .font(.manta(size: Metrics.type.small))
            .foregroundColor(tokens.tx3)
            .accessibilityIdentifier("composer-paused-why")
    }

    /// Read-only, not disabled: focus and the keyboard stay, an edit is taken back.
    private var editorText: Binding<String> {
        Binding(get: { text }, set: { typed in
            guard paused else {
                text = typed
                return
            }
            guard typed != text else { return }
            if heldDraft == nil { heldDraft = text }
            // The editor has already changed: hand it the edit, then take it back so it redraws.
            text = typed
            Task { @MainActor in
                guard let kept = heldDraft else { return }
                heldDraft = nil
                let caret = HandoffPausedEdit.caret(kept: kept, typed: text)
                text = kept
                placeCaret(caret, expecting: kept)
            }
        })
    }

    /// Nothing opened before the pause stays open to add to the message.
    private func closeForPause() {
        showPhotoPicker = false
        showDocPicker = false
        showClearConfirm = false
        activeMention = nil
        sources.cancelSearch()
    }

    private var draftTakes: [String] {
        voiceOutbox.waiting(sessionId: sessionId).filter { $0.draftWords != nil }.map(\.id)
    }

    private func moveTakesToDraft() {
        for words in keptTakes.take(sessionId: sessionId, from: voiceOutbox) {
            text = HandoffComposerCarry.appendBelow(text, words)
            if let held = heldDraft { heldDraft = HandoffComposerCarry.appendBelow(held, words) }
        }
    }

    /// The draft was sent or emptied. A paused edit that is about to be undone is neither.
    private func releaseTakes() {
        if heldDraft == nil { keptTakes.release(from: voiceOutbox) }
    }

    private func runVoice(_ step: @escaping @MainActor () async -> String?) {
        Task { @MainActor in
            if let failure = await step() { hintState(failure) }
        }
    }

    /// Don't send, Type instead and Discard: the recording goes, what was
    /// attached to it comes back to the composer.
    private func dropVoice(_ id: String) {
        let carried = voiceOutbox.recording(id)?.attachments ?? []
        guard voiceOutbox.discard(id) else {
            hintState("Couldn't delete the recording — try again")
            return
        }
        attachments += carried.map { attachment in
            ComposerAttachment(
                filename: attachment.filename ?? (attachment.remotePath as NSString).lastPathComponent,
                mime: attachment.mime, remotePath: attachment.remotePath,
                isImage: attachment.mime.hasPrefix("image/"))
        }
        UIAccessibility.post(notification: .announcement, argument: "Recording discarded")
    }

    /// Insert text at the caret (dictate). If the composer's text field is the
    /// focused editor we insert at its live selection; otherwise fall back to
    /// appending (no caret to speak of).
    private func insertAtCaret(_ string: String) {
        if let tv = Self.activeTextView(),
           tv.selectedRange.location != NSNotFound,
           let current = tv.text {
            let result = Self.inserting(string, into: current, at: tv.selectedRange)
            text = result.newText
            tv.selectedRange = NSRange(location: result.cursorLocation, length: 0)
            tv.delegate?.textViewDidChange?(tv)
        } else {
            text += string
        }
    }

    /// Pure: the text + caret location that result from inserting `string` into
    /// `current` at the given selection. Testable without a UITextView.
    nonisolated static func inserting(
        _ string: String,
        into current: String,
        at selected: NSRange
    ) -> (newText: String, cursorLocation: Int) {
        let newText = (current as NSString).replacingCharacters(in: selected, with: string)
        return (newText, selected.location + (string as NSString).length)
    }

    /// The app's focused `UITextView` (first responder), if any — that is where
    /// the caret lives when the SwiftUI composer is the active editor.
    private static func activeTextView() -> UITextView? {
        guard let window = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .flatMap(\.windows)
            .first(where: { $0.isKeyWindow }) else { return nil }
        return firstResponderTextView(in: window)
    }

    private static func firstResponderTextView(in view: UIView) -> UITextView? {
        if let tv = view as? UITextView, tv.isFirstResponder { return tv }
        for sub in view.subviews {
            if let found = firstResponderTextView(in: sub) { return found }
        }
        return nil
    }

    // MARK: - Send

    /// The send control. Idle: Send. While a turn runs: Stop — until there is
    /// something to send, when it becomes the send arrow with two ways out
    /// (tap = Send now, long-press = Send after this turn). Stop stays reachable
    /// from the keyboard bar's esc key and returns the moment the draft is empty.
    @ViewBuilder
    private var sendButton: some View {
        if submitInFlight && !store.running {
            // A send is being prepared (e.g. the command list is loading): the
            // spinner replaces the glyph so a second tap can't double-send. Not
            // while a turn runs — Stop must stay reachable then (`canSend` is
            // false during a send in flight, so that case falls to Stop below).
            ProgressView()
                .controlSize(.small)
                .tint(tokens.onAccent)
                .frame(width: Metrics.type.chatHeaderBtn, height: Metrics.type.chatHeaderBtn)
                .background(tokens.accentSolid, in: Circle())
                .accessibilityLabel("Sending")
                .accessibilityIdentifier("send-button")
        } else if store.running && canSend && isBackgroundRun {
            // A background run never joins the running turn, so there is no
            // "Send now / after this turn" choice to offer.
            Button { submit() } label: {
                sendGlyph(filled: true, systemName: "arrow.up")
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Run in background")
            .accessibilityIdentifier("send-button")
        } else if store.running && canSend {
            runningSendMenu
        } else {
            Button(action: { store.running ? store.abort() : submit() }) {
                sendGlyph(filled: store.running || canSend, systemName: store.running ? "stop.fill" : "arrow.up")
            }
            .buttonStyle(.plain)
            .disabled(!store.running && !canSend)
            .accessibilityLabel(store.running ? "Stop" : (isBackgroundRun ? "Run in background" : "Send"))
            .accessibilityIdentifier("send-button")
        }
    }

    /// While a turn runs and a message is ready: tap sends it into the running
    /// turn ("Now"), long-press offers "Send after this turn". Both post at once
    /// — nothing waits on this device for the turn to end.
    private var runningSendMenu: some View {
        Menu {
            Button {
                submit(delivery: .queue)
            } label: {
                Label("Send after this turn", systemImage: "text.append")
            }
        } label: {
            sendGlyph(filled: true, systemName: "arrow.up")
        } primaryAction: {
            submit(delivery: .steer)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Send now")
        .accessibilityHint("Long press for Send after this turn")
        .accessibilityAction(named: "Send after this turn") { submit(delivery: .queue) }
        .accessibilityIdentifier("send-button")
    }

    private func sendGlyph(filled: Bool, systemName: String) -> some View {
        Image(systemName: systemName)
            .font(.system(size: Metrics.type.body, weight: .semibold))
            .foregroundColor(filled ? tokens.onAccent : tokens.tx4)
            .frame(width: Metrics.type.chatHeaderBtn, height: Metrics.type.chatHeaderBtn)
            .background(filled ? AnyShapeStyle(tokens.accentSolid) : AnyShapeStyle(tokens.inset), in: Circle())
    }

    private var canSend: Bool {
        (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty)
            && !attachments.contains { $0.isUploading }
            && !submitInFlight
    }

    // MARK: - Run in background (F3)

    /// The "Run in background" toggle's state: present only while the draft's
    /// first token is a known opencode command/skill (never a built-in).
    private var backgroundToggle: BackgroundToggleState? {
        ComposerTypeahead.backgroundState(text: text, remote: sources.loadedCommands)
    }

    /// Whether Send would currently run the command in the background.
    private var isBackgroundRun: Bool {
        guard let state = backgroundToggle else { return false }
        return state.locked || runInBackground
    }

    /// The toggle + its helper line. The helper keeps its layout slot and only
    /// fades, so flipping the toggle never resizes the composer.
    @ViewBuilder
    private var backgroundToggleRow: some View {
        if let state = backgroundToggle {
            VStack(alignment: .leading, spacing: 2) {
                Toggle(isOn: Binding(
                    get: { state.locked || runInBackground },
                    set: { runInBackground = $0 }
                )) {
                    Text("Run in background")
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.tx2)
                }
                .toggleStyle(.switch)
                .controlSize(.small)
                .disabled(state.locked || paused)
                .accessibilityHint(state.locked ? "This command always runs in the background" : "Runs /\(state.name) in its own session")
                .accessibilityIdentifier("run-in-background")
                Text("Runs in its own session, without this chat's history; the result comes back here")
                    .font(.manta(size: Metrics.type.twoXS))
                    .foregroundColor(tokens.tx3)
                    .opacity(isBackgroundRun ? 1 : 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Metrics.spacing.sp2)
        }
    }

    // MARK: - Prompt history (BET-1305)

    /// Re-seeds the navigator from the merged persisted + live-transcript
    /// history. The transcript source is the pure ChatTranscriptMapper
    /// derivation — no duplicated part-filtering logic here.
    private func refreshHistoryEntries() {
        let persisted = line.map { PromptHistoryStore.read(ask: $0.ask) } ?? PromptHistoryStore.read(
            tmuxSession: historyTmuxSession, windowIndex: historyWindowIndex)
        let transcript = ChatTranscriptMapper.userTurnTexts(from: store.messages)
        navigator = ComposerHistoryNavigator(
            entries: mergePromptHistory(persisted: persisted, transcript: transcript))
    }

    private func remember(_ prompt: String) {
        if let line {
            PromptHistoryStore.append(prompt, ask: line.ask)
        } else {
            PromptHistoryStore.append(prompt, tmuxSession: historyTmuxSession, windowIndex: historyWindowIndex)
        }
    }

    private func historyUp() {
        // Only re-seed from persisted + transcript when NOT already cycling:
        // a fresh navigator starts with index == nil, so reseeding on every
        // press would reset the walk and repeated ↑ would never advance past
        // the newest entry. Preserve position once cycling has begun; refresh
        // on entering cycling so newly-arrived turns are picked up (BET-1305).
        if navigator.index == nil { refreshHistoryEntries() }
        guard !navigator.entries.isEmpty else { return }
        recallingHistory = true
        if let value = navigator.up(currentDraft: text) { text = value }
    }

    private func historyDown() {
        guard navigator.index != nil else { return }
        recallingHistory = true
        if let value = navigator.down() { text = value }
    }

    /// `delivery` only matters while a turn runs: "Now" (the default) or "After
    /// this turn". When idle the message is an ordinary send.
    private func submit(delivery: InboxDelivery = .steer) {
        // A send/command is already being prepared: every entry point (send
        // button, expanded editor, palette, voice) lands here, so one guard
        // covers them all.
        guard !submitInFlight, !paused else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // A typed `/handoff [goal]` runs the handoff instead of posting it as a
        // message — the palette closes after the first word, so Send is the only
        // way a goal ever reaches it.
        if let onSlashHandoff, ComposerTypeahead.isHandoffCommand(trimmed) {
            onUserSend()
            onSlashHandoff(ComposerTypeahead.goalAfterCommand(in: trimmed))
            text = ""
            return
        }
        // Never send while an attachment is still uploading (the button is
        // disabled too; this guards the non-button paths like voice submit).
        guard (!trimmed.isEmpty || !attachments.isEmpty),
              !attachments.contains(where: { $0.isUploading }) else { return }
        onUserSend()
        // A draft that starts with "/" may be an opencode command or skill: that
        // needs the box's command list, so it takes the guarded async path.
        if trimmed.hasPrefix("/") {
            submitSlash(trimmed: trimmed, delivery: delivery)
            return
        }
        // Persist the freshly-submitted prompt for ↑/↓ recall. No-op when the
        // session identity is nil or the text was whitespace-only; collapses a
        // consecutive duplicate (BET-1305).
        remember(trimmed)
        let model = modelStore.promptModel
        let sendAttachments = readyAttachments()
        // Only agent selections become wire mentions; files and references are
        // plain `@text`. Offsets are resolved against the exact text sent.
        let resolved = ComposerTypeahead.resolveAgentMentions(text: trimmed, names: agentMentionNames)
        let mentions = resolved.isEmpty ? nil : resolved
        // Send the resolved plan agent only while plan mode is actually on.
        let agent = modelStore.planToggle.on ? modelStore.planToggle.agent : nil
        onMessageSent()
        Task { @MainActor in
            // Failure is surfaced by the failed pending-prompt row in the
            // transcript with its own tap-to-retry — the composer is not a
            // second recovery path (BET-1263).
            await store.sendOrSteer(text: trimmed, attachments: sendAttachments, model: model, mentions: mentions, agent: agent, delivery: delivery)
        }
        text = ""
        attachments = []
        agentMentionNames = []
        // Return to the compact form explicitly rather than waiting for the
        // emptied editor to re-measure. The measurement does arrive, but a beat
        // later — long enough for the box to sit stacked and empty after a
        // send, which reads as the composer being stuck.
        withAnimation(.smooth(duration: 0.22)) { isTall = false }
        inputFocused.wrappedValue = true
    }

    /// The READY chips as wire attachments. Send is gated on no chip still
    /// uploading, so none are dropped here; compactMap keeps the unwrap type-safe.
    private func readyAttachments() -> [SendPromptInput.Attachment] {
        attachments.compactMap { attachment in
            guard let remotePath = attachment.remotePath else { return nil }
            return SendPromptInput.Attachment(remotePath: remotePath, mime: attachment.mime, filename: attachment.filename)
        }
    }

    /// Send for a draft that starts with `/` (not `/handoff`): a Manta built-in,
    /// an opencode command or skill, or — when the name is unknown — an ordinary
    /// message. The user's payload is snapshotted synchronously; the SESSION state
    /// (`store.running`) is read again right before dispatch, because the turn
    /// can start or end while the command list loads. Nothing is cleared before
    /// the box has accepted the send.
    private func submitSlash(trimmed: String, delivery: InboxDelivery) {
        submitInFlight = true
        let readyIDs = Set(attachments.filter { !$0.isUploading }.map(\.id))
        let snapshot = ComposerSubmission(
            text: text,
            attachmentIDs: readyIDs,
            agentNames: agentMentionNames,
            background: runInBackground
        )
        let ready = readyAttachments()
        let modelPref = modelStore.promptModel
        let planAgentPref = modelStore.planToggle.on ? modelStore.planToggle.agent : nil
        let directory = sessionDirectory
        let omitted = omittedCommands
        Task { @MainActor in
            defer { submitInFlight = false }

            let remote = await sources.awaitCommands(api: api, directory: directory, timeout: .seconds(3))
            let runningNow = store.running
            let plan = ComposerTypeahead.planSlashSend(text: trimmed, running: runningNow, remote: remote,
                                                       omitting: omitted)

            // The snapshot's text, sent as an ordinary message.
            @MainActor func sendAsMessage() async {
                let resolved = ComposerTypeahead.resolveAgentMentions(text: trimmed, names: snapshot.agentNames)
                onMessageSent()
                remember(trimmed)
                await store.sendOrSteer(text: trimmed, attachments: ready, model: modelPref,
                                        mentions: resolved.isEmpty ? nil : resolved,
                                        agent: planAgentPref, delivery: delivery)
                settleAccepted(snapshot)
            }

            switch plan {
            case .prompt:
                await sendAsMessage()
            case .builtin(let action):
                switch action {
                case .compact:
                    guard mutationGateAllows() else { return }
                    store.compact()
                    // Refused during a handoff: the typed command stays.
                    if !store.handingOff { settleLocal(snapshot) }
                case .clear:
                    guard onSlashClear != nil else { await sendAsMessage(); return }
                    guard mutationGateAllows() else { return }
                    // The confirm dialog owns the rest; the draft stays as typed.
                    showClearConfirm = true
                case .fork:
                    guard let onSlashFork else { await sendAsMessage(); return }
                    guard mutationGateAllows() else { return }
                    // Chips and agent selections stay in this composer whether the
                    // fork succeeds or fails — ChatScreen reports a failed fork itself.
                    onSlashFork()
                    settleLocal(snapshot)
                case .submit, .handoff, .abort, .insert:
                    await sendAsMessage()
                }
            case .refuse(let message):
                surfaceHint(message)
            case .command(let name, let args, let alwaysBackground):
                // M-03-9: evaluated AFTER the command lookup, immediately before
                // the RPC — a command can't be parked in the prompt outbox.
                guard mutationGateAllows() else { return }
                let background = alwaysBackground || snapshot.background
                var input = RunCommandInput(
                    sessionId: sessionId, command: name, arguments: args,
                    model: modelPref, agent: planAgentPref, attachments: ready,
                    delivery: nil, background: background
                )
                // A command sent to a running turn joins it: no model/agent sync.
                let joinsRunningTurn = runningNow && !background
                if joinsRunningTurn {
                    input.model = nil
                    input.agent = nil
                    input.delivery = delivery.wire
                }
                do {
                    _ = try await api.runCommand(input)
                } catch {
                    surfaceHint("Couldn't run /\(name) — \(ComposerErrorCopy.message(for: error))")
                    return
                }
                onMessageSent()
                remember(trimmed)
                settleAccepted(snapshot)
                if background {
                    surfaceHint("Running /\(name) in the background — the result comes back here")
                }
                if joinsRunningTurn {
                    store.refreshInbox()
                } else {
                    await store.refetch()
                }
            }
        }
    }

    /// M-03-9: the exhaustive dispatch gate for a typed command / built-in, read
    /// from the store's LIVE mutation policy. Refusal surfaces the hint, sends no
    /// RPC and leaves the draft and chips untouched.
    private func mutationGateAllows() -> Bool {
        switch ChatCardMutationGate.decide(policy: store.mutationPolicy, action: .mutate) {
        case .run:
            return true
        case .hold:
            surfaceHint(ChatCardMutationGate.checkingMessage)
            return false
        case .refuse(let message):
            surfaceHint(message)
            return false
        }
    }

    /// The box accepted the submission: drop what was sent, keep anything the
    /// user added or edited meanwhile.
    private func settleAccepted(_ submission: ComposerSubmission) {
        let settled = ComposerSubmissionSettle.accepted(
            submission, text: text, attachments: attachments, agentNames: agentMentionNames)
        text = settled.text
        attachments = settled.attachments
        agentMentionNames = settled.agentNames
        finishSend(clearedDraft: settled.text.isEmpty)
    }

    /// A local built-in ran: only the typed command text is consumed.
    private func settleLocal(_ submission: ComposerSubmission) {
        text = ComposerSubmissionSettle.localAction(submission, text: text)
        finishSend(clearedDraft: text.isEmpty)
    }

    private func finishSend(clearedDraft: Bool) {
        if clearedDraft {
            // See `submit`: return to the compact form without waiting for the
            // emptied editor to re-measure.
            withAnimation(.smooth(duration: 0.22)) { isTall = false }
        }
        inputFocused.wrappedValue = true
    }

    // MARK: - @ typeahead + / slash palette (BET-749 gap #10, WS03)

    /// True when either the `@` typeahead or the `/` palette is showing — the
    /// single value the popup animation keys off.
    private var typeaheadOpen: Bool {
        mentionPopupRows != nil || slashPalette != nil
    }

    /// The tallest a popup grows before it scrolls.
    private static let popupMaxHeight: CGFloat = 240

    /// The live caret, in UTF-16 units — read from the focused text view the
    /// same way dictation's insert-at-caret does. Falls back to end-of-text
    /// when no text view is focused.
    private var composerCaret: Int {
        Self.activeTextView()?.selectedRange.location ?? (text as NSString).length
    }

    /// What the `/` palette shows while a leading `/` word is being typed.
    private enum SlashPalette {
        case rows([ComposerTypeahead.SlashCommand])
        case loading
        case empty
        case failed
    }

    /// The active `/` palette, or nil when the slash isn't being composed (no
    /// leading `/` / caret out of the word). Manta's built-ins first, then the
    /// box's opencode commands and skills.
    private var slashPalette: SlashPalette? {
        guard !paused, let anchor = ComposerTypeahead.detectSlash(in: text, caret: composerCaret) else { return nil }
        let builtins = ComposerTypeahead.slashCommands(running: store.running, omitting: omittedCommands)
            .filter { $0.kind != .handoff || onSlashHandoff != nil }
        let rows = ComposerTypeahead.paletteRows(
            builtins: builtins,
            remote: sources.loadedCommands ?? [],
            query: anchor.query
        )
        if !rows.isEmpty { return .rows(rows) }
        switch sources.commands {
        case .idle, .loading: return .loading
        case .loaded: return .empty
        case .failed: return .failed
        }
    }

    private var omittedCommands: Set<String> {
        ComposerTypeahead.omittedCommands(canClear: onSlashClear != nil, canFork: onSlashFork != nil)
    }

    /// The `@` popup's rows for the active token: references + files, or agents
    /// for an `@@` token. nil when no mention is being composed.
    private var mentionPopupRows: [MentionRow]? {
        guard let anchor = activeMention else { return nil }
        switch anchor.kind {
        case .agent:
            return ComposerTypeahead.agentRows(agents: modelStore.agents, loadError: agentsLoadError, query: anchor.query)
        case .file:
            let rows = ComposerTypeahead.mentionRows(
                query: anchor.query, references: sources.references, files: sources.fileResults)
            return rows.isEmpty ? [ComposerTypeahead.fileStatusRow(searching: sources.fileSearching)] : rows
        }
    }

    // The agent catalog's load error and its retry (M-03-6), straight from the
    // model store: a failed load shows the box's reason with a retry row.
    private var agentsLoadError: String? { modelStore.agentsLoadError }
    private var retryAgents: (() -> Void)? { { modelStore.retryAgents() } }

    /// A popup's rounded panel: background, hairline, clipped to the corner.
    private func popupChrome<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        ComposerPopupScroll(maxHeight: Self.popupMaxHeight) {
            content()
        }
        .padding(.vertical, Metrics.spacing.sp1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.lg, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: Metrics.radius.lg, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: Metrics.radius.lg, style: .continuous)
                .stroke(tokens.borderSubtle, lineWidth: 1)
        }
    }

    private func popupStatusLabel(_ title: String, tint: Color) -> some View {
        Text(title)
            .font(.manta(size: Metrics.type.small))
            .foregroundColor(tint)
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
    }

    /// The `@` popup: references and files (or agents), one scrolling list.
    private func mentionTypeahead(_ rows: [MentionRow]) -> some View {
        popupChrome {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(rows) { row in
                    mentionRowView(row)
                }
            }
        }
        .accessibilityIdentifier("mention-typeahead")
    }

    @ViewBuilder
    private func mentionRowView(_ row: MentionRow) -> some View {
        switch row.kind {
        case .status(let tappable):
            if tappable, let retry = retryAgents {
                Button(action: retry) {
                    popupStatusLabel(row.title, tint: tokens.accentTx)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("mention-retry")
            } else {
                popupStatusLabel(row.title, tint: tokens.tx3)
                    .accessibilityIdentifier("mention-status")
            }
        case .reference, .file, .agent:
            Button {
                selectMention(row)
            } label: {
                HStack(spacing: Metrics.spacing.sp2) {
                    Image(systemName: row.systemImage)
                        .font(.system(size: Metrics.type.xs, weight: .medium))
                        .foregroundColor(tokens.accentTx)
                    Text(row.title)
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.tx1)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if !row.subtitle.isEmpty {
                        Text(row.subtitle)
                            .font(.manta(size: Metrics.type.twoXS))
                            .foregroundColor(tokens.tx3)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.vertical, Metrics.spacing.sp1)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("mention-row")
        }
    }

    /// The `/` command palette: Manta's actions first, then the box's commands
    /// and skills. Choosing a built-in performs it; choosing a command or skill
    /// only inserts `/name ` into the draft.
    private func slashPaletteView(_ palette: SlashPalette) -> some View {
        popupChrome {
            VStack(alignment: .leading, spacing: 0) {
                switch palette {
                case .rows(let commands):
                    ForEach(commands) { command in
                        slashRow(command)
                    }
                case .loading:
                    popupStatusLabel("Loading commands…", tint: tokens.tx3)
                case .empty:
                    popupStatusLabel("No matching commands", tint: tokens.tx3)
                case .failed:
                    Button {
                        sources.ensureCommands(api: api, directory: sessionDirectory)
                    } label: {
                        popupStatusLabel("Couldn't load this project's commands — tap to retry", tint: tokens.accentTx)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("slash-retry")
                }
            }
        }
        .accessibilityIdentifier("slash-palette")
    }

    private func slashRow(_ command: ComposerTypeahead.SlashCommand) -> some View {
        Button {
            performSlash(command)
        } label: {
            HStack(spacing: Metrics.spacing.sp2) {
                VStack(alignment: .leading, spacing: 1) {
                    Text("/\(command.id)")
                        .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.medium)))
                        .foregroundColor(tokens.tx1)
                    if !command.subtitle.isEmpty {
                        Text(command.subtitle)
                            .font(.manta(size: Metrics.type.twoXS))
                            .foregroundColor(tokens.tx2)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                Spacer(minLength: 0)
                if command.isSkill {
                    Text("skill")
                        .font(.manta(size: Metrics.type.twoXS))
                        .foregroundColor(tokens.tx3)
                }
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp1)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("slash-row-\(command.id)")
    }

    /// Re-run the `@` / `/` detection whenever the draft changes: update the
    /// active anchor and (debounced) fetch matches, or clear the typeahead when
    /// the mention composition has ended.
    private func handleTextChange(_ newText: String) {
        let caret = Self.activeTextView()?.selectedRange.location ?? (newText as NSString).length
        // The command list loads lazily, the first time the draft starts with "/".
        if newText.hasPrefix("/") {
            sources.ensureCommands(api: api, directory: sessionDirectory)
        }
        if let anchor = ComposerTypeahead.detectMention(in: newText, caret: caret) {
            activeMention = anchor
            switch anchor.kind {
            case .file:
                sources.search(api: api, query: anchor.query, directory: sessionDirectory)
            case .agent:
                sources.cancelSearch()
            }
        } else {
            activeMention = nil
            sources.cancelSearch()
        }
    }

    /// Insert a chosen reference / file / agent into the draft at the anchor as
    /// plain `@text`. Only an agent is remembered: it becomes a wire mention at
    /// send time.
    private func selectMention(_ row: MentionRow) {
        guard let anchor = activeMention else { return }
        switch row.kind {
        case .status:
            return
        case .agent:
            if !agentMentionNames.contains(row.insertText) {
                agentMentionNames.append(row.insertText)
            }
        case .reference, .file:
            break
        }
        let inserted = ComposerTypeahead.applyMentionToken("@" + row.insertText, to: text, anchor: anchor)
        text = inserted.text
        placeCaret(inserted.caret, expecting: inserted.text)
        activeMention = nil
        sources.cancelSearch()
        inputFocused.wrappedValue = true
    }

    /// Put the caret at `location` once the new text has reached the editor.
    /// Best effort: if the editor hasn't taken `expected` (or the user already
    /// typed on), nothing moves.
    private func placeCaret(_ location: Int, expecting expected: String) {
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(60))
            guard let tv = Self.activeTextView(), tv.text == expected else { return }
            tv.selectedRange = NSRange(location: min(location, (expected as NSString).length), length: 0)
        }
    }

    /// Perform a `/` palette selection. A built-in routes to the existing
    /// store/screen action and consumes the draft; an opencode command or skill
    /// only inserts `/name ` and keeps the keyboard up — nothing runs until Send.
    private func performSlash(_ command: ComposerTypeahead.SlashCommand) {
        guard !paused else { return }
        switch command.kind {
        case .insert(let name):
            let updated = ComposerTypeahead.applySlashInsertion(name: name, to: text)
            text = updated
            let head = "/" + name + " "
            placeCaret(min((head as NSString).length, (updated as NSString).length), expecting: updated)
            activeMention = nil
            sources.cancelSearch()
            inputFocused.wrappedValue = true
            return
        case .submit:
            submit()
        case .compact:
            store.compact()
        case .clear:
            // Destructive: the shared confirm dialog runs it (and empties the
            // draft). Cancel leaves the draft untouched.
            showClearConfirm = true
        case .fork:
            onSlashFork?()
        case .handoff:
            // The goal is read BEFORE the draft is cleared below.
            onSlashHandoff?(ComposerTypeahead.goalAfterCommand(in: text))
        case .abort:
            store.abort()
        }
        if command.kind != .submit && command.kind != .clear { text = "" }
        activeMention = nil
        sources.cancelSearch()
        inputFocused.wrappedValue = true
    }

    // MARK: - Mic availability (Groq key gate)

    private func checkMicAvailability() {
        Task {
            let config = try? await api.configGet()
            let key = config.flatMap { ChatJSON.string($0["groqApiKey"]) }
            let available = !(key?.isEmpty ?? true)
            await MainActor.run { micAvailable = available }
        }
    }

    // MARK: - Hint

    /// The capsule shown just above the input row while `showHint` is true.
    /// Up to three lines (a server's refusal is a whole sentence), then a
    /// truncating tail; text and accent treatment reuse the model
    /// chip's token lookups (no new literals). Tapping it dismisses at once.
    private func hintCapsule(text: String) -> some View {
        Button {
            hintDismissTask?.cancel()
            withAnimation { showHint = false }
        } label: {
            Text(text)
                .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.medium)))
                .foregroundColor(tokens.accentTx)
                .lineLimit(3)
                .truncationMode(.tail)
                .padding(.horizontal, Metrics.spacing.sp2)
                .padding(.vertical, Metrics.spacing.sp1)
                .background(tokens.accentSoft, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Dismiss hint")
    }

    private func hintState(_ message: String) {
        // A new hint replaces the current one: cancel the pending auto-dismiss
        // so the 4 s timer restarts for the new hint's own identity.
        hintDismissTask?.cancel()
        hint = message
        withAnimation { showHint = true }
        hintDismissTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            guard !Task.isCancelled else { return }
            withAnimation { showHint = false }
        }
    }

    private func surfaceHint(_ message: String) {
        hintState(message)
    }
}


/// The input box's shared chrome: glass fill, hairline border, one shape.
///
/// It takes a RADIUS, not a shape. Both forms are the same RoundedRectangle —
/// at half its own height a rounded rect is a capsule — so the two appearances
/// differ only in this number, and SwiftUI can interpolate it. Passing an
/// `AnyShape` instead (a Capsule or a RoundedRectangle) type-erases the
/// animatable data, which is what made the change snap in one frame.
struct BoxChrome: ViewModifier {
    let cornerRadius: CGFloat
    let stroke: Color
    /// A LIGHT wash laid UNDER the glass so the box reads slightly less
    /// transparent without smothering the material — the Liquid Glass blur
    /// has to stay dominant. At higher opacities (this used to be 0.9) the
    /// box read as a solid panel instead of glass, defeating the whole
    /// point of the effect.
    let tint: Color
    /// An OPTIONAL glass identity for `.glassEffectID(_:in:)`. When two
    /// shapes inside the same `GlassEffectContainer` carry the SAME id in
    /// the SAME `Namespace`, they morph into each other instead of reading
    /// as separate glass shapes — this is how the composer box and the
    /// locked recording bar swap (BET-1089) without cutting and without
    /// stacking two glass boxes. Nil (the default) keeps the modifier a
    /// plain chrome application.
    var glassID: (id: String, namespace: Namespace.ID)? = nil

    @ViewBuilder
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        if let glassID {
            content
                // Liquid Glass, the iOS 26 system material, rather than the flat
                // `.ultraThinMaterial` this used to fill with — same treatment as
                // the session list's search capsule and the chat header buttons.
                // The shape is passed through so the glass morphs with the box
                // instead of snapping between the two forms. A panel fill sits
                // beneath the glass so the composer is a bit less see-through.
                .background(tint, in: shape)
                .glassEffect(.regular, in: shape)
                .glassEffectID(glassID.id, in: glassID.namespace)
                .overlay {
                    shape.strokeBorder(stroke, lineWidth: 1)
                }
        } else {
            content
                .background(tint, in: shape)
                .glassEffect(.regular, in: shape)
                .overlay {
                    shape.strokeBorder(stroke, lineWidth: 1)
                }
        }
    }
}


/// A popup's scrolling body: sizes to its content up to `maxHeight`, then
/// scrolls. The height is measured from the content, so a short list is not
/// stretched to the cap and a long one never grows the composer.
private struct ComposerPopupScroll<Content: View>: View {
    let maxHeight: CGFloat
    private let content: Content
    @State private var contentHeight: CGFloat = 0

    init(maxHeight: CGFloat, @ViewBuilder content: () -> Content) {
        self.maxHeight = maxHeight
        self.content = content()
    }

    var body: some View {
        ScrollView(.vertical, showsIndicators: true) {
            content
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.size.height
                } action: { height in
                    contentHeight = height
                }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: min(contentHeight, maxHeight))
    }
}

/// The pause beginning, takes that ended during one arriving as words (also after a reopen), and the draft holding them
/// being sent or emptied.
private struct ComposerPause: ViewModifier {
    let paused: Bool
    let takes: [String]
    let emptied: Bool
    let onPaused: @MainActor () -> Void
    let onTakes: @MainActor () -> Void
    let onEmptied: @MainActor () -> Void

    func body(content: Content) -> some View {
        content
            .onChange(of: paused) { _, now in
                if now { onPaused() }
            }
            .onChange(of: takes, initial: true) { _, ids in
                if !ids.isEmpty { onTakes() }
            }
            .onChange(of: emptied) { _, now in
                if now { onEmptied() }
            }
    }
}
