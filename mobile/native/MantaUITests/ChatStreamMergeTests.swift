import XCTest
@testable import MantaUI

// BET-668 — the single-writer stream merge. The chat screen has two writers
// for turn state (optimistic local mutations vs incoming stream frames). These
// tests pin the pure merge/lifecycle decisions and the store seams (seeding on
// open, optimistic-running protection, no stale replay on retirement) so a
// frame can never clobber an optimistic value. Network is mocked.

@MainActor
final class ChatStreamMergeTests: XCTestCase {

    // MARK: - Fixtures

    private func turnState(
        running: Bool = false,
        turnComplete: Bool = false,
        tail: String = "",
        tombstones: Set<String> = [],
        questions: [QuestionRequest] = []
    ) -> ChatStreamTurnState {
        ChatStreamTurnState(
            running: running,
            turnComplete: turnComplete,
            streamingTailID: tail,
            locallyAnsweredQuestionIDs: tombstones,
            questions: questions
        )
    }

    // MARK: - Tail identity: once per turn, reset only on the frame's turnComplete

    /// The `turnComplete` EDGE carried by the frame is the only thing that
    /// resets the tail id.
    func testTurnCompleteResetsTailID() {
        let state = turnState(tail: "tail")
        let result = ChatStreamMerge.applying(frameTurnComplete: true, frameStartedRunning: false, to: state)
        XCTAssertEqual(result.streamingTailID, "")
    }

    /// A STALE `turnComplete == true` left over from a previous turn clears
    /// when a new turn starts running.
    func testRunningStartClearsStaleComplete() {
        let state = turnState(turnComplete: true, tail: "")
        let result = ChatStreamMerge.applying(frameTurnComplete: nil, frameStartedRunning: true, to: state)
        XCTAssertFalse(result.turnComplete, "a running frame starts a turn, clearing the completion flag")
    }

    /// A frame that carries neither a completion edge nor a turn start (e.g. a
    /// context/flush frame, or a retirement republish) leaves the tail alone —
    /// it carries no opinion.
    func testNonCarryingFrameClobbersNeitherTurnCompleteNorTail() {
        let state = turnState(turnComplete: false, tail: "tail")
        let result = ChatStreamMerge.applying(frameTurnComplete: nil, frameStartedRunning: false, to: state)
        XCTAssertEqual(result.turnComplete, false)
        XCTAssertEqual(result.streamingTailID, "tail")
    }

    // MARK: - Failed send

    /// The pure rollback clears running + the tail and leaves the question
    /// tombstones untouched.
    func testAfterSendFailureRollsBackRunningAndPreservesState() {
        let state = turnState(running: true, tail: "tail", tombstones: ["x"], questions: [])
        let rolled = ChatStreamMerge.afterSendFailure(to: state)
        XCTAssertFalse(rolled.running)
        XCTAssertEqual(rolled.streamingTailID, "")
        XCTAssertEqual(rolled.locallyAnsweredQuestionIDs, Set(["x"]))
    }

    // MARK: - Store seams (integration over a fake stream)

