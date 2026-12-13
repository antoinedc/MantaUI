import Foundation

// ===========================================================================
// Background receipts — the two RPC members (spec §4). Both ride the ordinary
// authenticated `/rpc/<channel>` transport; an older box answers
// "unknown rpc channel", which the store reads as "this box has none".
// ===========================================================================

/// What the receipts store depends on, so it is testable with a fake (the live client conforms below).
protocol BackgroundAPI: Sendable {
    func backgroundList(_ input: BackgroundListInput) async throws -> BackgroundListReply
    func backgroundDetail(_ input: BackgroundDetailInput) async throws -> BackgroundDetailReply
}

extension MantaAPIClient: BackgroundAPI {

    /// `background:list` — one page of a scope's receipts, newest first (25), plus the scope-wide failed count.
    /// A reply that is not the §4 shape THROWS (a decoding error); a refusal (`{ok:false, code}`) is a value.
    func backgroundList(_ input: BackgroundListInput) async throws -> BackgroundListReply {
        try await callRequired("background:list", args: input.args, as: BackgroundListReply.self)
    }

    /// `background:detail` — the full original text of one receipt in the same scope.
    func backgroundDetail(_ input: BackgroundDetailInput) async throws -> BackgroundDetailReply {
        try await callRequired("background:detail", args: input.args, as: BackgroundDetailReply.self)
    }
}
