import Combine
import XCTest
@testable import MantaUI

// BET-1326 — the pure widget logic: the live-window eviction decision, the
// reserved-box sizing, and the side-channel merge of widget refs into the
// transcript. Pure/derivable logic only, per the repo convention (no UI, no
// webview here — those live in MantaUI but are not unit-tested through).

final class WidgetLiveWindowTests: XCTestCase {

    // MARK: - Rule 1: cap at 2 (absolute, incl. tap-activated)

    func testCapAtTwoWhenNothingOnScreen() {
        var live = WidgetLiveWindow.resolve(existing: [], arriving: "a", onScreen: [])
        XCTAssertEqual(live, ["a"])
        live = WidgetLiveWindow.resolve(existing: live, arriving: "b", onScreen: [])
        XCTAssertEqual(live, ["a", "b"])
        // A third arrival evicts the OLDEST (a), keeping only the newest-2.
        live = WidgetLiveWindow.resolve(existing: live, arriving: "c", onScreen: [])
        XCTAssertEqual(live, ["b", "c"])
        XCTAssertEqual(live.count, WidgetLiveWindow.maxLive)
    }

    /// A tap-activated widget counts against the cap exactly like an arrival.
    func testTapActivationCountsAgainstCap() {
        // Two live already (nothing on screen). Tapping a third promotes it and
        // evicts the oldest.
        let live = WidgetLiveWindow.resolve(existing: ["a", "b"], arriving: "c", onScreen: [])
        XCTAssertEqual(live, ["b", "c"])
    }

    // MARK: - Rule 2: grant, don't recompute — nothing goes dead on screen

    /// An on-screen widget that is out of the newest-2 STAYS live; only when it
    /// also scrolls off-screen is it evicted.
    func testOnScreenWidgetOutOfNewestTwoStaysLive() {
        // Three were live at some point (a matured out of newest-2 but a third
        // came in), yet `a` is still on screen → keep it.
        let live = WidgetLiveWindow.resolve(existing: ["a", "b", "c"], arriving: nil, onScreen: ["a"])
        XCTAssertEqual(live, ["a", "b", "c"])
    }

    /// The very moment the on-screen widget ALSO scrolls off, it is (finally)
    /// evicted: eviction requires BOTH off-screen AND out of the newest-2.
    func testOffScreenOutOfNewestTwoIsEvicted() {
        let live = WidgetLiveWindow.resolve(existing: ["a", "b", "c"], arriving: nil, onScreen: [])
        XCTAssertEqual(live, ["b", "c"])
        XCTAssertFalse(live.contains("a"))
    }

    /// Re-resolving with the same inputs is a no-op — the window never flaps a
    /// live widget in and out on a scroll by itself.
    func testResolveIsStableUnderRepeatedCalls() {
        let a = WidgetLiveWindow.resolve(existing: ["a", "b"], arriving: nil, onScreen: ["a"])
        let b = WidgetLiveWindow.resolve(existing: ["a", "b"], arriving: nil, onScreen: ["a"])
        XCTAssertEqual(a, b)
    }

    /// The screen-protection rule is the ONLY thing that may hold the set above
    /// the cap (three widgets genuinely on screen: all three stay live, nothing
    /// is torn out from under the finger).
    func testScreenProtectionMayHoldAboveCap() {
        let live = WidgetLiveWindow.resolve(existing: ["a", "b", "c"], arriving: nil, onScreen: ["a", "b", "c"])
        XCTAssertEqual(live, ["a", "b", "c"])
    }

    // MARK: - Rule 3: session open activates only the newest

    /// Opening a session with several dormant (on-screen, not live) widgets
    /// activates ONLY the single arriving (newest) widget — one web content
    /// process on open, not everything in the viewport.
    func testSessionOpenActivatesOnlyNewest() {
        let live = WidgetLiveWindow.resolve(existing: [], arriving: "newest", onScreen: ["old1", "old2"])
        XCTAssertEqual(live, ["newest"])
    }

    // MARK: - Re-arrival / dedup / guards

    func testReannouncingAlreadyLiveWidgetIsNoOp() {
        let live = WidgetLiveWindow.resolve(existing: ["a"], arriving: "a", onScreen: [])
        XCTAssertEqual(live, ["a"])
    }

    func testEmptyArrivingIsIgnored() {
        let live = WidgetLiveWindow.resolve(existing: ["a"], arriving: "", onScreen: [])
        XCTAssertEqual(live, ["a"])
    }
}

final class WidgetMetricsTests: XCTestCase {

    private func ref(height: Double? = nil, width: Double? = nil, ratio: Double? = nil) -> WidgetRef {
        WidgetRef(id: "w", url: nil, title: nil, width: width, height: height,
                  aspectRatio: ratio, sessionId: "s", messageId: "m")
    }