    /// Block 1: opening a session that is already running must show the working
    /// indicator. The accumulated snapshot's `running` is seeded even though the
    /// most recent frame (a flush) carried no running field.
    func testOpeningMidTurnSessionSeedsRunningFromSnapshot() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        // A later non-running frame must NOT erase the seeded running.
        stream.inject(#"{"kind":"stream","sub":"flush","sessionId":"ses","payload":{"messageID":"m","partID":"p","field":"text","text":"hi"}}"#)

        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        XCTAssertTrue(store.running, "opening a mid-turn session must show its working indicator")
        XCTAssertFalse(store.streamingTailID.isEmpty,
                       "opening a mid-turn session must have a stable tail id")

        // The tail id must be STABLE across later frames, so the streaming row
        // is never replaced mid-turn (seeding, not a per-edge re-mint).
        let minted = store.streamingTailID
        stream.inject(#"{"kind":"stream","sub":"flush","sessionId":"ses","payload":{"messageID":"m2","partID":"p2","field":"text","text":"more"}}"#)
        await Task.yield()
        XCTAssertEqual(store.streamingTailID, minted,
                       "a running turn's tail id must not change across frames")
    }

    /// Block 1: opening a session with a question already waiting must show the
    /// card — questions are seeded from the accumulated snapshot.
    func testOpeningSessionSeedsPendingQuestion() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        stream.inject(#"{"kind":"stream","sub":"questions","sessionId":"ses","payload":{"questions":[{"id":"q1","sessionID":"ses","questions":[]}]}}"#)

        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        XCTAssertEqual(store.questions.map(\.id), ["q1"], "a pending question must show on open")
    }

    /// The box sends a question it holds in the old form too: with its side chat card shown, only that card asks it.
    func testAQuestionWithACardIsNotDrawnASecondTime() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        stream.inject(#"{"kind":"stream","sub":"questions","sessionId":"ses","payload":{"questions":[{"id":"sq_1","sessionID":"","questions":[]}]}}"#)
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        XCTAssertTrue(store.hasBlockingCard, "without a card the old form is the only way to answer")
        store.updateCardQuestions(["sq_1"])
        XCTAssertFalse(store.hasBlockingCard)
        store.updateCardQuestions([])
        XCTAssertTrue(store.hasBlockingCard)
    }

    /// The optimistic `running = true` `send()` set must NOT be clobbered by an
    /// unrelated frame while the box hasn't yet confirmed running. Once the box
    /// reports running, the snapshot is authoritative; a real turnComplete
    /// stops it.
    func testOptimisticRunningSurvivesUnrelatedFrameUntilBoxConfirms() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.succeedingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        await store.send(text: "hello", attachments: [], model: nil)
        XCTAssertTrue(store.running, "a send reports running optimistically")

        // Unrelated context frame while the box hasn't confirmed → keep running.
        stream.inject(#"{"kind":"stream","sub":"context","sessionId":"ses","payload":{"freshInput":0,"cacheRead":0,"cacheWrite":0,"totalInput":0,"pct":0,"segments":[]}}"#)
        await Task.yield()
        XCTAssertTrue(store.running, "an unrelated frame must not clobber the optimistic running")

        // Box confirms running → still running.
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        XCTAssertTrue(store.running)

        // Genuine completion stops it.
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":true,"running":false}}"#)
        await Task.yield()
        XCTAssertFalse(store.running)
    }

    /// BET-922: a send whose acknowledging frame was missed can leave the
    /// optimistic `running = true` lit forever. The box's authoritative
    /// `runningSet` (replayed on every reconnect) must supersede it: once the
    /// set has spoken, the accumulated snapshot is authoritative even if it
    /// says idle.
    func testRunningSetSupersedesOptimisticRunning() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.succeedingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        // Establish snapshot state for the session (running stays nil) so the
        // running-set apply reaches the running merge rather than the
        // no-state early return.
        stream.inject(#"{"kind":"stream","sub":"context","sessionId":"ses","payload":{"freshInput":0,"cacheRead":0,"cacheWrite":0,"totalInput":0,"pct":0,"segments":[]}}"#)
        await Task.yield()

        await store.send(text: "hello", attachments: [], model: nil)
        XCTAssertTrue(store.running, "a send reports running optimistically")

        // The box reconnects and states the authoritative running set: this
        // session is NOT in it. The optimistic flag must yield, so the working
        // row is NOT left lit forever even though no 'running' frame arrived.
        stream.inject(#"{"kind":"runningSet","payload":{"sessions":[]}}"#)
        await Task.yield()
        XCTAssertFalse(store.running, "an authoritative running set supersedes the optimistic flag")
    }

    /// Block 2: a local transcript-refetch republish (retireCoveredStreamText)
    /// must NOT replay the previous frame's fields over an optimistic send — the
    /// freshly-minted tail and optimistic running survive it.
    func testRetirementRepublishDoesNotReplayStaleDelta() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        // A completed turn sits at the snapshot surface: some streamed text
        // (a chunk) then a turnComplete (running false, complete true).
        stream.inject(#"{"kind":"stream","sub":"flush","sessionId":"ses","payload":{"messageID":"m1","partID":"p1","field":"text","text":"hi"}}"#)
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":true,"running":false}}"#)

        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.succeedingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        XCTAssertFalse(store.running)
        XCTAssertEqual(store.streamingTailID, "")

        // User sends the next message before the refetch lands.
        await store.send(text: "next", attachments: [], model: nil)
        XCTAssertTrue(store.running)
        let mintedTail = store.streamingTailID
        XCTAssertFalse(mintedTail.isEmpty, "send() mints the streaming tail")

        // The refetch's own republish (which retires the covered chunk) must
        // not replay the stale turnComplete over the optimistic send.
        eventStore.retireCoveredStreamText(sessionId: "ses", covered: ["m1"])
        await Task.yield()
        XCTAssertTrue(store.running, "a retire republish must not clobber optimistic running")
        XCTAssertEqual(store.streamingTailID, mintedTail,
                       "a retire republish must not reset the freshly-minted tail")
    }

    /// A failed send removes the optimistic user bubble so the message isn't
    /// shown twice (restored input + transcript).
    func testFailedSendResetsRunningAndRemovesBubble() async {
        let api = MantaAPIClient(
            serverURL: URL(string: "https://127.0.0.1")!,
            tokenProvider: { nil },
            session: Self.failingSession()
        )
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: MantaEventStore(stream: TestStreamControl(), tokenProvider: { nil }, serverProvider: { nil }),
            api: api, mutationPolicy: .allowed
        )
        await store.send(text: "hello", attachments: [], model: nil)
        XCTAssertFalse(store.running, "a failed send must stop the running state (no forever-spinner)")

        let userBlocks = store.transcript.filter {
            if case .user(_, _) = $0 { return true }
            return false
        }
        XCTAssertEqual(userBlocks.count, 0, "a failed send must not leave the message in the transcript")
        XCTAssertEqual(store.pendingPrompts.filter { $0.state == .uncertain }.count, 1,
                       "no verdict from the box: a \"may have been sent\" row with tap-to-retry")
    }

    // MARK: - Permissions routing (BET-715)

    // BET-669's original concern — a 2.5s permission poll timer leaking or
    // piling up across subagent drill-in (`start() → stop() → start()`) — is
    // MOOT: the poll is gone (BET-715). Permissions now ride the interpreted
    // stream as `sub: "permissions"` frames, so this section pins the frame
    // → `store.permissions` routing instead of timer lifecycle.

    func testPermissionsFramePopulatesAndClears() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        stream.inject(#"{"kind":"stream","sub":"permissions","sessionId":"ses","payload":{"permissions":[{"id":"perm_1","sessionID":"ses","permission":"Bash","patterns":["~/secrets.json"]}]}}"#)

        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        XCTAssertEqual(store.permissions.map(\.id), ["perm_1"],
                       "a permissions frame must surface the pending permission")

        // A replied-removal frame clears it.
        stream.inject(#"{"kind":"stream","sub":"permissions","sessionId":"ses","payload":{"permissions":[]}}"#)
        await Task.yield()
        XCTAssertEqual(store.permissions, [], "a replied/removed permission must clear on the stream frame")
    }

    /// The accumulated snapshot only republishes on a genuine `permissions`
    /// frame. A frame of any other sub (running, todos, ...) must not
    /// reapply the sticky snapshot — otherwise it would clobber whatever
    /// `refreshPermissions()` (seed/resync) just wrote, or resurrect a
    /// permission that was just cleared, before the box's own frame lands.
    func testNonPermissionsFrameDoesNotResurrectClearedPermission() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        stream.inject(#"{"kind":"stream","sub":"permissions","sessionId":"ses","payload":{"permissions":[{"id":"perm_1","sessionID":"ses","permission":"Bash","patterns":["~/secrets.json"]}]}}"#)

        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        XCTAssertEqual(store.permissions.map(\.id), ["perm_1"])

        // The accumulated snapshot still carries perm_1 (no permissions frame
        // has cleared it yet), but a reconnect just resynced the truth to
        // empty via refreshPermissions().
        await store.refreshPermissions()
        XCTAssertEqual(store.permissions, [], "refreshPermissions must win immediately after resync")

        // An unrelated frame (e.g. `running`) must not reapply the stale
        // snapshot over the resync.
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        XCTAssertEqual(store.permissions, [],
                       "a non-permissions frame must not resurrect a permission cleared by resync")
    }

    /// A permissions frame followed immediately by an unrelated frame for the
    /// SAME session must not lose the permission. `lastStreamFrame` is a
    /// single mutable slot read one run-loop turn later than the frame that
    /// set it (the sink is `receive(on: .main)`), so a following frame can
    /// overwrite that slot before the deferred sink observes it. Gating the
    /// apply on the stamp (the cycle-1 fix) fails this case — the permissions
    /// frame is silently dropped and the card never renders. Edge-triggering
    /// on the payload VALUE instead is immune to this ordering.
    func testPermissionsFrameSurvivesImmediatelyFollowingFrame() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        stream.inject(#"{"kind":"stream","sub":"permissions","sessionId":"ses","payload":{"permissions":[{"id":"perm_1","sessionID":"ses","permission":"Bash","patterns":["~/secrets.json"]}]}}"#)
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()

        XCTAssertEqual(store.permissions.map(\.id), ["perm_1"],
                       "a permissions frame must not be lost when a following frame for the same session arrives before the deferred sink runs")
    }

    /// start() twice must not double the one-time work: one transcript fetch,
    /// even when the loading branch fires twice in a row.
    func testStartTwiceCreatesOneFetch() async {
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: MantaEventStore(stream: TestStreamControl(), tokenProvider: { nil }, serverProvider: { nil }),
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        store.start()
        store.start()
        for _ in 0..<5 { await Task.yield() }
        XCTAssertEqual(store.transcriptFetchCount, 1,
                       "start() twice must not double-fetch the transcript")
    }

    // MARK: - Mid-turn send queue / drain-on-idle (BET-717)

    /// A send while a turn runs must NOT reach opencode (that would implicitly
    /// abort the in-flight turn). It is accepted and queued, and no prompt is
    /// POSTed.
    func testSendWhileRunningQueuesWithoutPosting() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.recordingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        // A turn is in flight.
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        XCTAssertTrue(store.running)

        await store.send(text: "queued", attachments: [], model: nil)
        XCTAssertEqual(store.pendingPrompts.filter { $0.state == .waiting }.count, 1,
                       "a mid-turn send is accepted and queued, not rejected")
        XCTAssertEqual(RecordingPromptURLProtocol.sentTexts, [],
                       "no prompt may be POSTed while a turn runs")
    }

    /// The stream fold (`running` flips false on the turnComplete edge) drains
    /// exactly one queued prompt: queue empties, the prompt is POSTed once, and
    /// the drain's own send sets running optimistically.
    func testQueuedPromptSendsOnceOnIdleEdge() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.recordingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        await store.send(text: "q1", attachments: [], model: nil)
        XCTAssertEqual(store.pendingPrompts.filter { $0.state == .waiting }.count, 1)
        XCTAssertEqual(RecordingPromptURLProtocol.sentTexts, [])

        // Turn finishes → idle edge drains exactly one.
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":true,"running":false}}"#)
        await waitUntil { RecordingPromptURLProtocol.sentTexts == ["q1"] }

        XCTAssertEqual(store.pendingPrompts.count, 0, "the outbox must empty after the idle drain")
        XCTAssertEqual(RecordingPromptURLProtocol.sentTexts, ["q1"],
                       "the queued prompt must be sent exactly once on idle")
        XCTAssertTrue(store.running, "the drained send sets running optimistically")
    }

