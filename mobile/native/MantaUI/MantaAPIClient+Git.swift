import Foundation

// ===========================================================================
// WS05 — the forge channels, exactly as the desktop calls them
// (`src/renderer/api/httpApi.ts`, handlers `src/server/rpc.mjs` → `forge/index.mjs`).
// One JSON object in `args[0]`. The box's additive view fields (`view`, `files`,
// `message`, inbox row fields) are decoded by the types in `GitForgeModels.swift`.
//
// Every read is `callRequired`: a missing result is an error, never an empty
// "nothing here" answer.
// ===========================================================================

extension MantaAPIClient {

    /// `forge:diff` — the diff rows, placed threads and the reconciled draft, in
    /// one call.
    func forgeDiff(_ ref: GitRef) async throws -> GitDiffResult {
        try await callRequired("forge:diff", args: [ref.json], as: GitDiffResult.self)
    }

    /// `forge:draft-comment` — add / delete a draft comment or set the verdict.
    func forgeDraftComment(_ ref: GitRef, op: GitDraftOp) async throws -> GitDraftCommentResult {
        var input = ref.json
        for (key, value) in op.json { input[key] = value }
        return try await callRequired("forge:draft-comment", args: [input], as: GitDraftCommentResult.self)
    }

    /// `forge:draft-submit` — flush the whole draft as ONE review.
    func forgeDraftSubmit(_ ref: GitRef, verdict: GitVerdict?) async throws -> GitDraftSubmitResult {
        var input = ref.json
        if let verdict { input["verdict"] = verdict.rawValue }
        return try await callRequired("forge:draft-submit", args: [input], as: GitDraftSubmitResult.self)
    }

    /// `forge:thread-reply` — posts at once (never buffered).
    func forgeThreadReply(_ ref: GitRef, threadId: String, body: String) async throws -> GitThreadReplyResult {
        var input = ref.json
        input["threadId"] = threadId
        input["body"] = body
        return try await callRequired("forge:thread-reply", args: [input], as: GitThreadReplyResult.self)
    }
}