    func testDeclaredHeightWins() {
        XCTAssertEqual(WidgetMetrics.height(ref: ref(height: 196, width: 300, ratio: 2), availableWidth: 320, maxWidth: 520), 196)
    }

    func testAspectRatioDerivesHeightFromWidth() {
        XCTAssertEqual(WidgetMetrics.height(ref: ref(ratio: 2), availableWidth: 400, maxWidth: 520), 200)
    }

    func testWidthCappedBeforeAspectDerivation() {
        XCTAssertEqual(WidgetMetrics.height(ref: ref(ratio: 2), availableWidth: 800, maxWidth: 520), 260)
    }

    /// A width alone says nothing about height: the box is 16:9 of the card,
    /// as on the desktop — never as tall as the declared width.
    func testWidthWithoutHeightReservesSixteenByNineOfTheCard() {
        XCTAssertEqual(WidgetMetrics.height(ref: ref(width: 1100), availableWidth: 320, maxWidth: 520), 180)
        XCTAssertEqual(WidgetMetrics.height(ref: ref(width: 1100), availableWidth: 800, maxWidth: 520), 292.5)
    }

    func testNoDimensionsFallsBackToDefault() {
        XCTAssertEqual(WidgetMetrics.height(ref: ref(), availableWidth: 320, maxWidth: 520), WidgetMetrics.defaultHeight)
    }

    func testNegativeAvailableWidthClamps() {
        XCTAssertEqual(WidgetMetrics.height(ref: ref(ratio: 2), availableWidth: -10, maxWidth: 520), 0)
    }

    // MARK: - The height the page reports (#562)

    private func box(_ r: WidgetRef, reported: CGFloat?, width: CGFloat = 361) -> CGFloat {
        WidgetMetrics.height(ref: r, reported: reported, availableWidth: width, maxWidth: 520)
    }

    func testReportedHeightBeatsEveryDeclaredSize() {
        XCTAssertEqual(box(ref(height: 280, width: 1000, ratio: 2), reported: 196), 196)
    }

    func testHeightIsCappedAt600() {
        XCTAssertEqual(box(ref(), reported: 1004), 600)
        XCTAssertEqual(box(ref(height: 900), reported: nil), 600)
        XCTAssertEqual(box(ref(ratio: 0.5), reported: nil), 600)
    }

    func testOnlyABoxTallerThanTheCapIsClipped() {
        XCTAssertTrue(WidgetMetrics.isClipped(ref: ref(), reported: 1004, availableWidth: 361, maxWidth: 520))
        XCTAssertFalse(WidgetMetrics.isClipped(ref: ref(), reported: 600, availableWidth: 361, maxWidth: 520))
        XCTAssertFalse(WidgetMetrics.isClipped(ref: ref(height: 900), reported: 190, availableWidth: 361, maxWidth: 520))
    }
}

final class WidgetHeightReportTests: XCTestCase {

    private func parse(_ body: Any, mainFrame: Bool = true) -> CGFloat? {
        WidgetHeightReport.height(body: body, isMainFrame: mainFrame)
    }

    func testAcceptsAHeightAndClampsIt() {
        XCTAssertEqual(parse(["height": 296.0]), 296)
        XCTAssertEqual(parse(["height": 4.0]), 32)
        XCTAssertEqual(parse(["height": 90000.0]), 6000)
    }

    func testRefusesMalformedMessages() {
        XCTAssertNil(parse(["height": Double.nan]))
        XCTAssertNil(parse(["height": Double.infinity]))
        XCTAssertNil(parse(["height": -1.0]))
        XCTAssertNil(parse(["height": "300"]))
        XCTAssertNil(parse(["height": 300.0, "open": "x"] as [String: Any]))
        XCTAssertNil(parse(300.0))
    }

    func testRefusesAMessageFromAFrameThatIsNotTheWrapper() {
        XCTAssertNil(parse(["height": 296.0], mainFrame: false))
    }
}

final class WidgetHeightBookTests: XCTestCase {

    func testFirstHeightAppliesAtOnce() {
        var book = WidgetHeightBook()
        XCTAssertNil(book.offer(id: "a", height: 300, now: 10))
        XCTAssertEqual(book.applied["a"], 300)
    }

    func testChangeUnderTwoPointsIsIgnored() {
        var book = WidgetHeightBook()
        _ = book.offer(id: "a", height: 300, now: 10)
        XCTAssertNil(book.offer(id: "a", height: 301, now: 20))
        XCTAssertEqual(book.applied["a"], 300)
        _ = book.offer(id: "a", height: 302, now: 30)
        XCTAssertEqual(book.applied["a"], 302)
    }

