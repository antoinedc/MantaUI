import XCTest
@testable import MantaUI

/// WS05 — decoding the box's review views, plus the KEEP-CLIENT logic (composer
/// policy, draft reconciliation). The rules themselves (placement, copy) are the
/// box's and are tested in `src/server/forge/*.test.mjs`. Pure — runs under
/// `verify.sh`.
final class GitForgeTests: XCTestCase {

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    // MARK: write results

    func testDecodeReviewFailureMessage() throws {
        let submit = try decode(GitDraftSubmitResult.self, #"{ "ok": false, "error": "x", "kind": "http_422", "message": "GitHub rejected the review — a comment may point at a line that's no longer in the pull request. Your comments are kept." }"#)
        guard case .failed(let f) = submit else { return XCTFail("expected failed") }
        XCTAssertEqual(f.kind, "http_422")
        XCTAssertTrue(f.display.hasPrefix("GitHub rejected the review"))
        let reply = try decode(GitThreadReplyResult.self, #"{ "ok": false, "error": "empty reply", "message": "Write a reply first." }"#)
        XCTAssertEqual(reply, .failed(GitFailure(error: "empty reply", message: "Write a reply first.")))
        XCTAssertEqual(try decode(GitThreadReplyResult.self, #"{ "ok": true, "message": null }"#), .ok)
    }

    // MARK: composer policy

    func testCanInsertPolicyTruthTable() {
        for readOnly in [false, true] {
            for hasController in [false, true] {
                for accepts in [false, true] {
                    let expected = !readOnly && hasController && accepts
                    XCTAssertEqual(
                        GitComposerPolicy.canInsert(readOnly: readOnly, hasController: hasController, acceptsInput: accepts),
                        expected,
                        "readOnly=\(readOnly) controller=\(hasController) accepts=\(accepts)"
                    )
                }
            }
        }
    }

    func testSendResultMessages() {
        XCTAssertNil(GitSendResult.added.failureMessage)
        XCTAssertEqual(GitSendResult.readOnly.failureMessage, "This chat is read-only.")
        XCTAssertEqual(GitSendResult.rejected.failureMessage, "Couldn't add it to your message.")
    }

    // MARK: session lookup

    func testSessionLookupFindsPaneDirectoryThenProjectRoot() {
        let projects = [
            MantaProject(tmuxSession: "p", defaultCwd: "/root", windows: [
                MantaWindow(index: 0, name: "a", active: true, paneCurrentPath: "/root/wt", opencodeSessionId: "ses_1", worktreePath: nil),
                MantaWindow(index: 1, name: "b", active: false, paneCurrentPath: "", opencodeSessionId: "ses_2", worktreePath: nil),
            ], attached: false, mantaOwned: nil)
        ]
        XCTAssertEqual(GitSessionLookup.cwd(for: "ses_1", in: projects), "/root/wt")
        XCTAssertEqual(GitSessionLookup.cwd(for: "ses_2", in: projects), "/root")
        XCTAssertNil(GitSessionLookup.cwd(for: "ses_gone", in: projects))
        XCTAssertNil(GitSessionLookup.cwd(for: "", in: projects))
    }

    // MARK: review wire

    private let diffJSON = #"""
    {
      "diff": "raw", "headSha": "h1", "stale": false, "error": null, "message": null, "parseFailed": false,
      "files": [
        { "path": "src/a.ts", "added": 2, "removed": 1, "rowCount": 4, "truncated": false, "rows": [
          { "kind": "hunk", "text": "@@ -1,2 +1,3 @@", "oldLine": null, "newLine": null, "anchor": null },
          { "kind": "context", "text": "first", "oldLine": 1, "newLine": 1, "anchor": { "path": "src/a.ts", "line": 1, "side": "both" } },
          { "kind": "added", "text": "+++ heading", "oldLine": null, "newLine": 2, "anchor": { "path": "src/a.ts", "line": 2, "side": "new" } },
          { "kind": "removed", "text": "gone", "oldLine": 2, "newLine": null, "anchor": { "path": "src/a.ts", "line": 2, "side": "old" } }
        ] }
      ],
      "threads": [
        { "id": "t1", "path": "src/a.ts", "line": 1, "side": "LEFT", "resolved": true,
          "comments": [ { "author": "bob", "body": "hmm", "createdAt": "2026-10-01T10:00:00Z" } ],
          "placement": { "at": "row", "file": 0, "row": 1 } },
        { "id": "t2", "path": "gone.ts", "line": 3, "side": "RIGHT", "resolved": false, "comments": [], "placement": { "at": "unplaced" } }
      ],
      "draft": { "headSha": "h1", "verdict": "commented", "body": "", "stale": false, "updatedAt": 5,
        "comments": [ { "id": "c1", "path": "src/a.ts", "line": 2, "side": "new", "body": "nit", "placement": { "at": "row", "file": 0, "row": 2 } } ] }
    }
    """#

    func testDecodeDiffFilesRowsAnchors() throws {
        let r = try decode(GitDiffResult.self, diffJSON)
        let files = try XCTUnwrap(r.files)
        XCTAssertEqual(files.count, 1)
        XCTAssertEqual(files[0].path, "src/a.ts")
        XCTAssertEqual(files[0].rows.map(\.kind), [.hunk, .context, .added, .removed])
        XCTAssertNil(files[0].rows[0].anchor, "a hunk header is not commentable")
        XCTAssertEqual(files[0].rows[2].text, "+++ heading", "header-like content is content")
        XCTAssertEqual(files[0].rows[2].anchor, GitAnchor(path: "src/a.ts", line: 2, side: "new"))
        XCTAssertEqual(files[0].rows[3].anchor, GitAnchor(path: "src/a.ts", line: 2, side: "old"))
        XCTAssertEqual(files[0].rows[1].oldLine, 1)
        XCTAssertEqual(files[0].rows[1].newLine, 1)
        XCTAssertEqual(r.headSha, "h1")
        XCTAssertFalse(r.parseFailed)
    }

    func testDecodePlacementVariantsAndUnknownAt() throws {
        XCTAssertEqual(try decode(GitPlacement.self, #"{ "at": "row", "file": 2, "row": 7 }"#), .row(file: 2, row: 7))
        XCTAssertEqual(try decode(GitPlacement.self, #"{ "at": "file", "file": 3 }"#), .file(3))
        XCTAssertEqual(try decode(GitPlacement.self, #"{ "at": "unplaced" }"#), .unplaced)
        XCTAssertEqual(try decode(GitPlacement.self, #"{ "at": "orbit", "file": 1 }"#), .unplaced, "an unknown placement is never dropped")
        XCTAssertEqual(try decode(GitPlacement.self, #"{ "at": "row", "file": 1 }"#), .unplaced, "a row without its row is unplaced")
        let r = try decode(GitDiffResult.self, diffJSON)
        XCTAssertEqual(r.threads.map(\.placement), [.row(file: 0, row: 1), .unplaced])
        XCTAssertEqual(r.threads[0].attribution, "bob · resolved")
        XCTAssertEqual(r.threads[0].comments.first?.createdAt, "2026-10-01T10:00:00Z")
    }

    func testDecodeTruncatedFile() throws {
        let r = try decode(GitDiffResult.self, #"{ "files": [ { "path": "big.ts", "added": 5000, "removed": 0, "rowCount": 5001, "truncated": true, "rows": [] } ], "threads": [], "draft": null }"#)
        let file = try XCTUnwrap(r.files?.first)
        XCTAssertTrue(file.truncated)
        XCTAssertEqual(file.rowCount, 5001)
        XCTAssertTrue(file.rows.isEmpty)
    }

    func testDecodeDiffWithoutFilesIsOldBox() throws {
        let r = try decode(GitDiffResult.self, #"{ "diff": "raw text", "threads": [], "headSha": "h", "error": null }"#)
        XCTAssertNil(r.files, "no `files` = a box without the structured diff")
        XCTAssertNil(r.draft)
    }

    func testDecodeDraftWithPlacedComments() throws {
        let r = try decode(GitDiffResult.self, diffJSON)
        let draft = try XCTUnwrap(r.draft)
        XCTAssertEqual(draft.verdict, .commented)
        XCTAssertEqual(draft.headSha, "h1")
        XCTAssertFalse(draft.stale)
        XCTAssertEqual(draft.comments, [GitDraftComment(id: "c1", path: "src/a.ts", line: 2, side: "new", body: "nit", placement: .row(file: 0, row: 2))])
    }

    func testDecodeParseFailedFlag() throws {
        let r = try decode(GitDiffResult.self, #"{ "files": [], "threads": [ { "id": "t", "placement": { "at": "unplaced" } } ], "draft": null, "error": null, "parseFailed": true, "message": "Couldn't read this diff." }"#)
        XCTAssertTrue(r.parseFailed)
        XCTAssertNil(r.error, "the forge fetch worked")
        XCTAssertEqual(r.message, "Couldn't read this diff.")
        XCTAssertEqual(r.files?.count, 0)
        XCTAssertEqual(r.threads.count, 1)
    }

    func testDecodeDiffErrorKeepsTheBoxMessage() throws {
        let r = try decode(GitDiffResult.self, #"{ "files": [], "threads": [], "error": "no_pr", "message": "No pull request on this session's branch." }"#)
        XCTAssertEqual(r.error, "no_pr")
        XCTAssertEqual(r.message, "No pull request on this session's branch.")
    }

    func testDraftOpsEncodeTheirPayloads() {
        let add = GitDraftOp.add(path: "a.ts", line: 3, side: "new", body: "x").json
        XCTAssertEqual(add["op"] as? String, "add")
        let comment = add["comment"] as? [String: Any]
        XCTAssertEqual(comment?["path"] as? String, "a.ts")
        XCTAssertEqual(comment?["line"] as? Int, 3)
        XCTAssertEqual(comment?["side"] as? String, "new")
        XCTAssertEqual(comment?["body"] as? String, "x")
        XCTAssertEqual(GitDraftOp.delete(id: "c1").json["op"] as? String, "delete")
        XCTAssertEqual((GitDraftOp.delete(id: "c1").json["comment"] as? [String: String])?["id"], "c1")
        XCTAssertEqual(GitDraftOp.setVerdict(.approved).json["verdict"] as? String, "approved")
        XCTAssertTrue(GitDraftOp.setVerdict(nil).json["verdict"] is NSNull)
        XCTAssertEqual(GitRef.cwd("/r").json["cwd"] as? String, "/r")
        XCTAssertEqual(GitRef.pr(repoKey: "h/o/r", number: 4).json["repoKey"] as? String, "h/o/r")
        XCTAssertEqual(GitRef.pr(repoKey: "h/o/r", number: 4).json["number"] as? Int, 4)
    }

    func testPendingLabel() {
        XCTAssertEqual(ReviewCopy.pendingLabel(1), "1 comment")
        XCTAssertEqual(ReviewCopy.pendingLabel(2), "2 comments")
        XCTAssertEqual(ReviewCopy.pendingLabel(0), "0 comments")
    }

    func testVerdictTitlesAndWireValues() {
        XCTAssertEqual(GitVerdict.allCases.map(\.title), ["Approve", "Request changes", "Comment"])
        XCTAssertEqual(GitVerdict.allCases.map(\.rawValue), ["approved", "changes_requested", "commented"])
    }

    // MARK: draft reconcile

    private func comment(_ id: String, _ placement: GitPlacement? = nil) -> GitDraftComment {
        GitDraftComment(id: id, path: "a.ts", line: 1, side: "new", body: id, placement: placement)
    }

    private func draft(_ comments: [GitDraftComment], head: String = "h1", stale: Bool = false,
                       verdict: GitVerdict? = nil) -> GitDraft {
        GitDraft(headSha: head, verdict: verdict, body: "", comments: comments, stale: stale)
    }

    func testDraftMergeAddKeepsExistingAndPlacesNewAtTap() throws {
        let previous = draft([comment("c1", .row(file: 0, row: 1)), comment("c2", .row(file: 1, row: 4))])
        let response = draft([comment("c1"), comment("c2"), comment("c3")])
        let result = ReviewDraftMerge.merge(previous: previous, response: response, tapped: .row(file: 2, row: 9))
        XCTAssertFalse(result.needsRefetch)
        let placed = try XCTUnwrap(result.draft)
        XCTAssertEqual(placed.comments.map(\.id), ["c1", "c2", "c3"])
        XCTAssertEqual(placed.comments.map(\.placement), [.row(file: 0, row: 1), .row(file: 1, row: 4), .row(file: 2, row: 9)])
    }

    func testDraftMergeFirstCommentWithNoPreviousDraft() throws {
        let result = ReviewDraftMerge.merge(previous: nil, response: draft([comment("c1")]), tapped: .row(file: 0, row: 3))
        XCTAssertFalse(result.needsRefetch)
        XCTAssertEqual(result.draft?.comments.first?.placement, .row(file: 0, row: 3))
    }

    func testDraftMergeDeleteRemovesOnlyThatId() throws {
        let previous = draft([comment("c1", .row(file: 0, row: 1)), comment("c2", .row(file: 1, row: 4))])
        let result = ReviewDraftMerge.merge(previous: previous, response: draft([comment("c2")]), tapped: nil)
        XCTAssertFalse(result.needsRefetch)
        XCTAssertEqual(result.draft?.comments.map(\.id), ["c2"])
        XCTAssertEqual(result.draft?.comments.first?.placement, .row(file: 1, row: 4))
    }

    func testDraftMergeVerdictKeepsAllPlacements() throws {
        let previous = draft([comment("c1", .file(0)), comment("c2", .unplaced)])
        let result = ReviewDraftMerge.merge(previous: previous, response: draft([comment("c1"), comment("c2")], verdict: .approved), tapped: nil)
        XCTAssertFalse(result.needsRefetch)
        XCTAssertEqual(result.draft?.verdict, .approved, "non-comment fields come from the response")
        XCTAssertEqual(result.draft?.comments.map(\.placement), [.file(0), .unplaced])
    }

    func testDraftMergeUnknownIdsOrHeadChangeRequestsRefetch() throws {
        let previous = draft([comment("c1", .row(file: 0, row: 1))])
        // Two unknown ids (another device added comments).
        let many = ReviewDraftMerge.merge(previous: previous, response: draft([comment("c1"), comment("c8"), comment("c9")]), tapped: .row(file: 0, row: 5))
        XCTAssertTrue(many.needsRefetch)
        XCTAssertEqual(many.draft?.comments.first?.placement, .row(file: 0, row: 1), "known comments keep their place")
        // One unknown id but nothing tapped (not an add by this user).
        let stranger = ReviewDraftMerge.merge(previous: previous, response: draft([comment("c1"), comment("c8")]), tapped: nil)
        XCTAssertTrue(stranger.needsRefetch)
        XCTAssertEqual(stranger.draft?.comments.last?.placement, .unplaced)
        // The head moved under the draft.
        let moved = ReviewDraftMerge.merge(previous: previous, response: draft([comment("c1")], head: "h2"), tapped: nil)
        XCTAssertTrue(moved.needsRefetch)
        let flipped = ReviewDraftMerge.merge(previous: previous, response: draft([comment("c1")], stale: true), tapped: nil)
        XCTAssertTrue(flipped.needsRefetch)
        XCTAssertTrue(flipped.draft?.stale ?? false)
    }

    func testDraftMergeNullResponseClearsDraftWithoutRefetch() {
        let previous = draft([comment("c1", .row(file: 0, row: 1))])
        let result = ReviewDraftMerge.merge(previous: previous, response: nil, tapped: nil)
        XCTAssertNil(result.draft)
        XCTAssertFalse(result.needsRefetch)
    }

    // MARK: note index

    func testNoteIndexGroupsByPlacementWithDeterministicRowIDs() throws {
        let r = try decode(GitDiffResult.self, diffJSON)
        let index = ReviewNoteIndex(threads: r.threads, draft: r.draft)
        XCTAssertEqual(ReviewNoteIndex.rowID(file: 0, row: 1), "0:1")
        XCTAssertEqual(index.rowThreads["0:1"]?.map(\.id), ["t1"])
        XCTAssertEqual(index.rowDrafts["0:2"]?.map(\.id), ["c1"])
        XCTAssertEqual(index.unplacedThreads.map(\.id), ["t2"])
        XCTAssertTrue(index.hasUnplaced)
        XCTAssertFalse(ReviewNoteIndex(threads: [], draft: nil).hasUnplaced)
    }

    // MARK: rate-limited review read + lossy decode

    func testRateLimitedEmptyIsOnlyStaleNoFilesNoError() throws {
        XCTAssertTrue(try decode(GitDiffResult.self, #"{ "files": [], "stale": true, "error": null, "threads": [] }"#).isRateLimitedEmpty)
        XCTAssertFalse(try decode(GitDiffResult.self, #"{ "files": [], "stale": false, "error": null }"#).isRateLimitedEmpty, "a real empty diff")
        XCTAssertFalse(try decode(GitDiffResult.self, #"{ "files": [], "stale": true, "error": "no_pr" }"#).isRateLimitedEmpty)
        XCTAssertFalse(try decode(GitDiffResult.self, #"{ "files": [], "stale": true, "parseFailed": true }"#).isRateLimitedEmpty)
        XCTAssertFalse(try decode(GitDiffResult.self, #"{ "stale": true }"#).isRateLimitedEmpty, "no files key = an older box")
    }

    func testOneMalformedElementDoesNotDropTheList() throws {
        let r = try decode(GitDiffResult.self, #"""
        { "files": [ { "path": "a.ts", "rows": [ { "kind": "added", "text": "x" }, 7 ] }, { "nope": 1 } ],
          "threads": [ { "id": "t1" }, { "path": "no-id" }, { "id": "t2" } ],
          "draft": { "comments": [ { "id": "c1" }, { "body": "no id" } ] } }
        """#)
        XCTAssertEqual(r.files?.map(\.path), ["a.ts"])
        XCTAssertEqual(r.files?.first?.rows.count, 1)
        XCTAssertEqual(r.threads.map(\.id), ["t1", "t2"])
        XCTAssertEqual(r.draft?.comments.map(\.id), ["c1"])
    }
}
