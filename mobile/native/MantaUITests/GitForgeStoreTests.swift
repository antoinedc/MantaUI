import XCTest
@testable import MantaUI

// ===========================================================================
// WS05 — the composer bridge and the review store, driven through their closure
// seams (a fake box). Needs the app target (Combine / os), so this runs on the Mac
// with the rest of MantaUITests; the pure logic is in `GitForgeTests` (verify.sh).
// ===========================================================================

@MainActor
final class GitComposerBridgeTests: XCTestCase {

    // MARK: composer bridge (A.3a)

    func testBridgeNilForReadOnlyJob() {
        let composer = ComposerTextController()
        XCTAssertNotNil(GitComposerBridge.make(readOnly: false, controller: composer))
        XCTAssertNil(GitComposerBridge.make(readOnly: true, controller: composer), "a read-only chat gets no Send to agent")
        XCTAssertNil(GitComposerBridge.make(readOnly: false, controller: nil))
        composer.acceptsInput = false
        XCTAssertNil(GitComposerBridge.make(readOnly: false, controller: composer), "the controller says it takes no input")
    }

    func testBridgeRefusesAfterTurningReadOnly() throws {
        let composer = ComposerTextController()
        let bridge = try XCTUnwrap(GitComposerBridge.make(readOnly: false, controller: composer))
        XCTAssertEqual(bridge.insert("first"), .added)
        XCTAssertEqual(composer.text, "first")
        // The chat resolves to a read-only job while the sheet is still open.
        composer.acceptsInput = false
        XCTAssertEqual(bridge.insert("second"), .readOnly)
        XCTAssertEqual(composer.text, "first", "nothing was inserted")
        composer.acceptsInput = true
        XCTAssertEqual(bridge.insert("third"), .added)
        XCTAssertEqual(composer.text, "first\n\nthird", "append = existing draft + blank line + text")
    }
}

// MARK: - Review store

private actor FakeReviewBox {
    var diffs: [GitDiffResult]
    var diffCalls = 0
    var commentResponses: [GitDraftCommentResult]

    init(diffs: [GitDiffResult], commentResponses: [GitDraftCommentResult] = []) {
        self.diffs = diffs
        self.commentResponses = commentResponses
    }

    func nextDiff() -> GitDiffResult {
        let result = diffs[min(diffCalls, diffs.count - 1)]
        diffCalls += 1
        return result
    }

    func nextComment() -> GitDraftCommentResult { commentResponses.removeFirst() }
}

@MainActor
final class ReviewStoreTests: XCTestCase {

    private func client(_ box: FakeReviewBox) -> ReviewClient {
        ReviewClient(
            diff: { _ in await box.nextDiff() },
            draftComment: { _, _ in await box.nextComment() },
            draftSubmit: { _, _ in .ok },
            threadReply: { _, _, _ in .ok }
        )
    }

    private func file() -> GitDiffFile {
        GitDiffFile(path: "a.ts", added: 1, removed: 0, rowCount: 2, truncated: false, rows: [
            GitDiffRow(kind: .hunk, text: "@@ -0,0 +1,1 @@"),
            GitDiffRow(kind: .added, text: "x", newLine: 1, anchor: GitAnchor(path: "a.ts", line: 1, side: "new")),
        ])
    }

    private let anchor = GitAnchor(path: "a.ts", line: 1, side: "new")

    func testReviewStoreRefetchesDiffOnlyWhenMergeAsks() async {
        let loaded = GitDiffResult(files: [file()], draft: GitDraft(headSha: "h", comments: [GitDraftComment(id: "c1", path: "a.ts", line: 1, body: "one", placement: .row(file: 0, row: 1))]), headSha: "h")
        // Response 1: the add of c2 (one new id, tapped) — no refetch.
        let sameHead = GitDraft(headSha: "h", comments: [GitDraftComment(id: "c1", path: "a.ts", line: 1, body: "one"), GitDraftComment(id: "c2", path: "a.ts", line: 1, body: "two")])
        // Response 2: two unknown ids — refetch.
        let surprise = GitDraft(headSha: "h", comments: [GitDraftComment(id: "c1", path: "a.ts", line: 1, body: "one"), GitDraftComment(id: "x", path: "a.ts", line: 1, body: "x"), GitDraftComment(id: "y", path: "a.ts", line: 1, body: "y")])
        let box = FakeReviewBox(diffs: [loaded], commentResponses: [.ok(sameHead), .ok(surprise)])
        let store = ReviewStore(target: .cwd("/r"), client: client(box))
        await store.load()
        XCTAssertEqual(store.phase, .loaded)
        let initialCalls = await box.diffCalls
        XCTAssertEqual(initialCalls, 1)

        let failure = await store.addComment(anchor: anchor, tapped: .row(file: 0, row: 1), body: "two")
        XCTAssertNil(failure)
        XCTAssertEqual(store.draft?.comments.map(\.id), ["c1", "c2"])
        XCTAssertEqual(store.draft?.comments.last?.placement, .row(file: 0, row: 1))
        let afterAdd = await box.diffCalls
        XCTAssertEqual(afterAdd, 1, "a plain add does not refetch the diff")

        _ = await store.addComment(anchor: anchor, tapped: .row(file: 0, row: 1), body: "three")
        let afterSurprise = await box.diffCalls
        XCTAssertEqual(afterSurprise, 2, "unknown ids ask for exactly one refetch")
    }