    /// Two queued prompts drain strictly FIFO: the first idle edge sends only
    /// the first; the second idle edge sends the second.
    func testTwoQueuedPromptsDrainFIFOOnePerIdleEdge() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.recordingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        await store.send(text: "q1", attachments: [], model: nil)
        await store.send(text: "q2", attachments: [], model: nil)
        XCTAssertEqual(store.pendingPrompts.filter { $0.state == .waiting }.count, 2)

        // First idle edge → only q1.
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":true,"running":false}}"#)
        await waitUntil { RecordingPromptURLProtocol.sentTexts == ["q1"] }
        XCTAssertEqual(RecordingPromptURLProtocol.sentTexts, ["q1"],
                       "the first idle edge must send only the FIRST queued prompt")
        XCTAssertEqual(store.pendingPrompts.filter { $0.state == .waiting }.count, 1)

        // Drain's send is running; box confirms, then that turn finishes →
        // second drains.
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":true,"running":false}}"#)
        await waitUntil { RecordingPromptURLProtocol.sentTexts == ["q1", "q2"] }
        XCTAssertEqual(RecordingPromptURLProtocol.sentTexts, ["q1", "q2"],
                       "the second idle edge must send the second queued prompt (FIFO)")
        XCTAssertEqual(store.pendingPrompts.count, 0)
    }

    /// Leaving the session must NOT discard an outstanding prompt: the outbox
    /// is durable (BET-1263), so `stop()` preserves it and a later `load()`
    /// re-hydrates it. The old "clear the queue on leave" behaviour was
    /// precisely the silent-loss bug this ticket removes.
    func testStopPreservesPendingPrompts() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.recordingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        await store.send(text: "q1", attachments: [], model: nil)
        XCTAssertEqual(store.pendingPrompts.filter { $0.state == .waiting }.count, 1)

        store.stop()
        XCTAssertEqual(store.pendingPrompts.filter { $0.state == .waiting }.count, 1,
                       "leaving the session must NOT clear the durable outbox")
    }

    // MARK: - Once-per-turn completion signal (BET-752 task 5)

    /// A multi-MESSAGE turn emits one `turnComplete` frame per `message.updated`,
    /// so the raw edge flaps several times — but the store must surface exactly
    /// ONE completion haptic signal per TURN.
    @MainActor
    func testOneMultiMessageTurnEmitsOneCompletion() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.succeedingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        // A genuine user turn starts via `send()` (re-arms the once-per-turn
        // latch).
        await store.send(text: "hello", attachments: [], model: nil)

        // Message A streams and completes.
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        stream.inject(#"{"kind":"stream","sub":"flush","sessionId":"ses","payload":{"messageID":"m1","partID":"p1","field":"text","text":"first "}}"#)
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":true,"running":false}}"#)
        await Task.yield()
        XCTAssertEqual(store.turnCompletionCount, 1, "the first message completion of a turn must count once")

        // Message B — a SECOND completion edge of the SAME turn must not count
        // again (this is the double-fire being fixed).
        stream.inject(#"{"kind":"stream","sub":"flush","sessionId":"ses","payload":{"messageID":"m2","partID":"p2","field":"text","text":"second"}}"#)
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":false,"running":true}}"#)
        await Task.yield()
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":true,"running":false}}"#)
        await Task.yield()
        XCTAssertEqual(store.turnCompletionCount, 1,
                       "a second message completion of the SAME turn must not emit another haptic")

        // A NEW user turn re-arms and counts its own completion once.
        await store.send(text: "again", attachments: [], model: nil)
        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":true,"running":false}}"#)
        await Task.yield()
        XCTAssertEqual(store.turnCompletionCount, 2, "a new user turn must count exactly one completion")
    }

    /// A session opened MID-turn (no `send()` on this device) still counts its
    /// first completion, because the latch starts armed.
    @MainActor
    func testTurnCompletionCountsFirstCompletionOnMidTurnOpen() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        await Task.yield()
        stream.inject(#"{"kind":"stream","sub":"flush","sessionId":"ses","payload":{"messageID":"m1","partID":"p1","field":"text","text":"hi"}}"#)
        stream.inject(#"{"kind":"stream","sub":"turnComplete","sessionId":"ses","payload":{"complete":true,"running":false}}"#)
        await Task.yield()

        XCTAssertEqual(store.turnCompletionCount, 1, "mid-turn open must count the in-flight turn's completion")
    }

    // MARK: - Live tools (BET-753)

    /// The tool parts across every activity run in the rendered blocks, in order,
    /// for asserting the live-tool merge (BET-823, spec §1). A reply that isn't
    /// running holds its runs in its steps line.
    private static func activityParts(in blocks: [TranscriptBlock]) -> [OpencodePart] {
        blocks.flatMap { block -> [OpencodePart] in
            switch block {
            case .activity(let run): return run.parts
            case .replySteps(let reply): return reply.runs.flatMap(\.parts)
            default: return []
            }
        }
    }

    /// A `toolRuns` frame the way the box sends it: the ordered layout, the run values and the calls (WS11 D11). One run `run`
    /// holding the given (id, tool, status, label) calls.
    private static func toolRunsFrame(
        run: String, calls: [(id: String, tool: String, status: String, label: String)], closed: Bool = false, label: String = "x"
    ) -> String {
        let live = calls.contains { $0.status != "completed" && $0.status != "error" }
        let parts = calls.map {
            #"{"id":"\#($0.id)","callID":"\#($0.id)","messageID":"m","runId":"\#(run)","tool":"\#($0.tool)","status":"\#($0.status)","activity":{"kind":"other","status":"\#($0.status)","label":"\#($0.label)","target":"","counted":true}}"#
        }.joined(separator: ",")
        let tone = live ? "running" : (calls.contains { $0.status == "error" } ? "warn" : "ok")
        return #"{"kind":"stream","sub":"toolRuns","sessionId":"ses","payload":{"epoch":"E1","full":true,"gen":1,"layout":[{"kind":"run","id":"\#(run)","segmentId":"\#(run)"}],"runs":[{"id":"\#(run)","ownerMessageId":"m","rev":{"epoch":"E1","gen":1,"seq":1},"label":"\#(label)","calls":\#(calls.count),"failed":0,"tone":"\#(tone)"}],"closed":[\#(closed ? "\"\(run)\"" : "")],"parts":[\#(parts)]}}"#
    }

    /// A `toolRuns` frame surfaces the live tool as a call inside a run in the
    /// transcript, not as a pinned overlay above the composer. (Changed from the
    /// step-row expectation: tool calls are now runs — spec §1.)
    func testToolRunsFrameMergesLiveToolIntoTranscript() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        stream.inject(Self.toolRunsFrame(run: "toolu_1", calls: [("toolu_1", "bash", "running", "Run: npm test")], label: "Run: npm test"))

        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        let parts = Self.activityParts(in: store.blocks)
        XCTAssertEqual(parts.count, 1, "the live tool renders as a call in a run in the transcript")
        XCTAssertEqual(parts[0].id, "toolu_1", "the live call keeps the tool part id so the canonical call replaces it in place")
        XCTAssertEqual(TranscriptPartView.of(parts[0])?.activity?.label, "Run: npm test", "the wording is the box's")
        XCTAssertEqual(ToolActivity.status(of: parts[0]), .running)
    }

    /// While a turn RUNS, the run at the tail is not a row: the working line
    /// draws it (spec §1.1).
    func testTrailingRunIsWithheldFromRowsWhileTurnRuns() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        stream.inject(#"{"kind":"stream","sub":"running","sessionId":"ses","payload":{"running":true}}"#)
        stream.inject(Self.toolRunsFrame(run: "toolu_1", calls: [("toolu_1", "read", "running", "Reading a.ts")]))
        await Task.yield()

        XCTAssertEqual(store.trailingRun?.id, "toolu_1", "the live run is the trailing run of the working line")
        XCTAssertTrue(Self.activityParts(in: store.blocks).isEmpty,
                      "a trailing run must not also be a transcript row")
        XCTAssertEqual(store.activityRun(id: "toolu_1")?.parts.count, 1,
                       "the Activity sheet can still find the trailing run by id")
    }

    /// A chat store created AFTER the connection's snapshot reads the epoch the event store holds: the run values the
    /// frames carried (judged against that epoch) are the ones its working line draws — not the neutral fallback.
    func testAChatStoreCreatedAfterTheSnapshotReadsTheStoredEpoch() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        stream.onState?(.connected)
        stream.inject(#"{"kind":"runningSet","payload":{"sessions":[{"sessionId":"ses","since":1700000000000,"type":"busy"}],"epoch":"E1"}}"#)
        stream.inject(Self.toolRunsFrame(run: "toolu_1", calls: [("toolu_1", "read", "running", "Reading a.ts")], label: "Reading a.ts"))
        XCTAssertEqual(eventStore.connectionEpoch, "E1")

        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        XCTAssertEqual(store.trailingRun?.view.label, "Reading a.ts", "the box's value, merged under the stored epoch")
        XCTAssertFalse(store.trailingRun?.isFallback ?? true)
    }

    /// Appended `toolOutput` deltas for the same `idx` concatenate onto the live
    /// call's tail in order; a new `idx` starts a fresh tail.
    func testToolOutputTailConcatenatesOnLiveCall() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        stream.inject(Self.toolRunsFrame(run: "toolu_1", calls: [("toolu_1", "bash", "running", "Run"), ("toolu_2", "read", "running", "Read")]))
        stream.inject(#"{"kind":"stream","sub":"toolStarted","sessionId":"ses","payload":{"sessionId":"ses","idx":"toolu_1","toolName":"bash","status":"running"}}"#)
        stream.inject(#"{"kind":"stream","sub":"toolOutput","sessionId":"ses","payload":{"sessionId":"ses","idx":"toolu_1","text":"one\n"}}"#)
        stream.inject(#"{"kind":"stream","sub":"toolOutput","sessionId":"ses","payload":{"sessionId":"ses","idx":"toolu_1","text":"two\n"}}"#)
        stream.inject(#"{"kind":"stream","sub":"toolStarted","sessionId":"ses","payload":{"sessionId":"ses","idx":"toolu_2","toolName":"read","status":"running"}}"#)
        stream.inject(#"{"kind":"stream","sub":"toolOutput","sessionId":"ses","payload":{"sessionId":"ses","idx":"toolu_2","text":"file.txt"}}"#)
        await Task.yield()

        let parts = Self.activityParts(in: store.blocks)
        XCTAssertEqual(parts.map(\.id), ["toolu_1", "toolu_2"], "live calls render in start order")
        XCTAssertEqual(ToolActivity.detail(of: parts[0]).output, "one\ntwo\n", "deltas for the same idx concatenate in order")
        XCTAssertEqual(ToolActivity.detail(of: parts[1]).output, "file.txt", "a new idx starts a fresh tail")
    }

    /// An ended call stays in the run (the box's ledger says it failed); the event store
    /// retains the outcome (`ok:false`/`truncated`) for the canonical refetch.
    func testToolEndedKeepsTheCallInTheRunAndRetainsOutcome() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()

        stream.inject(#"{"kind":"stream","sub":"toolStarted","sessionId":"ses","payload":{"sessionId":"ses","idx":"toolu_1","toolName":"bash","status":"running"}}"#)
        stream.inject(#"{"kind":"stream","sub":"toolOutput","sessionId":"ses","payload":{"sessionId":"ses","idx":"toolu_1","text":"boom\n"}}"#)
        stream.inject(Self.toolRunsFrame(run: "toolu_1", calls: [("toolu_1", "bash", "error", "Failed: x")]))
        stream.inject(#"{"kind":"stream","sub":"toolEnded","sessionId":"ses","payload":{"sessionId":"ses","idx":"toolu_1","ok":false,"truncated":true}}"#)
        await Task.yield()

        // An ended call stays in this turn's run (the canonical transcript is not
        // refetched mid-turn), now reading failed.
        let parts = Self.activityParts(in: store.blocks)
        XCTAssertEqual(parts.map(\.id), ["toolu_1"], "an ended tool stays in the run until the canonical refetch")
        XCTAssertEqual(parts.first.map { ToolActivity.status(of: $0) }, .error)
        let reflected = eventStore.sessionStates["ses"]?.tools["toolu_1"]
        XCTAssertEqual(reflected?.ended, true, "the outcome is reflected on the retained record")
        XCTAssertEqual(reflected?.ok, false)
        XCTAssertEqual(reflected?.truncated, true)
    }

    // MARK: - Todo card in the transcript (spec §6)

    private static let allDoneTodos = #"{"kind":"stream","sub":"todos","sessionId":"ses-todo","payload":{"active":[{"content":"a","status":"completed"},{"content":"b","status":"cancelled"}],"visible":{"visible":[{"content":"a","status":"completed"},{"content":"b","status":"cancelled"}],"hiddenPending":0,"hiddenDone":0},"allTerminal":true,"anyTerminal":true}}"#
    private static let moreTodos = #"{"kind":"stream","sub":"todos","sessionId":"ses-todo","payload":{"active":[{"content":"a","status":"completed"},{"content":"b","status":"cancelled"},{"content":"c","status":"pending"}],"visible":{"visible":[],"hiddenPending":0,"hiddenDone":0},"allTerminal":false,"anyTerminal":true}}"#

    private func todoBlock(in blocks: [TranscriptBlock]) -> TodoCardContent? {
        for block in blocks {
            if case .todos(let content) = block { return content }
        }
        return nil
    }

    /// The todo card is a transcript row — the LAST one — not a composer overlay,
    /// and it is collapsed until tapped. Sending a prompt while every item is
    /// terminal hides it until the list changes (spec §6, matching the desktop).
    func testTodoCardIsTheLastRowAndDismissesOnSubmitWhenAllTerminal() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses-todo",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        stream.inject(Self.allDoneTodos)
        await Task.yield()

        guard case .todos(let content)? = store.blocks.last else {
            return XCTFail("the todo card must be the last block, got \(String(describing: store.blocks.last))")
        }
        XCTAssertEqual(content.items.count, 2)
        XCTAssertFalse(content.expanded, "collapsed until tapped")
        XCTAssertEqual(store.rows.last?.id, "todos", "a fixed row id")
        XCTAssertEqual(store.rows.filter { $0.id == "todos" }.count, 1, "present at most once")

        await store.send(text: "next", attachments: [], model: nil)
        XCTAssertNil(todoBlock(in: store.blocks), "a prompt sent while every item is terminal dismisses the card")

        stream.inject(Self.moreTodos)
        await Task.yield()
        XCTAssertEqual(todoBlock(in: store.blocks)?.items.count, 3, "the next todo update brings the card back")
    }

    /// A list that still has work in it is NOT dismissed by a prompt.
    func testTodoCardSurvivesASubmitWhileWorkRemains() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let store = ChatSessionStore(
            sessionId: "ses-todo",
            eventStore: eventStore,
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        stream.inject(Self.moreTodos)
        await Task.yield()
        await store.send(text: "next", attachments: [], model: nil)
        XCTAssertNotNil(todoBlock(in: store.blocks))
    }

    /// Expanding the card is remembered per session for the life of the app: a
    /// freshly built store for the same session starts expanded.
    @MainActor
    func testTodoCardExpansionIsRememberedPerSession() async {
        let stream = TestStreamControl()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        func makeStore() -> ChatSessionStore {
            ChatSessionStore(
                sessionId: "ses-todo-expansion",
                eventStore: eventStore,
                api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
            )
        }
        let first = makeStore()
        XCTAssertFalse(first.todosExpanded)
        first.toggleTodos()
        XCTAssertTrue(first.todosExpanded)
        XCTAssertTrue(makeStore().todosExpanded, "the choice outlives the store (and is not reset by running/idle)")
        first.toggleTodos()  // restore the process-wide singleton for other tests
        XCTAssertFalse(makeStore().todosExpanded)
    }

    // MARK: - Child busy state for task rows (spec §5)

    private func childState(_ id: String, running: Bool?) -> MantaSessionStreamState {
        var s = MantaSessionStreamState(sessionId: id)
        s.running = running
        return s
    }

    func testChildRunningSnapshotReadsOnlyTheKnownChildren() {
        let states = ["c1": childState("c1", running: true), "c2": childState("c2", running: false), "other": childState("other", running: true)]
        let snap = ChatSessionStore.childRunningSnapshot(known: ["c1", "c2", "c3"], states: states, authoritative: false)
        XCTAssertEqual(snap, ["c1": true, "c2": false], "an unseen child is unknown, not idle, until the box restates its running set")
    }

    /// Once the box has restated its authoritative running set, a child absent
    /// from it is not running — otherwise a background task started long ago
    /// (no job record, no frame ever seen) would read "running" for ever.
    func testAnUnseenChildIsIdleOnceTheRunningSetIsAuthoritative() {
        let snap = ChatSessionStore.childRunningSnapshot(known: ["c3"], states: [:], authoritative: true)
        XCTAssertEqual(snap, ["c3": false])
    }

    /// A child named by a live subagent frame with no state yet has just started:
    /// the running set was restated before it existed, so its absence says nothing.
    /// Only a child known solely from the canonical transcript reads idle.
    func testAnUnseenLiveChildIsUnknownButATranscriptOnlyChildIsIdle() {
        let snap = ChatSessionStore.childRunningSnapshot(
            known: ["live", "old"], states: [:], authoritative: true, liveSeen: ["live"])
        XCTAssertEqual(snap, ["old": false], "live-frame child with no state → unknown (absent); transcript-only → false")
        // A live child that DOES have state is read like any other.
        let withState = ChatSessionStore.childRunningSnapshot(
            known: ["live"], states: ["live": childState("live", running: true)], authoritative: true, liveSeen: ["live"])
        XCTAssertEqual(withState, ["live": true])
        let idle = ChatSessionStore.childRunningSnapshot(
            known: ["live"], states: ["live": childState("live", running: false)], authoritative: true, liveSeen: ["live"])
        XCTAssertEqual(idle, ["live": false])
    }

    // MARK: - Compact feedback (BET-747 task 1)

    /// A failed `compact()` surfaces the composer `actionHint` instead of being
    /// silent, so a blind compact never reads as success.
    @MainActor
    func testFailedCompactSurfacesActionHint() async {
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: MantaEventStore(stream: TestStreamControl(), tokenProvider: { nil }, serverProvider: { nil }),
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.failingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        store.compact()
        await waitUntil { store.actionHint == "Compact failed — check the connection" }
    }

    /// A successful `compact()` surfaces the freed-context hint (and refreshes
    /// state so the next context frame shows the new headroom).
    @MainActor
    func testSuccessfulCompactSurfacesFreedContextHint() async {
        let store = ChatSessionStore(
            sessionId: "ses",
            eventStore: MantaEventStore(stream: TestStreamControl(), tokenProvider: { nil }, serverProvider: { nil }),
            api: MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: Self.succeedingSession()), mutationPolicy: .allowed
        )
        await Task.yield()
        store.compact()
        await waitUntil { store.actionHint == "Compacted — context freed" }
    }

    // MARK: - Mock transport

    /// Poll the main actor until `condition` holds (or ~2s elapses). The drain
    /// send is fire-and-forget inside the store, so a test cannot await it
    /// directly; `Task.sleep` (unlike `Task.yield`) lets the URLSession
    /// delegate queue finish and resume the drain's continuation.
    private func waitUntil(
        _ condition: @escaping @MainActor () -> Bool,
        timeout: TimeInterval = 2.0
    ) async {
        let start = Date()
        while Date().timeIntervalSince(start) < timeout {
            if await MainActor.run(body: condition) { return }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
    }

    private static func recordingSession() -> URLSession {
        RecordingPromptURLProtocol.sentTexts = []
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RecordingPromptURLProtocol.self]
        return URLSession(configuration: config)
    }

    private static func failingSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FailingURLProtocol.self]
        return URLSession(configuration: config)
    }

    private static func succeedingSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SucceedingURLProtocol.self]
        return URLSession(configuration: config)
    }
}

