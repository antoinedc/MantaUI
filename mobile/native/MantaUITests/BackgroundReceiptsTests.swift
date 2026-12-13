import XCTest
@testable import MantaUI

// Background receipts: the §4 wire contract, the list's consistency rules (pages, stale replies, errors,
// older boxes) and the words / grouping built on it. Pure value logic: runs on Linux (`verify.sh`) and on
// the simulator. Fixtures are the exact §4 shapes.

final class BackgroundReceiptsTests: XCTestCase {

    // MARK: Fixtures

    private func receipt(_ id: String, at: Double = 1_800_000_000_000, origin: String = "schedule", state: String = "posted",
                         reason: String? = nil, messageId: String? = nil, leaderId: String? = nil,
                         project: String? = nil, topicId: String? = nil) -> String {
        func q(_ s: String?) -> String { s.map { "\"\($0)\"" } ?? "null" }
        return """
        {"id":"\(id)","at":\(Int(at)),"origin":"\(origin)","topicId":\(q(topicId)),"project":\(q(project)),\
        "messageId":\(q(messageId)),"state":"\(state)","reason":\(q(reason)),"leaderId":\(q(leaderId))}
        """
    }

    private func listJSON(_ items: [String], next: String? = nil, failed: Int = 0) -> String {
        let cursor = next.map { "\"\($0)\"" } ?? "null"
        return "{\"ok\":true,\"items\":[\(items.joined(separator: ","))],\"next\":\(cursor),\"failed\":\(failed)}"
    }

    private func decodeList(_ json: String) throws -> BackgroundListReply {
        try JSONDecoder().decode(BackgroundListReply.self, from: Data(json.utf8))
    }

    private func page(_ json: String) throws -> BackgroundPage {
        guard case .page(let page) = try decodeList(json) else {
            XCTFail("expected a page")
            return BackgroundPage(items: [], next: nil, failed: 0)
        }
        return page
    }

    private func r(_ id: String, at: Double = 1_000, state: BackgroundState = .posted, origin: BackgroundOrigin = .schedule,
                   messageId: String? = nil, reason: BackgroundReason? = nil, project: String? = nil) -> BackgroundReceipt {
        BackgroundReceipt(id: id, at: at, origin: origin, project: project, messageId: messageId, state: state, reason: reason)
    }

    private func reply(_ items: [BackgroundReceipt], next: String? = nil, failed: Int = 0) -> BackgroundOutcome<BackgroundListReply> {
        .reply(.page(BackgroundPage(items: items, next: next, failed: failed)))
    }

    private let scope = BackgroundScope(sessionId: "ses_1")

    // MARK: Wire — every outcome decodes

    func testEveryStateAndReasonDecodes() throws {
        let items = [
            receipt("a", state: "waiting", reason: "busy"),
            receipt("b", state: "waiting", reason: "retry"),
            receipt("c", state: "sending"),
            receipt("d", state: "posted", messageId: "msg_1"),
            receipt("e", state: "folded", reason: "same-check", messageId: "msg_1", leaderId: "d"),
            receipt("f", state: "cancelled", reason: "schedule-cancelled"),
            receipt("g", state: "failed", reason: "target-gone"),
            receipt("h", state: "failed", reason: "not-sent"),
            receipt("i", state: "failed", reason: "unconfirmed"),
            receipt("j", state: "failed", reason: "busy"),
        ]
        let decoded = try page(listJSON(items, next: "c1", failed: 4))
        XCTAssertEqual(decoded.items.map(\.state), [.waiting, .waiting, .sending, .posted, .folded, .cancelled, .failed, .failed, .failed, .failed])
        XCTAssertEqual(decoded.items.map(\.reason), [.busy, .retry, nil, nil, .sameCheck, .scheduleCancelled, .targetGone, .notSent, .unconfirmed, .busy])
        XCTAssertEqual(decoded.items[4].leaderId, "d")
        XCTAssertEqual(decoded.items[4].messageId, "msg_1")
        XCTAssertEqual(decoded.next, "c1")
        XCTAssertEqual(decoded.failed, 4)
    }

    func testEveryOriginDecodes() throws {
        let origins = ["schedule", "routine", "peer", "webhook", "plugin", "tracker", "job"]
        let decoded = try page(listJSON(origins.enumerated().map { receipt("o\($0.offset)", origin: $0.element) }))
        XCTAssertEqual(decoded.items.map(\.origin), [.schedule, .routine, .peer, .webhook, .plugin, .tracker, .job])
    }