    func testReviewStateParseFailedBeatsEmpty() async {
        let thread = GitThread(id: "t1", path: "a.ts", line: 1, comments: [GitThreadComment(author: "bob", body: "hi")], placement: .unplaced)
        let result = GitDiffResult(files: [], threads: [thread], draft: nil, message: "Couldn't read this diff.", parseFailed: true)
        let store = ReviewStore(target: .cwd("/r"), client: client(FakeReviewBox(diffs: [result])))
        await store.load()
        XCTAssertEqual(store.phase, .parseFailed("Couldn't read this diff."), "never `empty` for a parse failure")
        XCTAssertEqual(store.notes.unplacedThreads.map(\.id), ["t1"], "the thread is still reachable")
    }

    func testReviewErrorStatePrecedesEverything() async {
        let result = GitDiffResult(files: [], error: "no_pr", message: "No pull request on this session's branch.", parseFailed: true)
        let store = ReviewStore(target: .cwd("/r"), client: client(FakeReviewBox(diffs: [result])))
        await store.load()
        XCTAssertEqual(store.phase, .error("No pull request on this session's branch."))
    }

    func testReviewBoxWithoutFilesIsTooOld() async {
        let store = ReviewStore(target: .cwd("/r"), client: client(FakeReviewBox(diffs: [GitDiffResult(files: nil)])))
        await store.load()
        XCTAssertEqual(store.phase, .boxTooOld)
    }

    func testRemoveAfterRemoteClearReturnsNullClearsPendingBar() async {
        let loaded = GitDiffResult(files: [file()], draft: GitDraft(headSha: "h", comments: [GitDraftComment(id: "c1", path: "a.ts", line: 1, body: "one", placement: .row(file: 0, row: 1))]), headSha: "h")
        // Another client already submitted the draft: the delete answers ok with no draft.
        let box = FakeReviewBox(diffs: [loaded], commentResponses: [.ok(nil)])
        let store = ReviewStore(target: .cwd("/r"), client: client(box))
        await store.load()
        XCTAssertTrue(store.showsPendingBar)
        await store.removeComment(id: "c1")
        XCTAssertNil(store.draft)
        XCTAssertFalse(store.showsPendingBar, "no cards, no bar")
        XCTAssertNil(store.banner, "and no error")
        let calls = await box.diffCalls
        XCTAssertEqual(calls, 1, "no refetch")
    }

    func testRateLimitedReloadKeepsTheSnapshotAndTheDraft() async {
        let loaded = GitDiffResult(files: [file()], draft: GitDraft(headSha: "h", comments: [GitDraftComment(id: "c1", path: "a.ts", line: 1, body: "one", placement: .row(file: 0, row: 1))]), headSha: "h")
        // The forge is rate-limited: no files, stale, and the box still returns the stored draft (unplaced).
        let limited = GitDiffResult(files: [], draft: GitDraft(headSha: "h", comments: [GitDraftComment(id: "c1", path: "a.ts", line: 1, body: "one", placement: .unplaced)]), stale: true)
        let box = FakeReviewBox(diffs: [loaded, limited])
        let store = ReviewStore(target: .cwd("/r"), client: client(box))
        await store.load()
        await store.load()
        XCTAssertEqual(store.phase, .loaded, "never 'No diff.'")
        XCTAssertEqual(store.files.count, 1)
        XCTAssertTrue(store.diffIsStale, "the footnote shows")
        XCTAssertTrue(store.showsPendingBar, "the pending bar stays")
        XCTAssertEqual(store.pendingCount, 1)
        XCTAssertEqual(store.draft?.comments.first?.placement, .row(file: 0, row: 1), "the placement it had is kept")
    }

    func testFailedRemoveShowsOnTheCardNotTheBanner() async {
        let loaded = GitDiffResult(files: [file()], draft: GitDraft(headSha: "h", comments: [GitDraftComment(id: "c1", path: "a.ts", line: 1, body: "one", placement: .row(file: 0, row: 1))]), headSha: "h")
        let box = FakeReviewBox(diffs: [loaded], commentResponses: [.failed(GitFailure(error: "comment not found", message: "That comment was already removed."))])
        let store = ReviewStore(target: .cwd("/r"), client: client(box))
        await store.load()
        await store.removeComment(id: "c1")
        XCTAssertEqual(store.noteErrors["c1"], "That comment was already removed.")
        XCTAssertNil(store.banner)
        XCTAssertEqual(store.pendingCount, 1, "the card stays")
    }

    func testFailedAddKeepsTheTextAndSurfacesTheBoxMessage() async {
        let loaded = GitDiffResult(files: [file()], headSha: "h")
        let box = FakeReviewBox(diffs: [loaded], commentResponses: [.failed(GitFailure(error: "invalid comment anchor", message: "That line can't take a comment."))])
        let store = ReviewStore(target: .cwd("/r"), client: client(box))
        await store.load()
        let failure = await store.addComment(anchor: anchor, tapped: .row(file: 0, row: 1), body: "x")
        XCTAssertEqual(failure, "That line can't take a comment.")
        XCTAssertNil(store.draft)
        let blank = await store.addComment(anchor: anchor, tapped: .row(file: 0, row: 1), body: "   ")
        XCTAssertEqual(blank, "Write a comment first.")
    }
}
