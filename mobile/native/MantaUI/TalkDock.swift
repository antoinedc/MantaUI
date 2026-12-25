import AVFoundation
import SwiftUI
import UIKit

// ===========================================================================
// The talk bar under Home and its Artifacts list: "Ask or tell Manta" and the
// mic. Recording, keeping, the heard words and sending are the chat composer's
// own pieces; the bar only chooses the conversation. A question card's "Say
// something else" records here too, and answers that question. A project's page
// has the dock without the bar: it shows only what was recorded there.
// ===========================================================================

/// Which conversation the bar talks to.
struct TalkTarget: Equatable, Sendable {
    /// nil: Manta's own conversation.
    var slug: String?

    static let manta = TalkTarget()

    var key: String { slug ?? "manta" }
}

/// A conversation as the phone opens it.
struct TalkConversation: Equatable, Sendable {
    var tmuxSession: String
    var windowIndex: Int
    var sessionId: String
}

/// A project's one conversation, the same rule for what opens and for its menu: the project thread the box
/// designates (a workspace's `conversation`, kind "project"), else the chat the box opens for the project.
enum ProjectConversation {
    /// `projectOf`: the project a chat's folder belongs to (the payload doesn't say which project a thread is for).
    static func window(slug: String, projects: [MantaProject],
                       projectOf: (String) async throws -> String?,
                       boxChat: () async throws -> ChatWindowRef) async throws -> ChatWindowRef {
        for workspace in projects {
            guard let thread = workspace.conversation, thread.kind == "project",
                  let window = workspace.windows.first(where: { $0.opencodeSessionId == thread.sessionId })
            else { continue }
            let folder = window.paneCurrentPath.isEmpty ? workspace.defaultCwd : window.paneCurrentPath
            if try await projectOf(folder) == slug {
                return ChatWindowRef(tmuxSession: workspace.tmuxSession, windowIndex: window.index)
            }
        }
        return try await boxChat()
    }
}

enum TalkConversations {
    /// `box`: the pairing `api` was made from, checked again before the second request.
    static func open(_ target: TalkTarget, api: MantaAPIClient, box: BoxBinding? = nil) async throws -> TalkConversation {
        let ref: ChatWindowRef
        if let slug = target.slug {
            ref = try await ProjectConversation.window(
                slug: slug, projects: api.projects(),
                projectOf: { folder in
                    try box?.check()
                    return try await api.projectSlug(ofFolder: folder)
                },
                boxChat: {
                    try box?.check()
                    return try await api.openProjectChat(slug)
                })
        } else {
            ref = try await api.openMantaChat()
        }
        try box?.check()
        let projects = try await api.projects()
        let window = projects.first { $0.tmuxSession == ref.tmuxSession }?.windows.first { $0.index == ref.windowIndex }
        guard let sessionId = window?.opencodeSessionId, !sessionId.isEmpty else {
            throw MantaError.server("That conversation couldn’t be opened")
        }
        return TalkConversation(tmuxSession: ref.tmuxSession, windowIndex: ref.windowIndex, sessionId: sessionId)
    }
}

/// What Manta said back, shown over the screen the words were spoken on.
struct TalkAnswer: Identifiable, Equatable {
    var id: String { messageID }
    /// The box the words went to.
    let boxId: String
    let sessionId: String
    let messageID: String
    let words: String
}

