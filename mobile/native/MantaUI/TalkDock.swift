import AVFoundation
import SwiftUI
import UIKit

// ===========================================================================
// The talk bar under Home, a project's page and its lists: "Ask or tell Manta"
// and the mic. Recording, keeping, the heard words and sending are the chat
// composer's own pieces; the bar only chooses the conversation. A question
// card's "Say something else" records here too, and answers that question.
// ===========================================================================

/// Which conversation the bar talks to.
struct TalkTarget: Equatable, Sendable {
    /// nil: Manta's own conversation.
    var slug: String?
    var projectName: String?

    static let manta = TalkTarget()

    var placeholder: String { projectName.map { "Tell Manta about \($0)" } ?? "Ask or tell Manta" }
    var key: String { slug ?? "manta" }
}

/// A conversation as the phone opens it.
struct TalkConversation: Equatable, Sendable {
    var tmuxSession: String
    var windowIndex: Int
    var sessionId: String
}

enum TalkConversations {
    static func open(_ target: TalkTarget, api: MantaAPIClient) async throws -> TalkConversation {
        let ref = try await target.slug == nil ? api.openMantaChat() : api.openProjectChat(target.slug)
        let projects = try await api.projects()
        let window = projects.first { $0.tmuxSession == ref.tmuxSession }?.windows.first { $0.index == ref.windowIndex }
        guard let sessionId = window?.opencodeSessionId, !sessionId.isEmpty else {
            throw MantaError.server("That conversation couldn’t be opened")
        }
        return TalkConversation(tmuxSession: ref.tmuxSession, windowIndex: ref.windowIndex, sessionId: sessionId)
    }

    /// The conversation last seen on this box, for what is shown before it answers.
    static func kept(_ target: TalkTarget) -> String? {
        UserDefaults.standard.string(forKey: cacheKey(target))
    }

    private static func cacheKey(_ target: TalkTarget) -> String {
        "talkSession.\(KeychainCredentialStore.shared.boxId ?? "").\(target.key)"
    }

    /// The conversation a recording goes to; with the box away, the one last seen.
    static func sessionId(_ target: TalkTarget, api: MantaAPIClient) async throws -> String {
        do {
            let found = try await open(target, api: api).sessionId
            UserDefaults.standard.set(found, forKey: cacheKey(target))
            return found
        } catch {
            guard HomeErrors.isUnreachable(error), let last = kept(target) else { throw error }
            return last
        }
    }
}

/// What Manta said back, shown over the screen the words were spoken on.
struct TalkAnswer: Identifiable, Equatable {
    var id: String { messageID }
    let sessionId: String
    let messageID: String
    let words: String
}

struct TalkDock: View {
    let target: TalkTarget
    /// The question whose "Say something else" was pressed.
    @Binding var cardVoice: Decision?
    let model: HomeModel?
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
    /// The session ids this bar's recordings have been given.
    @State private var sessions: Set<String> = []
    /// The message on its way, to show its reply once it has gone.
    @State private var sending: TalkAnswer?
    @State private var answer: TalkAnswer?
    /// The question each spoken answer is for.
    @State private var answering: [String: Decision] = [:]

    private let api = MantaAPIClient.live()

    private var tokens: Tokens { Tokens.scheme(colorScheme) }
    /// Names the box too: a take not yet given a conversation is never sent to another box.
    private var prefix: String { "talk:\(KeychainCredentialStore.shared.boxId ?? ""):\(target.key):" }
    private static let answerPrefix = "answer:"