    func testAtMostOneChangePer100msAndTheLastValueWins() {
        var book = WidgetHeightBook()
        _ = book.offer(id: "a", height: 300, now: 10)
        let wait = book.offer(id: "a", height: 400, now: 10.04)
        XCTAssertEqual(wait ?? 0, 0.06, accuracy: 0.001)
        // A flush is already due: no second one, the newer value replaces the older.
        XCTAssertNil(book.offer(id: "a", height: 500, now: 10.05))
        XCTAssertEqual(book.applied["a"], 300)
        book.flush(id: "a", now: 10.1)
        XCTAssertEqual(book.applied["a"], 500)
        // The flush counts as a change: the next one waits again.
        XCTAssertNotNil(book.offer(id: "a", height: 700, now: 10.11))
    }

    func testAPendingValueThatReturnsToTheAppliedOneChangesNothing() {
        var book = WidgetHeightBook()
        _ = book.offer(id: "a", height: 300, now: 10)
        _ = book.offer(id: "a", height: 400, now: 10.01)
        _ = book.offer(id: "a", height: 300, now: 10.02)
        book.flush(id: "a", now: 10.1)
        XCTAssertEqual(book.applied["a"], 300)
    }

    func testEachSnippetKeepsItsOwnHeight() {
        var book = WidgetHeightBook()
        _ = book.offer(id: "a", height: 300, now: 10)
        XCTAssertNil(book.offer(id: "b", height: 500, now: 10.01))
        XCTAssertEqual(book.applied, ["a": 300, "b": 500])
    }
}

final class WidgetRouteTests: XCTestCase {

    private func url(_ s: String) -> URL { URL(string: s)! }

    func testRoutesTheWrapperAndTheDocument() {
        XCTAssertEqual(WidgetRoute(url: url("manta-widget://abc/card")), .card(id: "abc"))
        XCTAssertEqual(WidgetRoute(url: url("manta-widget://abc/")), .document(id: "abc"))
        XCTAssertNil(WidgetRoute(url: url("manta-widget://abc/other")))
        XCTAssertNil(WidgetRoute(url: url("https://abc/card")))
    }

    func testTheWrapperIsTheOnlyMainFramePageAndTheSnippetTheOnlyChild() {
        func allows(_ s: String, main: Bool) -> Bool {
            WidgetRoute.allows(url(s), widgetID: "abc", isMainFrame: main)
        }
        XCTAssertTrue(allows("manta-widget://abc/card", main: true))
        XCTAssertTrue(allows("manta-widget://abc/", main: false))
        XCTAssertFalse(allows("manta-widget://abc/", main: true))
        XCTAssertFalse(allows("manta-widget://abc/card", main: false))
        XCTAssertFalse(allows("manta-widget://other/card", main: true))
        XCTAssertFalse(allows("manta-widget://other/", main: false))
        XCTAssertFalse(allows("https://example.com/", main: false))
        XCTAssertFalse(allows("manta-widget://abc/?q=1", main: false))
    }
}

// MARK: - Side-channel merge into the transcript

final class WidgetMapperMergeTests: XCTestCase {

    private func textPart(_ id: String, _ messageID: String, _ text: String) -> OpencodePart {
        OpencodePart(type: "text", id: id, messageID: messageID, text: text)
    }

    private func message(id: String, role: String, parts: [OpencodePart], completed: Bool = true) -> OpencodeMessage {
        OpencodeMessage(
            info: OpencodeMessageInfo(
                id: id,
                sessionID: "ses",
                role: OpencodeRole(rawValue: role),
                time: OpencodeTime(created: 0, completed: completed ? 1 : nil),
                modelID: nil,
                providerID: nil
            ),
            parts: parts
        )
    }

    private func widget(id: String, messageId: String) -> WidgetRef {
        WidgetRef(id: id, url: nil, title: "Revenue by quarter", width: 520, height: 196,
                  aspectRatio: nil, sessionId: "ses", messageId: messageId)
    }

    /// A widget claimed onto its assistant message renders as a `.file(.widget)`
    /// block right after that message's prose.
    func testWidgetAttachesToItsAssistantMessage() {
        let msgs = [message(id: "m1", role: "assistant", parts: [textPart("p1", "m1", "Here's the chart.")])]
        let blocks = ChatTranscriptMapper.blocks(from: msgs, voiceNotes: [], widgets: [widget(id: "w1", messageId: "m1")])
        XCTAssertEqual(blocks.count, 2)
        guard case .file(let attachment) = blocks[1], case .widget(let ref) = attachment.kind else {
            return XCTFail("expected a .widget attachment block, got \(blocks[1])")
        }
        XCTAssertEqual(ref.id, "w1")
    }