struct TalkDock: View {
    let target: TalkTarget
    /// The question whose "Say something else" was pressed.
    @Binding var cardVoice: Decision?
    let model: HomeModel?
    /// false: no "Ask or tell Manta" bar, only recordings, errors and the answer.
    var showsBar = true
    let onOpenConversation: @MainActor (TalkTarget) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.layoutDirection) private var layoutDirection
    @EnvironmentObject private var capabilities: BoxCapabilitiesStore
    @StateObject private var recorder = VoiceRecorder()
    @ObservedObject private var outbox = VoiceOutbox.shared
    @ObservedObject private var sender = VoiceSender.shared
    @State private var translation: CGSize = .zero
    @State private var micAvailable = false
    @State private var starting = false
    @State private var error: String?
    /// The placeholder prefixes this bar watches while it is on screen.
    @State private var watched: [String] = []
    /// The message on its way, to show its reply once it has gone.
    @State private var sending: TalkAnswer?
    @State private var answer: TalkAnswer?

    private var tokens: Tokens { Tokens.scheme(colorScheme) }
    private var boxId: String { KeychainCredentialStore.shared.boxId ?? "" }
    private func place(take: String = UUID().uuidString, session: String? = nil, box: String? = nil) -> TalkPlace {
        TalkPlace(boxId: box ?? boxId, key: target.key, take: take, session: session)
    }

    private var waiting: [VoiceRecording] {
        TalkRecordings.shown(outbox.recordings, boxId: boxId, key: target.key, scope: model?.scope,
                             answers: model != nil, handled: { key in
            switch model?.states[key] {
            case .sending, .confirm, .waiting, .accepted: return true
            case .failed, .settled, nil: return false
            }
        })
    }

    /// The paused take this dock brings back.
    private var draft: VoiceRecording? {
        TalkRecordings.draft(outbox.recordings, boxId: boxId, key: target.key,
                             scope: model?.scope, answers: model != nil)
    }

    /// One at a time: the recorder takes it only when idle.
    private func restoreDraft() {
        if !starting, let draft { recorder.restore(draft) }
    }

    private func decision(_ key: String) -> Decision? {
        model?.decisions.first { $0.key == key }
    }

    /// The question moved on: what was said for it can only be discarded.
    private func questionGone(_ key: String) -> Bool {
        if case .settled = model?.states[key] { return true }
        guard let model, model.loadedAt != nil, !model.offline else { return false }
        return decision(key) == nil
    }

    private var stack: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            if let error {
                Text(error)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.danger)
            }
            ForEach(waiting) { recording in
                card(recording)
            }
            if recorder.isHandsFree {
                VoiceRecordingLockedView(
                    recorder: recorder, tokens: tokens,
                    onTake: { take($0.id) },
                    onDiscarded: { UIAccessibility.post(notification: .announcement, argument: "Recording discarded") })
            } else if showsBar {
                bar
            }
        }
    }

    /// With no bar and nothing to show, the dock takes no room.
    private var isEmpty: Bool { !showsBar && error == nil && waiting.isEmpty && !recorder.isHandsFree }

    private var recordingDock: some View {
        stack
        .padding(.horizontal, isEmpty ? 0 : Metrics.spacing.sp3)
        .padding(.vertical, isEmpty ? 0 : Metrics.spacing.sp2)
        .modifier(VoiceFeedback(recorder: recorder))
        .modifier(VoiceKeeping(recorder: recorder, outbox: outbox, sessionId: recorder.sessionId,
                               onCapped: take, onError: { error = $0 }))
    }

    var body: some View {
        recordingDock
        .task { await setUp() }
        .onDisappear {
            for prefix in watched { sender.unwatch(prefix) }
            watched = []
        }
        .onChange(of: cardVoice?.key) { _, key in
            guard key != nil, let cardVoice else { return }
            startHandsFree(session: AnswerPlace(boxId: cardVoice.box, project: cardVoice.project, key: cardVoice.key).id)
        }
        .onChange(of: recorder.phase) { _, phase in
            if phase == .idle {
                cardVoice = nil
                restoreDraft()
            }
        }
        .onChange(of: draft?.id) { _, _ in restoreDraft() }
        .onChange(of: sender.sentCount) { _, _ in
            if let sent = sending, !outbox.recordings.contains(where: { $0.messageID == sent.messageID }) {
                sending = nil
                answer = sent
            }
        }
        .onChange(of: outbox.recordings) { _, _ in noteSending() }
        .onChange(of: model?.offline) { _, offline in
            if offline == false {
                Task { await sender.flush() }
                transcribeAnswers()
            }
        }
        .onChange(of: model?.decisions) { _, _ in transcribeAnswers() }
        .sheet(item: $answer) { sent in
            TalkAnswerSheet(
                sent: sent, tokens: tokens,
                onReply: {
                    answer = nil
                    // Stays in the conversation it replies to.
                    startHandsFree(session: place(session: sent.sessionId, box: sent.boxId).id)
                },
                onOpen: {
                    answer = nil
                    onOpenConversation(target)
                },
                onClose: { answer = nil })
        }
    }

    private var bar: some View {
        ZStack(alignment: .bottom) {
            HStack(spacing: Metrics.spacing.sp2) {
                Button { onOpenConversation(target) } label: {
                    HStack(spacing: Metrics.spacing.sp2) {
                        MantaLogoMark(size: 18).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 0) {
                            Text("Ask or tell Manta")
                                .font(.manta(size: Metrics.type.body))
                                .foregroundColor(tokens.tx1)
                            Text("Opens your conversation")
                                .font(.manta(size: Metrics.type.small))
                                .foregroundColor(tokens.tx3)
                        }
                        .multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                VoiceMicButton(recorder: recorder, available: micAvailable, translation: $translation,
                               tokens: tokens, tinted: true, onStart: start,
                               onHandsFree: { startHandsFree(session: place().id) }, onTake: take)
                    .accessibilityLabel("Talk to Manta")
                    .frame(minWidth: 44, minHeight: 44)
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            // Hidden, never unmounted: the touch that started a held take is
            // still being delivered to the mic.
            .opacity(recorder.isHeld ? 0 : 1)
            if recorder.isHeld {
                VoiceRecordingHeldView(recorder: recorder, translation: translation,
                                       isRTL: layoutDirection == .rightToLeft, tokens: tokens)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.vertical, Metrics.spacing.sp1)
        .modifier(BoxChrome(cornerRadius: Metrics.radius.xl, stroke: tokens.border,
                            tint: tokens.panel.opacity(0.35), glassID: nil))
    }

    @ViewBuilder
    private func card(_ recording: VoiceRecording) -> some View {
        let id = recording.id
        let question = recording.answerPlace?.key
        if let question, questionGone(question) {
            VoiceNotePendingRow(
                peaks: recording.peaks, durationMs: recording.durationMs,
                error: "That question is already settled.",
                tokens: tokens, onRetry: nil, onDiscard: { drop(id) })
        } else if recording.isHeard {
            VoiceHeardCard(
                words: recording.words ?? "", tokens: tokens,
                onSend: { words in send(id, words: words) },
                onFix: { sender.waitForTap(id) },
                onDrop: { drop(id) })
        } else if recording.unheard == true {
            VoiceUnheardRow(
                tokens: tokens,
                onTryAgain: { retry(id) },
                onType: {
                    if let question {
                        // The recording stays until the typed answer has gone.
                        model?.typeAnswer(question)
                    } else {
                        drop(id)
                        onOpenConversation(target)
                    }
                },
                onDiscard: { drop(id) })
        } else {
            VoiceNotePendingRow(
                peaks: recording.peaks, durationMs: recording.durationMs,
                error: recording.error != nil && question == nil && model?.offline == true
                    ? "It sends by itself when your box answers." : recording.error,
                tokens: tokens,
                onRetry: recording.error != nil ? { retry(id) } : nil,
                onDiscard: recording.messageID == nil ? { drop(id) } : nil)
        }
    }

    // MARK: - Recording

    private func setUp() async {
        let box = boxId
        let prefix = place(take: "").prefix
        if !watched.contains(prefix) {
            watched.append(prefix)
            sender.watch(prefix)
        }
        // Before asking the box: offline, the answer can take a long time to fail.
        let kept = "talkMic.\(box)"
        let remembered = UserDefaults.standard.object(forKey: kept) as? Bool
        micAvailable = TalkMic.available(paired: !box.isEmpty, answer: nil, failure: nil, remembered: remembered)
        // What an earlier run of the app kept for this bar: a take still paused, and one not yet sent.
        restoreDraft()
        Task { await sender.flush() }
        transcribeAnswers()
        guard let bound = MantaAPIClient.paired(), bound.boxId == box else { return }
        do {
            let config = try await bound.api.configGet()
            let has = !(ChatJSON.string(config?["groqApiKey"]) ?? "").isEmpty
            UserDefaults.standard.set(has, forKey: kept)
            micAvailable = has
        } catch {
            micAvailable = TalkMic.available(paired: true, answer: nil, failure: error, remembered: remembered)
        }
    }

    /// Spoken answers on this screen still without their words.
    private func transcribeAnswers() {
        for recording in waiting where recording.words == nil && recording.unheard != true && !outbox.stuck.contains(recording.id) {
            guard let question = recording.answerPlace?.key, decision(question) != nil else { continue }
            transcribeAnswer(recording.id)
        }
    }

    private func start() {
        guard !recorder.isRecording, !starting else { return }
        starting = true
        error = nil
        let session = place().id
        Task {
            let granted = await recorder.requestPermission()
            starting = false
            guard granted else {
                error = "Microphone permission is required"
                return
            }
            recorder.sessionId = session
            recorder.start()
        }
    }

    /// Recording with no finger on the mic (VoiceOver, "Say something else", Reply): the hands-free bar straight away.
    private func startHandsFree(session: String) {
        guard !recorder.isRecording, !starting else { return }
        starting = true
        error = nil
        Task {
            let granted = await recorder.requestPermission()
            starting = false
            guard granted else {
                error = "Microphone permission is required"
                cardVoice = nil
                return
            }
            recorder.sessionId = session
            recorder.startHandsFree()
        }
    }

    private func take(_ id: String) {
        guard let recording = outbox.recording(id) else { return }
        guard let question = recording.answerPlace?.key else {
            deliver(id)
            return
        }
        if decision(question) != nil {
            transcribeAnswer(id)
        } else {
            outbox.update(id) { $0.error = "not sent yet — saved on this phone" }
        }
    }

    private func retry(_ id: String) {
        if outbox.recording(id)?.answerPlace != nil {
            outbox.unstick(id)
            outbox.update(id) { $0.unheard = nil }
            transcribeAnswer(id)
        } else {
            Task { show(await sender.retry(id), for: id) }
        }
    }

    /// Send a finished take as the composer does; the sender finds its conversation.
    private func deliver(_ id: String) {
        sender.take(id, model: nil, agent: nil, attachments: [])
        Task { show(await sender.process(id), for: id) }
    }

    /// What the recording's own row already says isn't said twice.
    private func show(_ failure: String?, for id: String) {
        error = outbox.recording(id)?.error == failure ? nil : failure
    }

    private func send(_ id: String, words: String?) {
        guard let recording = outbox.recording(id) else { return }
        guard let place = recording.answerPlace else {
            Task { error = await sender.sendNow(id, words: words) }
            return
        }
        guard let decision = model?.decision(for: place) else {
            error = "Can’t reach your box."
            return
        }
        answerDecision(id, decision, words: words ?? recording.words ?? "")
    }

    private func drop(_ id: String) {
        guard outbox.discard(id) else {
            error = "Couldn't delete the recording — try again"
            return
        }
    }

    private func noteSending() {
        for recording in waiting where recording.answerPlace == nil {
            if let messageID = recording.messageID, let words = recording.words, let box = recording.box {
                sending = TalkAnswer(boxId: box, sessionId: recording.sessionId, messageID: messageID, words: words)
            }
        }
    }

    // MARK: - A spoken answer

    private func transcribeAnswer(_ id: String) {
        guard let boxId = outbox.recording(id)?.answerPlace?.boxId,
              let bound = MantaAPIClient.paired(), bound.boxId == boxId else { return }
        let client = bound.api
        let transport = VoiceTransport.box(client)
        let transcriber = VoiceTransport(
            upload: { _, audio in try await client.voiceTranscribe(data: audio, mime: "audio/mp4") ?? "" },
            transcribe: transport.transcribe, join: transport.join, send: transport.send).bound(to: bound.box)
        Task {
            switch await outbox.deliver(id, using: transcriber) {
            case .failed(let message): show(message, for: id)
            case .transcript(let words):
                // The same moment to fix a wrong word as a message gets; with VoiceOver on it waits for a tap.
                if UIAccessibility.isVoiceOverRunning { return }
                try? await Task.sleep(for: .seconds(4))
                guard let now = outbox.recording(id), now.needsTap != true, let place = now.answerPlace,
                      model?.states[place.key] == nil, let decision = model?.decision(for: place) else { return }
                answerDecision(id, decision, words: words)
            case .noSpeech, .busy: break
            }
        }
    }

    /// The recording becomes the answer's record, kept until the box says what became of it.
    private func answerDecision(_ id: String, _ decision: Decision, words: String) {
        guard let model, var reply = DecisionReply.of(decision, value: words, isChoice: false) else { return }
        reply.spoken = true
        let act: QuestionAct?
        switch decision.source {
        case .question(let question): act = question.act
        case .wait(let wait): act = wait.act
        }
        if SpokenAnswer.needsTap(words, act: act, box: capabilities.current) {
            model.holdForTap(decision, reply: reply, words: words, take: id)
        } else {
            Task { await model.answer(decision, reply: reply, shown: words, take: id) }
        }
    }
}

/// "You said …", then what Manta answered.
private struct TalkAnswerSheet: View {
    let sent: TalkAnswer
    let tokens: Tokens
    let onReply: @MainActor () -> Void
    let onOpen: @MainActor () -> Void
    let onClose: @MainActor () -> Void

    @State private var text = ""
    @State private var done = false
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Metrics.spacing.sp3) {
                Text("You said “\(sent.words)”")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
                if !text.isEmpty {
                    MantaProse(text: text, tokens: tokens)
                }
                if let error {
                    Text(error)
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.danger)
                } else if !done {
                    ProgressView().accessibilityLabel("Manta is answering")
                }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Metrics.spacing.sp2) { buttons }
                    VStack(alignment: .leading, spacing: Metrics.spacing.sp2) { buttons }
                }
                HomePrimaryButton(title: "Close", tokens: tokens, action: onClose)
            }
            .padding(Metrics.spacing.sp4)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .presentationDetents([.medium, .large])
        .task { await follow() }
    }

    @ViewBuilder
    private var buttons: some View {
        HomeSecondaryButton(title: "Reply", icon: "mic", tokens: tokens, action: onReply)
        HomeSecondaryButton(title: "Open conversation", tokens: tokens, action: onOpen)
    }

    private func follow() async {
        // Bound to the box the words went to: a re-pair never sends its credential to the old one.
        guard let bound = MantaAPIClient.paired(), bound.boxId == sent.boxId else {
            error = "This phone is no longer paired with your box"
            return
        }
        let api = bound.api
        while !Task.isCancelled && !done {
            do {
                let messages = try await api.messages(sessionId: sent.sessionId, limit: 30, slim: true)
                let reply = TalkReply.of(messages, after: sent.messageID)
                text = reply.text
                done = reply.done
                error = nil
                if done {
                    UIAccessibility.post(notification: .announcement, argument: reply.text)
                    return
                }
            } catch {
                self.error = "Couldn’t read the answer: \(HomeErrors.words(error))"
            }
            try? await Task.sleep(for: .seconds(2))
        }
    }
}