    private var waiting: [VoiceRecording] {
        outbox.recordings.filter {
            $0.state == .waiting && ($0.sessionId.hasPrefix(prefix) || sessions.contains($0.sessionId) || answering[$0.id] != nil)
        }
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
            } else {
                bar
            }
        }
    }

    private var recordingDock: some View {
        stack
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
        .modifier(VoiceFeedback(recorder: recorder))
        .modifier(VoiceKeeping(recorder: recorder, outbox: outbox, sessionId: recorder.sessionId,
                               onCapped: take, onError: { error = $0 }))
    }

    var body: some View {
        recordingDock
        .task { await setUp() }
        .onDisappear { for session in sessions { sender.unwatch(session) } }
        .onChange(of: cardVoice?.key) { _, key in
            guard key != nil else { return }
            if let cardVoice { startHandsFree(session: Self.answerPrefix + cardVoice.key) }
        }
        .onChange(of: recorder.phase) { _, phase in
            if phase == .idle { cardVoice = nil }
        }
        .onChange(of: sender.sentCount) { _, _ in
            if let sent = sending, !outbox.recordings.contains(where: { $0.messageID == sent.messageID }) {
                sending = nil
                answer = sent
            }
        }
        .onChange(of: outbox.recordings) { _, _ in noteSending() }
        .onChange(of: model?.offline) { _, offline in
            if offline == false { retryUnsent() }
        }
        .onChange(of: model?.decisions) { _, _ in adoptAnswers() }
        .sheet(item: $answer) { sent in
            TalkAnswerSheet(
                sent: sent, tokens: tokens,
                onReply: {
                    answer = nil
                    startHandsFree(session: prefix + UUID().uuidString)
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
                        Text(target.placeholder)
                            .font(.manta(size: Metrics.type.body))
                            .foregroundColor(tokens.tx3)
                            .multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                VoiceMicButton(recorder: recorder, available: micAvailable, translation: $translation,
                               tokens: tokens, onStart: start, onTake: take)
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
        if recording.isHeard {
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
                    drop(id)
                    onOpenConversation(target)
                })
        } else {
            VoiceNotePendingRow(
                peaks: recording.peaks, durationMs: recording.durationMs,
                error: recording.error != nil && model?.offline == true
                    ? "It sends by itself when your box answers." : recording.error,
                tokens: tokens,
                onRetry: recording.error != nil ? { retry(id) } : nil,
                onDiscard: recording.messageID == nil ? { drop(id) } : nil)
        }
    }

    // MARK: - Recording

    private func setUp() async {
        if let kept = TalkConversations.kept(target) { sessions.insert(kept) }
        for session in sessions { sender.watch(session) }
        // What an earlier run of the app kept for this bar: a take still paused, and one not yet sent.
        if let draft = outbox.recordings.first(where: {
            $0.state == .draft && ($0.sessionId.hasPrefix(prefix) || (model != nil && $0.sessionId.hasPrefix(Self.answerPrefix)))
        }) {
            recorder.sessionId = draft.sessionId
            recorder.restore(draft)
        }
        retryUnsent()
        adoptAnswers()
        do {
            let config = try await api.configGet()
            micAvailable = !(ChatJSON.string(config?["groqApiKey"]) ?? "").isEmpty
        } catch {
            micAvailable = false
        }
    }

    /// Takes that have no conversation yet (the box was away).
    private func retryUnsent() {
        for recording in outbox.recordings where recording.state == .waiting && recording.sessionId.hasPrefix(prefix) {
            retry(recording.id)
        }
    }

    /// A spoken answer an earlier visit didn't finish goes back to its question.
    private func adoptAnswers() {
        for recording in outbox.recordings where recording.state == .waiting && answering[recording.id] == nil
            && recording.sessionId.hasPrefix(Self.answerPrefix) {
            let key = String(recording.sessionId.dropFirst(Self.answerPrefix.count))
            guard let decision = model?.decisions.first(where: { $0.key == key }) else { continue }
            answering[recording.id] = decision
            if recording.words == nil { transcribeAnswer(recording.id) }
        }
    }

    private func start() {
        guard !recorder.isRecording, !starting else { return }
        starting = true
        error = nil
        Task {
            let granted = await recorder.requestPermission()
            starting = false
            guard granted else {
                error = "Microphone permission is required"
                return
            }
            recorder.sessionId = prefix + UUID().uuidString
            recorder.start()
        }
    }

    /// Recording with no finger on the mic ("Say something else", Reply): the hands-free bar straight away.
    private func startHandsFree(session: String) {
        guard !recorder.isRecording else { return }
        error = nil
        Task {
            guard await recorder.requestPermission() else {
                error = "Microphone permission is required"
                cardVoice = nil
                return
            }
            recorder.sessionId = session
            recorder.start()
            recorder.lockTake()
        }
    }

    private func take(_ id: String) {
        guard let recording = outbox.recording(id) else { return }
        if recording.sessionId.hasPrefix(Self.answerPrefix) {
            let key = String(recording.sessionId.dropFirst(Self.answerPrefix.count))
            guard let decision = model?.decisions.first(where: { $0.key == key }) else {
                error = "That question is already settled."
                drop(id)
                return
            }
            answering[id] = decision
            transcribeAnswer(id)
        } else {
            deliver(id)
        }
    }

    private func retry(_ id: String) {
        if answering[id] != nil {
            outbox.unstick(id)
            outbox.update(id) { $0.unheard = nil }
            transcribeAnswer(id)
        } else if outbox.recording(id)?.sessionId.hasPrefix(prefix) == true {
            deliver(id)
        } else {
            Task { error = await sender.retry(id) }
        }
    }

    /// Give a finished take its conversation, then send it as the composer does.
    private func deliver(_ id: String) {
        guard let placeholder = outbox.recording(id)?.sessionId else { return }
        Task {
            do {
                let session = try await TalkConversations.sessionId(target, api: api)
                if !sessions.contains(session) {
                    sessions.insert(session)
                    sender.watch(session)
                }
                outbox.update(id) { $0.sessionId = session }
                sender.take(id, model: nil, agent: nil, attachments: [])
                error = await sender.process(id)
            } catch {
                outbox.update(id) {
                    $0.sessionId = placeholder
                    $0.error = HomeErrors.words(error)
                }
            }
        }
    }

    private func send(_ id: String, words: String?) {
        if let decision = answering[id] {
            answerDecision(id, decision, words: words ?? outbox.recording(id)?.words ?? "")
        } else {
            Task { error = await sender.sendNow(id, words: words) }
        }
    }

    private func drop(_ id: String) {
        guard outbox.discard(id) else {
            error = "Couldn't delete the recording — try again"
            return
        }
        answering[id] = nil
    }

    private func noteSending() {
        for recording in waiting where answering[recording.id] == nil {
            if let messageID = recording.messageID, let words = recording.words {
                sending = TalkAnswer(sessionId: recording.sessionId, messageID: messageID, words: words)
            }
        }
    }

    // MARK: - A spoken answer

    private func transcribeAnswer(_ id: String) {
        Task {
            let client = api
            let transport = VoiceTransport.box(client)
            let transcriber = VoiceTransport(
                upload: { _, audio in try await client.voiceTranscribe(data: audio, mime: "audio/mp4") ?? "" },
                transcribe: transport.transcribe, join: transport.join, send: transport.send)
            switch await outbox.deliver(id, using: transcriber) {
            case .failed(let message): error = message
            case .transcript(let words):
                // The same moment to fix a wrong word as a message gets; with VoiceOver on it waits for a tap.
                if UIAccessibility.isVoiceOverRunning { return }
                try? await Task.sleep(for: .seconds(4))
                if let now = outbox.recording(id), now.needsTap != true, let decision = answering[id] {
                    answerDecision(id, decision, words: words)
                }
            case .noSpeech, .busy: break
            }
        }
    }

    private func answerDecision(_ id: String, _ decision: Decision, words: String) {
        guard let model, var reply = DecisionReply.of(decision, value: words, isChoice: false) else { return }
        reply.spoken = true
        let act: QuestionAct?
        switch decision.source {
        case .question(let question): act = question.act
        case .wait(let wait): act = wait.act
        }
        drop(id)
        if SpokenAnswer.needsTap(words, act: act, box: capabilities.current) {
            model.askTap(decision.key, words: words)
        } else {
            Task { await model.answer(decision, reply: reply, shown: words) }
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
        let api = MantaAPIClient.live()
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