/// URLSession protocol that fails every request with a connection error (an
/// unreachable box).
private final class FailingURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
    }
    override func stopLoading() {}
}

/// URLSession protocol that succeeds with an empty RPC result, so `send()`
/// reports success (as a reachable box would).
private final class SucceedingURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let data = Data(#"{"result":{}}"#.utf8)
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// URLSession protocol that succeeds like `SucceedingURLProtocol` but records
/// the `text` of every prompt body it serves, so a test can assert a send()
/// actually reached the box — or, while running, that it did NOT. Only
/// `opencode:prompt` carries a top-level `text` arg; transcript/misc RPCs
/// don't, so the ledger never counts those.
private final class RecordingPromptURLProtocol: URLProtocol {
    // Test-only ledger. Writes happen from the URLSession delegate queue inside
    // startLoading, reads from the @MainActor test; the awaits around each read
    // make the append visible. `nonisolated(unsafe)` because these are a test
    // seam, not real shared state.
    nonisolated(unsafe) fileprivate(set) static var sentTexts: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        if let body = Self.bodyData(of: request),
           let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
           let args = obj["args"] as? [Any],
           let first = args.first as? [String: Any],
           let text = first["text"] as? String {
            Self.sentTexts.append(text)
        }
        let data = Data(#"{"result":{}}"#.utf8)
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}

    /// URLSession moves an outgoing body from `httpBody` to `httpBodyStream`
    /// before a URLProtocol sees the request, so read whichever carries it.
    private static func bodyData(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data
    }
}

/// A stream control that never connects but can inject frames into the store,
/// so tests can drive `sessionStates` deterministically.
@MainActor
private final class TestStreamControl: MantaEventStreamControl {
    var onState: ((MantaConnectionState) -> Void)?
    var onMessage: ((String) -> Void)?
    var onReconnect: (() -> Void)?
    var onConfigError: ((Error) -> Void)?
    var hasConnectedOnce = false
    var currentState: MantaConnectionState = .idle

    func ensure() {}
    func markReconnectAndEnsure() {}
    func retryNow() {}
    func forceReconnect() {}
    func close(reason: String) {}

    func inject(_ text: String) { onMessage?(text) }
}

// MARK: - Per-frame carried facts (which turn-state fields the frame carried)

@MainActor
final class ChatStreamDeltaTests: XCTestCase {

    /// A frame aimed at a DIFFERENT session carries nothing for this one.
    func testForeignSessionCarriesNothing() {
        let c = ChatStreamDelta.carried(sessionIsTarget: false, sub: "running")
        XCTAssertFalse(c.running)
        XCTAssertFalse(c.turnComplete)
    }

    /// A non-carrying frame (e.g. `context`) carries no turn-state fields — even
    /// though the accumulated snapshot is sticky after turn 1.
    func testContextSubCarriesNothing() {
        let c = ChatStreamDelta.carried(sessionIsTarget: true, sub: "context")
        XCTAssertFalse(c.running)
        XCTAssertFalse(c.turnComplete)
    }

    /// A `running` frame carries a running value, not completion.
    func testRunningSubCarriesRunningOnly() {
        let c = ChatStreamDelta.carried(sessionIsTarget: true, sub: "running")
        XCTAssertTrue(c.running)
        XCTAssertFalse(c.turnComplete)
    }

    /// A `turnComplete` frame carries BOTH running and completion.
    func testTurnCompleteSubCarriesRunningAndCompletion() {
        let c = ChatStreamDelta.carried(sessionIsTarget: true, sub: "turnComplete")
        XCTAssertTrue(c.running)
        XCTAssertTrue(c.turnComplete)
    }
}

// MARK: - Overflow compact confirm gate (BET-747 task 1)

/// The overflow "Compact session" row must NOT reach the store on a blind tap:
/// `CompactConfirmGate` withholds the action until the confirm sheet's
/// destructive button is confirmed.
final class CompactConfirmGateTests: XCTestCase {

    /// A plain row tap (confirmed == false) yields false — a blind tap must not
    /// call the store, but arm the confirm sheet instead.
    func testCompactWithheldUntilConfirmation() {
        XCTAssertFalse(CompactConfirmGate.shouldProceed(confirmed: false),
                       "a blind tap must not compact — confirmation is required")
        XCTAssertTrue(CompactConfirmGate.shouldProceed(confirmed: true),
                      "a compact proceeds only after the confirm sheet's destructive action")
    }
}

// MARK: - Blocking-card tail ordering + question split (BET-1214)

final class TrailingCardsTests: XCTestCase {

    private func cardPermission(_ id: String) -> PermissionRequest {
        PermissionRequest(id: id, sessionID: "ses", permission: "Shell", patterns: nil, always: nil, metadata: nil, tool: nil)
    }

    private func cardQuestion(_ id: String) -> QuestionRequest {
        QuestionRequest(id: id, sessionID: "ses", questions: [], tool: nil, requestId: nil)
    }

    private func queued(_ text: String) -> PendingPrompt {
        PendingPrompt(id: UUID().uuidString, sessionId: "ses", text: text,
                      attachments: [], model: nil, mentions: nil, agent: nil, state: .waiting)
    }

    private func kind(_ block: TranscriptBlock) -> String {
        switch block {
        case .notice: return "notice"
        case .permission: return "permission"
        case .planExit: return "planExit"
        case .question: return "question"
        case .queuedPrompt: return "queuedPrompt"
        case .todos: return "todos"
        default: return "other"
        }
    }

    func testTrailingOrderIsNoticesThenPermissionThenPlanThenQuestionThenQueued() {
        let blocks = ChatSessionStore.trailingBlocks(
            sessionErrorText: "boom",
            truncation: StreamTruncationPayload(kind: "", label: "trunc", messageID: nil),
            running: false,
            permission: cardPermission("p"),
            planExitQuestion: cardQuestion("pe"),
            question: cardQuestion("q"),
            pendingPrompts: [queued("next")]
        )
        XCTAssertEqual(blocks.map(kind),
                       ["notice", "notice", "permission", "planExit", "question", "queuedPrompt"],
                       "tail order is fixed: notices → permission → planExit → question → queuedPrompts")
    }

    func testTruncationNoticeSuppressedWhileRunning() {
        let blocks = ChatSessionStore.trailingBlocks(
            sessionErrorText: nil,
            truncation: StreamTruncationPayload(kind: "", label: "trunc", messageID: nil),
            running: true,
            permission: nil, planExitQuestion: nil, question: nil, pendingPrompts: [])
        XCTAssertEqual(blocks.map(kind), [],
                       "a truncation notice must not render while the turn is still running")
    }

    func testOmittedCardsProduceNoBlocks() {
        let blocks = ChatSessionStore.trailingBlocks(
            sessionErrorText: nil, truncation: nil, running: false,
            permission: nil, planExitQuestion: nil, question: nil, pendingPrompts: [])
        XCTAssertEqual(blocks, [])
    }

    func testQueuedPromptsStayLastBehindEveryCard() {
        let blocks = ChatSessionStore.trailingBlocks(
            sessionErrorText: nil, truncation: nil, running: false,
            permission: cardPermission("p"), planExitQuestion: cardQuestion("pe"), question: cardQuestion("q"),
            pendingPrompts: [queued("a"), queued("b")])
        let kinds = blocks.map(kind)
        XCTAssertEqual(kinds.last, "queuedPrompt",
                       "queued prompts represent what happens next and must stay at the very end")
        XCTAssertEqual(kinds.filter { $0 == "queuedPrompt" }.count, 2)
    }

    // MARK: - Todo card is the last row (spec §6)

    private func todoContent(expanded: Bool = false) -> TodoCardContent {
        TodoCardContent(items: [StreamTodoItem(content: "ship it", status: "pending")], expanded: expanded)
    }

    func testTodoCardIsTheVeryLastRowAfterQueuedPrompts() {
        let blocks = ChatSessionStore.trailingBlocks(
            sessionErrorText: nil, truncation: nil, running: false,
            permission: cardPermission("p"), planExitQuestion: nil, question: nil,
            pendingPrompts: [queued("a"), queued("b")],
            todos: todoContent())
        XCTAssertEqual(blocks.map(kind), ["permission", "queuedPrompt", "queuedPrompt", "todos"],
                       "the todo card is the last row, after the queued prompts")
    }

    func testNoTodoContentProducesNoTodoRow() {
        let blocks = ChatSessionStore.trailingBlocks(
            sessionErrorText: nil, truncation: nil, running: false,
            permission: nil, planExitQuestion: nil, question: nil, pendingPrompts: [queued("a")])
        XCTAssertFalse(blocks.map(kind).contains("todos"))
    }

    /// Row identity (spec §7): the todo row has a FIXED id, so it is the same row
    /// whether collapsed or expanded, and a transcript holds at most one.
    func testTodoRowHasAFixedIDAndSurvivesUniqueRows() {
        let collapsed = TranscriptBlock.todos(todoContent(expanded: false))
        let expanded = TranscriptBlock.todos(todoContent(expanded: true))
        XCTAssertEqual(collapsed.stableScrollID, "todos")
        XCTAssertEqual(collapsed.stableScrollID, expanded.stableScrollID,
                       "expanding the card is an in-place update, not a remove + insert")
        let blocks: [TranscriptBlock] = [.prose("Done.", at: nil), .queuedPrompt(queued("a")), collapsed]
        let rows = uniqueTranscriptRows(blocks)
        XCTAssertEqual(Set(rows.map(\.id)).count, rows.count)
        XCTAssertEqual(rows.last?.id, "todos")
    }

    // MARK: - splitQuestions (plan card never coexists with generic question card)

    private func planExitQuestion(_ id: String, callID: String) -> QuestionRequest {
        QuestionRequest(id: id, sessionID: "ses", questions: [],
                        tool: PermissionTool(messageID: "m1", callID: callID), requestId: nil,
                        plan: PlanQuestionView(title: "Plan", text: "# Plan"))
    }

    func testSplitQuestionsPutsPlanExitApartFromGeneric() {
        let pe = planExitQuestion("pe", callID: "call-exit")
        let plain = cardQuestion("plain")
        let split = ChatSessionStore.splitQuestions([pe, plain])
        XCTAssertEqual(split.planExit?.id, "pe")
        XCTAssertEqual(split.generic?.id, "plain",
                       "the plan-exit and the generic question card must render different questions")
    }

    func testSplitQuestionsNeverReturnsTheSameQuestionAsBoth() {
        let pe = planExitQuestion("pe", callID: "call-exit")
        let split = ChatSessionStore.splitQuestions([pe])
        XCTAssertEqual(split.planExit?.id, "pe")
        XCTAssertNil(split.generic,
                     "a plan-exit question must never also surface as a generic question card")
    }

    func testAnOlderBoxSendsNoPlanSoAPlanExitQuestionIsAnOrdinaryQuestion() {
        // Same shape and callID, but the box (no `questions-plan-1`) never decorated it.
        let undecorated = QuestionRequest(id: "pe", sessionID: "ses", questions: [], tool: PermissionTool(messageID: "m1", callID: "call-exit"))
        let split = ChatSessionStore.splitQuestions([undecorated])
        XCTAssertNil(split.planExit)
        XCTAssertEqual(split.generic?.id, "pe", "its options still answer it")
    }

    func testSplitQuestionsOfAPlainQuestionHasNoPlanExit() {
        let plain = cardQuestion("plain")
        let split = ChatSessionStore.splitQuestions([plain])
        XCTAssertNil(split.planExit)
        XCTAssertEqual(split.generic?.id, "plain")
    }
}

// MARK: - Blocking-card arrival scroll trigger (BET-1214)

final class CardArrivalScrollTriggerTests: XCTestCase {

    func testScrollFiresOnceOnNoCardToCardTransition() {
        // absent → present: scroll, and re-arm (present = true).
        let edge = ChatSessionStore.shouldScrollForCardArrival(true, wasPresent: false)
        XCTAssertTrue(edge.scroll, "the no-card → card transition must auto-scroll")
        XCTAssertTrue(edge.present, "the guard re-arms once a card is present")
    }

    func testNoScrollOnPresentToPresentRebuilds() {
        let steady = ChatSessionStore.shouldScrollForCardArrival(true, wasPresent: true)
        XCTAssertFalse(steady.scroll, "a present→present rebuild must NOT re-scroll (once per transition, not per rebuild)")
        XCTAssertTrue(steady.present)
    }

    func testNoScrollWhenCardLeaves() {
        let leaving = ChatSessionStore.shouldScrollForCardArrival(false, wasPresent: true)
        XCTAssertFalse(leaving.scroll, "a card leaving must not scroll")
        XCTAssertFalse(leaving.present, "the guard disarms so the NEXT arrival re-arms")
    }

    func testCardReArrivalScrollsAgain() {
        // absent → present (scroll, arm) → absent (disarm) → present (scroll).
        let first = ChatSessionStore.shouldScrollForCardArrival(true, wasPresent: false)
        let leaving = ChatSessionStore.shouldScrollForCardArrival(false, wasPresent: first.present)
        let second = ChatSessionStore.shouldScrollForCardArrival(true, wasPresent: leaving.present)
        XCTAssertTrue(first.scroll, "first arrival scrolls")
        XCTAssertFalse(leaving.scroll)
        XCTAssertTrue(second.scroll, "a later re-arrival after a leave scrolls again")
    }
}