    /// The §4 example: a cancelled receipt carries neither a message nor a leader.
    func testCancelledExampleFromTheSpec() throws {
        let decoded = try page(listJSON([receipt("r1", state: "cancelled", reason: "schedule-cancelled")]))
        let item = try XCTUnwrap(decoded.items.first)
        XCTAssertEqual(item.state, .cancelled)
        XCTAssertEqual(item.reason, .scheduleCancelled)
        XCTAssertNil(item.messageId)
        XCTAssertNil(item.leaderId)
        XCTAssertEqual(BackgroundWords.summary(item), "Scheduled check · Cancelled before it ran")
    }

    func testUnfamiliarWordsStillDrawARow() throws {
        let decoded = try page(listJSON([receipt("x", origin: "carrier-pigeon", state: "lost", reason: "weather")]))
        let item = try XCTUnwrap(decoded.items.first)
        XCTAssertEqual(item.origin, .unknown("carrier-pigeon"))
        XCTAssertEqual(item.state, .unknown("lost"))
        XCTAssertEqual(item.reason, .unknown("weather"))
        XCTAssertEqual(BackgroundWords.summary(item), "Background message · Status unknown")
        XCTAssertFalse(item.isFailure, "an unknown state is not counted as a failure the client invented")
    }

    func testAbsentNullableFieldsAreNil() throws {
        let json = "{\"ok\":true,\"items\":[{\"id\":\"a\",\"at\":5,\"origin\":\"peer\",\"state\":\"waiting\"}],\"failed\":0}"
        let item = try XCTUnwrap(try page(json).items.first)
        XCTAssertNil(item.messageId)
        XCTAssertNil(item.topicId)
        XCTAssertNil(item.project)
        XCTAssertNil(item.reason)
        XCTAssertNil(item.leaderId)
        XCTAssertEqual(item.date, Date(timeIntervalSince1970: 0.005))
    }

    func testEmptyCursorIsNoCursor() throws {
        XCTAssertNil(try page("{\"ok\":true,\"items\":[],\"next\":\"\",\"failed\":0}").next)
    }

    func testRefusalCodes() throws {
        for (wire, code) in [("INVALID", BackgroundCode.invalid), ("NOT_FOUND", .notFound), ("UNAVAILABLE", .unavailable), ("TEAPOT", .unknown("TEAPOT"))] {
            XCTAssertEqual(try decodeList("{\"ok\":false,\"code\":\"\(wire)\"}"), .refused(code))
        }
    }

    // MARK: Wire — malformed answers are errors, never "no receipts"

    func testMalformedListRepliesThrow() {
        let bad = [
            "{}",
            "{\"ok\":\"yes\"}",
            "{\"ok\":true}",
            "{\"ok\":true,\"items\":[]}",
            "{\"ok\":true,\"items\":[],\"failed\":-1}",
            "{\"ok\":true,\"items\":[],\"failed\":\"2\"}",
            "{\"ok\":true,\"items\":{},\"failed\":0}",
            "{\"ok\":false}",
            "{\"ok\":false,\"code\":7}",
            "[]",
            // one receipt that cannot be read spoils the page (it could be the failed one)
            "{\"ok\":true,\"items\":[{\"id\":\"\",\"at\":1,\"origin\":\"peer\",\"state\":\"posted\"}],\"failed\":0}",
            "{\"ok\":true,\"items\":[{\"at\":1,\"origin\":\"peer\",\"state\":\"posted\"}],\"failed\":0}",
            "{\"ok\":true,\"items\":[{\"id\":\"a\",\"at\":\"now\",\"origin\":\"peer\",\"state\":\"posted\"}],\"failed\":0}",
            "{\"ok\":true,\"items\":[{\"id\":\"a\",\"at\":-5,\"origin\":\"peer\",\"state\":\"posted\"}],\"failed\":0}",
            "{\"ok\":true,\"items\":[{\"id\":\"a\",\"at\":1,\"origin\":\"peer\"}],\"failed\":0}",
            "{\"ok\":true,\"items\":[{\"id\":\"a\",\"at\":1,\"origin\":\"peer\",\"state\":\"posted\",\"messageId\":9}],\"failed\":0}",
        ]
        for json in bad {
            XCTAssertThrowsError(try decodeList(json), json)
        }
    }