    /// A widget whose message is outside the loaded window is dropped (it has
    /// no claim of its own) — matching the voice-note behaviour.
    func testWidgetForOutsideWindowIsDropped() {
        let msgs = [message(id: "m1", role: "assistant", parts: [textPart("p1", "m1", "Hello")])]
        let blocks = ChatTranscriptMapper.blocks(from: msgs, voiceNotes: [], widgets: [widget(id: "w9", messageId: "absent-msg")])
        XCTAssertEqual(blocks.count, 1) // only the prose
    }

    /// The no-side-channel call keeps working unchanged.
    func testNoWidgetsIsSameAsEmptyCollection() {
        let msgs = [message(id: "m1", role: "assistant", parts: [textPart("p1", "m1", "Hello")])]
        XCTAssertEqual(
            ChatTranscriptMapper.blocks(from: msgs),
            ChatTranscriptMapper.blocks(from: msgs, voiceNotes: [], widgets: [])
        )
    }

    /// After a restart nothing was announced: the box's `view.widgets` alone draws the card, under the live card's
    /// row id.
    func testASnippetInTheBoxViewIsDrawnWithNoAnnouncement() throws {
        var msg = message(id: "m1", role: "assistant", parts: [textPart("p1", "m1", "Here's the chart.")])
        msg.view = try JSONDecoder().decode(TranscriptMessageView.self, from: Data(#"{"widgets":[{"id":"w1"}]}"#.utf8))
        let rows = uniqueTranscriptRows(ChatTranscriptMapper.blocks(from: [msg]))
        let announced = uniqueTranscriptRows(ChatTranscriptMapper.blocks(
            from: [msg], voiceNotes: [], widgets: [widget(id: "w1", messageId: "m1")]))
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows.map(\.id), announced.map(\.id))
    }

    /// Live announcements are grouped by message id.
    func testLiveWidgetsAreGroupedByMessageId() {
        let map = TranscriptViewWidgets.byMessage([], live: [
            widget(id: "w1", messageId: "m1"),
            widget(id: "w2", messageId: "m1"),
            widget(id: "w3", messageId: "m2"),
        ])
        XCTAssertEqual(map["m1"]?.count, 2)
        XCTAssertEqual(map["m2"]?.count, 1)
        XCTAssertEqual(map["absent"], nil)
    }
}

// MARK: - The height kept by snippet id

@MainActor
final class WidgetLiveStoreHeightTests: XCTestCase {

    private func show(_ id: String, _ store: WidgetLiveStore) {
        store.handleShow(WidgetPayload(action: "show", id: id, url: nil, title: nil, width: nil,
                                       height: nil, aspectRatio: nil, sessionId: "s", messageId: "m"))
    }

    func testHeightSurvivesGoingDormantAndLiveAgain() {
        let store = WidgetLiveStore()
        show("a", store)
        store.reportHeight("a", 296)
        store.handleMemoryWarning()
        XCTAssertFalse(store.isLive("a"))
        XCTAssertEqual(store.height(for: "a"), 296)
        store.activate("a")
        XCTAssertEqual(store.height(for: "a"), 296)
    }

    /// A snippet drawn from the transcript was never announced; its "Tap to load" must still work.
    func testTappingASnippetThatWasNeverAnnouncedMakesItLive() {
        let store = WidgetLiveStore()
        store.activate("from-transcript")
        XCTAssertTrue(store.isLive("from-transcript"))
    }

    /// The transcript hears about a resize once, and only when a card moves.
    func testAnnouncesOnlyAHeightThatChanged() {
        let store = WidgetLiveStore()
        show("a", store)
        var changes = 0
        let subscription = store.heightChanges.sink { changes += 1 }
        store.reportHeight("a", 296)
        store.reportHeight("a", 296)
        XCTAssertEqual(changes, 1)
        subscription.cancel()
    }
}

// MARK: - Staying at the bottom when a card resizes

final class WidgetBottomPinTests: XCTestCase {

    func testAReaderAtTheBottomStaysThere() {
        XCTAssertTrue(ChatCardFocusPolicy.keepsBottomOnResize(scrolledUp: false, phase: .none))
    }

    func testAReaderWhoScrolledUpDoesNotJump() {
        XCTAssertFalse(ChatCardFocusPolicy.keepsBottomOnResize(scrolledUp: true, phase: .none))
    }

    func testAFocusedMessageStaysPut() {
        XCTAssertFalse(ChatCardFocusPolicy.keepsBottomOnResize(scrolledUp: false, phase: .locating(id: "m", token: 1)))
        XCTAssertFalse(ChatCardFocusPolicy.keepsBottomOnResize(scrolledUp: false, phase: .presented(id: "m", token: 1)))
    }
}