    func testDetailReply() throws {
        let decode = { (json: String) throws -> BackgroundDetailReply in
            try JSONDecoder().decode(BackgroundDetailReply.self, from: Data(json.utf8))
        }
        XCTAssertEqual(try decode("{\"ok\":true,\"text\":\"check the build\"}"), .text("check the build"))
        XCTAssertEqual(try decode("{\"ok\":false,\"code\":\"NOT_FOUND\"}"), .refused(.notFound))
        XCTAssertThrowsError(try decode("{\"ok\":true}"))
        XCTAssertThrowsError(try decode("{\"ok\":true,\"text\":3}"))
        XCTAssertThrowsError(try decode("{\"text\":\"x\"}"))
    }

    // MARK: Requests

    private func json(_ args: [Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: ["args": args], options: [.sortedKeys]), as: UTF8.self)
    }

    func testRequestArgs() throws {
        XCTAssertEqual(try json(BackgroundListInput(sessionId: nil, before: nil).args), "{\"args\":[{\"sessionId\":null}]}")
        XCTAssertEqual(try json(BackgroundListInput(sessionId: "ses_1", before: nil).args), "{\"args\":[{\"sessionId\":\"ses_1\"}]}")
        XCTAssertEqual(try json(BackgroundListInput(sessionId: "ses_1", before: "c9").args), "{\"args\":[{\"before\":\"c9\",\"sessionId\":\"ses_1\"}]}")
        XCTAssertEqual(try json(BackgroundDetailInput(sessionId: nil, id: "r1").args), "{\"args\":[{\"id\":\"r1\",\"sessionId\":null}]}")
        XCTAssertEqual(try json(BackgroundDetailInput(sessionId: "ses_1", id: "r1").args), "{\"args\":[{\"id\":\"r1\",\"sessionId\":\"ses_1\"}]}")
    }

    // MARK: The hint

    private func hint(_ payload: String, kind: String = "background.changed") throws -> BackgroundChangedHint? {
        BackgroundChangedHint.from(frame: try MantaStreamFrame.parse("{\"kind\":\"\(kind)\",\"payload\":\(payload)}"))
    }

    func testHintScopes() throws {
        XCTAssertEqual(try hint("{\"sessionId\":\"ses_1\"}")?.scope, .session("ses_1"))
        XCTAssertEqual(try hint("{\"sessionId\":null}")?.scope, .orphans)
        XCTAssertNil(try hint("{\"sessionId\":\"ses_1\"}", kind: "delegate.updated"))
    }

    func testUnreadableHintCountsForEveryScope() throws {
        for payload in ["{}", "{\"sessionId\":4}", "{\"sessionId\":\"\"}", "null", "[]"] {
            let parsed = try XCTUnwrap(try hint(payload), payload)
            XCTAssertEqual(parsed.scope, .unknown, payload)
            XCTAssertTrue(parsed.affects(BackgroundScope(sessionId: "ses_1")))
            XCTAssertTrue(parsed.affects(BackgroundScope(sessionId: nil)))
        }
    }

    func testHintAffectsOnlyItsScope() throws {
        let one = try XCTUnwrap(try hint("{\"sessionId\":\"ses_1\"}"))
        XCTAssertTrue(one.affects(BackgroundScope(sessionId: "ses_1")))
        XCTAssertFalse(one.affects(BackgroundScope(sessionId: "ses_2")))
        XCTAssertFalse(one.affects(BackgroundScope(sessionId: nil)))
        let orphans = try XCTUnwrap(try hint("{\"sessionId\":null}"))
        XCTAssertTrue(orphans.affects(BackgroundScope(sessionId: nil)))
        XCTAssertFalse(orphans.affects(BackgroundScope(sessionId: "ses_1")), "an orphan failure never lands in a chat")
    }

    // MARK: List state — first load, errors, older boxes

    func testFirstLoadShowsRowsAndTheFailedCount() {
        var state = BackgroundHistoryState(scope: scope)
        XCTAssertFalse(state.hasContent)
        let t = state.beginRefresh()
        XCTAssertTrue(state.isLoadingFirst)
        state.finishRefresh(t, reply([r("c"), r("b"), r("a")], next: "n1", failed: 2))
        XCTAssertEqual(state.items.map(\.id), ["c", "b", "a"])
        XCTAssertEqual(state.next, "n1")
        XCTAssertEqual(state.failed, 2)
        XCTAssertTrue(state.hasContent)
        XCTAssertFalse(state.isLoadingFirst)
    }

    func testNoReceiptsMeansNoSection() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([]))
        XCTAssertFalse(state.hasContent)
        XCTAssertFalse(state.showsStandaloneError)
    }

    func testAFailureKnownOnlyByCountStillShowsTheSection() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([], failed: 1))
        XCTAssertTrue(state.hasContent)
        XCTAssertEqual(BackgroundHeader(items: state.items, failed: state.failed).failureLine, "1 failed")
    }

    func testReadErrorKeepsLastGoodRows() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("a")]))
        state.finishRefresh(state.beginRefresh(), .failure("check the connection"))
        XCTAssertEqual(state.items.map(\.id), ["a"])
        XCTAssertEqual(state.readError, "check the connection")
        XCTAssertTrue(state.hasContent)
        XCTAssertFalse(state.showsStandaloneError, "with rows on screen the error is inside the disclosure, not a line of its own")
        state.finishRefresh(state.beginRefresh(), reply([r("a")]))
        XCTAssertNil(state.readError)
    }

    func testReadErrorWithNothingLoadedIsAStandaloneRetryLine() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), .failure("check the connection"))
        XCTAssertTrue(state.showsStandaloneError)
        XCTAssertFalse(state.hasContent)
    }

    func testRefusalsKeepRowsExceptNotFound() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("a")], failed: 1))
        for code in [BackgroundCode.unavailable, .invalid, .unknown("X")] {
            state.finishRefresh(state.beginRefresh(), .reply(.refused(code)))
            XCTAssertEqual(state.items.map(\.id), ["a"])
            XCTAssertEqual(state.readError, BackgroundWords.unavailable)
        }
        state.finishRefresh(state.beginRefresh(), .reply(.refused(.notFound)))
        XCTAssertEqual(state.availability, .noAccess)
        XCTAssertTrue(state.items.isEmpty)
        XCTAssertEqual(state.failed, 0)
        XCTAssertFalse(state.hasContent)
        XCTAssertNil(state.readError)
    }

    func testOlderBoxHasNoSectionAndNoError() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), .unsupported)
        XCTAssertEqual(state.availability, .unsupported)
        XCTAssertFalse(state.hasContent)
        XCTAssertFalse(state.showsStandaloneError)
        XCTAssertNil(state.beginLoadMore())
    }

    func testCallFailuresClassify() {
        let unknown: BackgroundOutcome<BackgroundListReply> = .from(error: MantaError.server("unknown rpc channel: background:list"))
        XCTAssertEqual(unknown, .unsupported)
        let transport: BackgroundOutcome<BackgroundListReply> = .from(error: MantaError.transport("invalid rpc envelope"))
        XCTAssertEqual(transport, .failure("the box sent an answer this app can't read"))
        let auth: BackgroundOutcome<BackgroundListReply> = .from(error: MantaError.authRequired)
        XCTAssertEqual(auth, .failure("this device isn't signed in to the box"))
        let decoding: BackgroundOutcome<BackgroundListReply> = .from(error: DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "x")))
        XCTAssertEqual(decoding, .failure("the box sent an answer this app can't read"))
        let other: BackgroundOutcome<BackgroundListReply> = .from(error: URLError(.notConnectedToInternet))
        XCTAssertEqual(other, .failure("check the connection"))
        let serverError: BackgroundOutcome<BackgroundListReply> = .from(error: MantaError.server("box upgrading"))
        XCTAssertEqual(serverError, .failure("box upgrading"), "only the box's own 'unknown rpc channel' is an older box")
    }

    // MARK: List state — refresh merge, stale replies, scope changes

    func testRefreshReplacesTheHeadAndKeepsAJoinedTail() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("e", state: .waiting), r("d")], next: "n1"))
        let more = state.beginLoadMore()!
        state.finishLoadMore(more, reply([r("c"), r("b")], next: "n2"))
        XCTAssertEqual(state.items.map(\.id), ["e", "d", "c", "b"])
        // e became posted; a new receipt f arrived. The page still shares d with what was loaded.
        state.finishRefresh(state.beginRefresh(), reply([r("f"), r("e"), r("d")], next: "n1"))
        XCTAssertEqual(state.items.map(\.id), ["f", "e", "d", "c", "b"])
        XCTAssertEqual(state.items.first(where: { $0.id == "e" })?.state, .posted)
        XCTAssertEqual(state.next, "n2", "the cursor after the retained tail is kept")
    }

    func testRefreshThatLostTheJoinRestartsFromPageOne() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("b"), r("a")], next: "n1"))
        // more than a page arrived: nothing in page one is in the old list → no hole is shown
        state.finishRefresh(state.beginRefresh(), reply([r("z"), r("y")], next: "m1"))
        XCTAssertEqual(state.items.map(\.id), ["z", "y"])
        XCTAssertEqual(state.next, "m1")
    }

    func testOverlappingPageOneWithNoTailTakesItsCursor() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("b"), r("a")], next: "n1"))
        state.finishRefresh(state.beginRefresh(), reply([r("c"), r("b"), r("a")], next: "n9"))
        XCTAssertEqual(state.items.map(\.id), ["c", "b", "a"])
        XCTAssertEqual(state.next, "n9")
    }

    func testAnOlderRefreshReplyIsDiscarded() {
        var state = BackgroundHistoryState(scope: scope)
        let slow = state.beginRefresh()
        let fast = state.beginRefresh()
        XCTAssertTrue(state.finishRefresh(fast, reply([r("new")])))
        XCTAssertFalse(state.finishRefresh(slow, reply([r("old")])))
        XCTAssertEqual(state.items.map(\.id), ["new"])
        XCTAssertEqual(state.refreshesInFlight, 0)
    }

    func testAReplyForAnotherScopeIsDiscarded() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("a")], failed: 3))
        let inFlight = state.beginRefresh()
        let detail = state.beginDetail("a")
        state.reset(scope: BackgroundScope(sessionId: "ses_2"))
        XCTAssertTrue(state.items.isEmpty)
        XCTAssertEqual(state.failed, 0)
        XCTAssertEqual(state.scope.sessionId, "ses_2")
        XCTAssertFalse(state.finishRefresh(inFlight, reply([r("stale")])))
        XCTAssertTrue(state.items.isEmpty)
        state.finishDetail("a", epoch: detail ?? -1, .reply(.text("old")))
        XCTAssertNil(state.details.values["a"])
        // and the epoch only ever moves forward
        let next = state.beginRefresh()
        XCTAssertGreaterThan(next.epoch, inFlight.epoch)
    }

    // MARK: List state — older pages

    func testLoadMoreAppendsOnceAndDedups() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("c"), r("b")], next: "n1", failed: 1))
        let t = state.beginLoadMore()
        XCTAssertNotNil(t)
        XCTAssertNil(state.beginLoadMore(), "one older page at a time")
        state.finishLoadMore(t!, reply([r("b"), r("a")], next: nil, failed: 1))
        XCTAssertEqual(state.items.map(\.id), ["c", "b", "a"])
        XCTAssertNil(state.next)
        XCTAssertNil(state.beginLoadMore(), "nothing older")
    }

    func testALoadMoreReplyAfterTheListWasRestartedIsDiscarded() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("b"), r("a")], next: "n1"))
        let t = state.beginLoadMore()!
        state.finishRefresh(state.beginRefresh(), reply([r("z"), r("y")], next: "m1")) // lost the join
        XCTAssertFalse(state.finishLoadMore(t, reply([r("old")], next: nil)))
        XCTAssertEqual(state.items.map(\.id), ["z", "y"])
        XCTAssertFalse(state.loadingMore)
        XCTAssertNotNil(state.beginLoadMore(), "paging works again after the discarded reply")
    }

    func testLoadMoreFailureKeepsRowsAndWaitsForRetry() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("b")], next: "n1", failed: 1))
        let t = state.beginLoadMore()!
        state.finishLoadMore(t, .failure("check the connection"))
        XCTAssertEqual(state.items.map(\.id), ["b"])
        XCTAssertEqual(state.moreError, "check the connection")
        XCTAssertFalse(state.wantsAutoPage(transcriptFloorMs: 0), "a failed page waits for the user's retry")
        XCTAssertNotNil(state.beginLoadMore(), "retry")
        XCTAssertNil(state.moreError)
    }

    func testAutoPagingFollowsTheTranscriptAndUnloadedFailures() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("b", at: 5_000), r("a", at: 4_000)], next: "n1"))
        XCTAssertFalse(state.wantsAutoPage(transcriptFloorMs: nil))
        XCTAssertFalse(state.wantsAutoPage(transcriptFloorMs: 4_000), "the oldest receipt already reaches the oldest message")
        XCTAssertTrue(state.wantsAutoPage(transcriptFloorMs: 1_000), "older prompts might be receipts on older pages")
        // failures counted by the box but not on the loaded pages
        var counted = BackgroundHistoryState(scope: scope)
        counted.finishRefresh(counted.beginRefresh(), reply([r("b")], next: "n1", failed: 1))
        XCTAssertTrue(counted.wantsAutoPage(transcriptFloorMs: nil))
        counted.finishLoadMore(counted.beginLoadMore(automatic: true)!, reply([r("a", state: .failed)], next: "n2", failed: 1))
        XCTAssertFalse(counted.wantsAutoPage(transcriptFloorMs: nil), "the failure is loaded")
    }

    func testAutoPagingIsBounded() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("p0", at: 9_000)], next: "c0", failed: 1))
        for page in 1...BackgroundHistoryState.autoPageLimit {
            let t = state.beginLoadMore(automatic: true)
            XCTAssertNotNil(t, "page \(page)")
            state.finishLoadMore(t!, reply([r("p\(page)", at: 9_000 - Double(page))], next: "c\(page)", failed: 1))
        }
        XCTAssertNil(state.beginLoadMore(automatic: true))
        XCTAssertFalse(state.wantsAutoPage(transcriptFloorMs: 0))
        XCTAssertNotNil(state.beginLoadMore(), "the user can always ask for more")
    }

    func testACursorThatDoesNotAdvanceEndsPagingInsteadOfBeingAskedAgain() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("b")], next: "n1", failed: 1))
        let t = state.beginLoadMore(automatic: true)!
        state.finishLoadMore(t, reply([r("a")], next: "n1", failed: 1)) // the box repeats the cursor it was just given
        XCTAssertEqual(state.items.map(\.id), ["b", "a"])
        XCTAssertNil(state.next)
        XCTAssertNil(state.beginLoadMore(automatic: true), "no second request for n1")
        XCTAssertFalse(state.wantsAutoPage(transcriptFloorMs: 0))
    }

    func testACursorCycleEndsPaging() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("c")], next: "n1", failed: 1))
        state.finishLoadMore(state.beginLoadMore(automatic: true)!, reply([r("b")], next: "n2", failed: 1))
        XCTAssertEqual(state.next, "n2")
        state.finishLoadMore(state.beginLoadMore(automatic: true)!, reply([r("a")], next: "n1", failed: 1)) // back to n1
        XCTAssertNil(state.next)
        XCTAssertNil(state.beginLoadMore())
    }

    func testRefreshingPageOneAgainAllowsItsCursorToBeReadAgain() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("b")], next: "n1"))
        state.finishLoadMore(state.beginLoadMore()!, reply([r("a")], next: nil))
        // the list restarts from a page one that shares nothing with it, and has a cursor n1 again
        state.finishRefresh(state.beginRefresh(), reply([r("z")], next: "n1"))
        XCTAssertEqual(state.items.map(\.id), ["z"])
        XCTAssertNotNil(state.beginLoadMore(), "a new page one's cursor is a new request")
    }

    // MARK: Original text

    func testDetailLifecycle() {
        var state = BackgroundHistoryState(scope: scope)
        state.finishRefresh(state.beginRefresh(), reply([r("a")]))
        let epoch = state.beginDetail("a")
        XCTAssertNotNil(epoch)
        XCTAssertEqual(state.details.values["a"], .loading)
        XCTAssertNil(state.beginDetail("a"), "already loading")
        state.finishDetail("a", epoch: epoch!, .failure("check the connection"))
        XCTAssertEqual(state.details.values["a"], .failed("check the connection"))
        let retry = state.beginDetail("a")
        XCTAssertNotNil(retry, "a failed read can be retried")
        state.finishDetail("a", epoch: retry!, .reply(.text("check the build")))
        XCTAssertEqual(state.details.values["a"], .text("check the build"))
        XCTAssertNil(state.beginDetail("a"), "the text is cached")
        let gone = state.beginDetail("b")
        state.finishDetail("b", epoch: gone!, .reply(.refused(.notFound)))
        XCTAssertEqual(state.details.values["b"], .gone)
        let refused = state.beginDetail("c")
        state.finishDetail("c", epoch: refused!, .reply(.refused(.unavailable)))
        XCTAssertEqual(state.details.values["c"], .failed(BackgroundWords.unavailable))
    }

    func testDetailCacheIsBounded() {
        var state = BackgroundHistoryState(scope: scope)
        for i in 0..<(BackgroundHistoryState.detailCacheLimit + 10) {
            let e = state.beginDetail("r\(i)")!
            state.finishDetail("r\(i)", epoch: e, .reply(.text("t")))
        }
        XCTAssertEqual(state.details.count, BackgroundHistoryState.detailCacheLimit)
        XCTAssertNil(state.details.values["r0"])
        XCTAssertNotNil(state.details.values["r\(BackgroundHistoryState.detailCacheLimit + 9)"])
    }

    // MARK: Words and the header

    func testRowIdentityIsDeterministicFromTheMessage() {
        let row = BackgroundSourceRow(receiptId: "r1", source: "Webhook", outcome: "Delivered", foldedCount: 0)
        let a = TranscriptBackgroundTurn(messageID: "msg_9", source: row, expandedText: "t", at: nil)
        let b = TranscriptBackgroundTurn(messageID: "msg_9", source: row, expandedText: "different text", at: Date())
        XCTAssertEqual(a.rowID, "bg-msg_9")
        XCTAssertEqual(a.rowID, b.rowID)
    }

    func testVisibility() {
        var state = BackgroundHistoryState(scope: scope)
        XCTAssertFalse(state.isVisible)
        state.finishRefresh(state.beginRefresh(), .failure("check the connection"))
        XCTAssertTrue(state.isVisible, "nothing loaded and the read failed: the retry line")
        state.finishRefresh(state.beginRefresh(), reply([r("a")]))
        XCTAssertTrue(state.isVisible)
        state.finishRefresh(state.beginRefresh(), .unsupported)
        XCTAssertFalse(state.isVisible)
    }

    func testOutcomeWords() {
        XCTAssertEqual(BackgroundWords.outcome(.waiting, .busy), "Waiting for the chat to finish")
        XCTAssertEqual(BackgroundWords.outcome(.waiting, .retry), "Waiting to retry")
        XCTAssertEqual(BackgroundWords.outcome(.waiting, nil), "Waiting to be delivered")
        XCTAssertEqual(BackgroundWords.outcome(.sending, nil), "Being delivered")
        XCTAssertEqual(BackgroundWords.outcome(.posted, nil), "Delivered")
        XCTAssertEqual(BackgroundWords.outcome(.folded, .sameCheck), "Folded into an identical earlier check")
        XCTAssertEqual(BackgroundWords.outcome(.cancelled, .scheduleCancelled), "Cancelled before it ran")
        XCTAssertEqual(BackgroundWords.outcome(.failed, .targetGone), "Not delivered — the conversation is gone")
        XCTAssertEqual(BackgroundWords.outcome(.failed, .notSent), "Not delivered")
        XCTAssertEqual(BackgroundWords.outcome(.failed, .busy), "Not delivered — the chat stayed busy")
        XCTAssertEqual(BackgroundWords.outcome(.failed, .unconfirmed), "Couldn't confirm it was delivered")
        for origin in [BackgroundOrigin.schedule, .routine, .peer, .webhook, .plugin, .tracker, .job, .unknown("x")] {
            XCTAssertFalse(BackgroundWords.source(origin).isEmpty)
        }
    }

    func testHeaderNamesTheNewestAndTheFailuresEvenCollapsed() {
        let items = [r("c", state: .posted), r("b", state: .failed, origin: .webhook, reason: .targetGone), r("a", state: .cancelled, reason: .scheduleCancelled)]
        let header = BackgroundHeader(items: items, failed: 2)
        XCTAssertEqual(header.summaryLine, "Scheduled check · Delivered")
        XCTAssertEqual(header.failureLine, "2 failed · Webhook · Not delivered — the conversation is gone")
        XCTAssertEqual(header.shownFailureLine, header.failureLine)
        XCTAssertNil(BackgroundHeader(items: items, failed: 0).failureLine)
        // the one failure is the newest receipt: the summary already says it
        let single = BackgroundHeader(items: [r("x", state: .failed, reason: .notSent)], failed: 1)
        XCTAssertEqual(single.summaryLine, "Scheduled check · Not delivered")
        XCTAssertNil(single.shownFailureLine)
        XCTAssertEqual(single.failureLine, "1 failed · Scheduled check · Not delivered")
        XCTAssertNil(BackgroundHeader(items: [], failed: 0).summaryLine)
    }

    // MARK: Transcript source rows

    func testOnlyConfirmedBackgroundPromptsCollapse() {
        let receipts = [
            r("1", state: .posted, origin: .schedule, messageId: "m1"),
            r("2", state: .posted, origin: .peer, messageId: "m2"),
            r("3", state: .posted, origin: .webhook, messageId: "m3"),
            r("4", state: .posted, origin: .plugin, messageId: "m4"),
            r("5", state: .posted, origin: .routine, messageId: "m5"),
            // never collapsed: a tracker question may hold a decision, a job's result is the outcome
            r("6", state: .posted, origin: .tracker, messageId: "m6"),
            r("7", state: .posted, origin: .job, messageId: "m7"),
            // not confirmed in the transcript: nothing to map
            r("8", state: .waiting, origin: .schedule),
            r("9", state: .failed, origin: .schedule, reason: .notSent),
            r("10", state: .failed, origin: .schedule, messageId: "m10"),
            r("11", state: .cancelled, origin: .schedule, messageId: "m11"),
            r("12", state: .unknown("later"), origin: .schedule, messageId: "m12"),
            r("13", state: .posted, origin: .unknown("later"), messageId: "m13"),
            r("14", state: .posted, origin: .schedule, messageId: ""),
        ]
        let rows = BackgroundTranscriptSources.rows(from: receipts)
        XCTAssertEqual(Set(rows.keys), ["m1", "m2", "m3", "m4", "m5"])
        XCTAssertEqual(rows["m2"]?.source, "Message from another session")
        XCTAssertEqual(rows["m1"]?.outcome, "Delivered")
        XCTAssertEqual(rows["m1"]?.receiptId, "1")
    }

    func testFoldedMembersShareTheirLeadersMessage() {
        let receipts = [
            r("f2", state: .folded, origin: .schedule, messageId: "m1", reason: .sameCheck),
            r("f1", state: .folded, origin: .schedule, messageId: "m1", reason: .sameCheck),
            r("lead", state: .posted, origin: .schedule, messageId: "m1"),
        ]
        let rows = BackgroundTranscriptSources.rows(from: receipts)
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows["m1"]?.receiptId, "lead")
        XCTAssertEqual(rows["m1"]?.foldedCount, 2)
        XCTAssertEqual(rows["m1"]?.summary, "Scheduled check · Delivered · +2 identical")
        // the leader on an older page that is not loaded yet: still a source row, not a human bubble
        let partial = BackgroundTranscriptSources.rows(from: [receipts[0]])
        XCTAssertEqual(partial["m1"]?.source, "Scheduled check")
        XCTAssertEqual(partial["m1"]?.foldedCount, 1)
    }

    // MARK: Orphan grouping

    func testOrphansGroupUnderTheirProjectOrUnassigned() {
        let items = [
            r("1", state: .failed, project: "ronda"),
            r("2", state: .failed, project: nil),
            r("3", state: .failed, project: "manta"),
            r("4", state: .failed, project: "ronda"),
            r("5", state: .failed, project: ""),
        ]
        let groups = BackgroundOrphans.group(items)
        XCTAssertEqual(groups.map(\.title), ["ronda", "manta", "Not in a project"])
        XCTAssertEqual(groups[0].items.map(\.id), ["1", "4"])
        XCTAssertEqual(groups[2].items.map(\.id), ["2", "5"])
        XCTAssertEqual(Set(groups.map(\.id)).count, 3)
        XCTAssertTrue(BackgroundOrphans.group([]).isEmpty)
    }
}
