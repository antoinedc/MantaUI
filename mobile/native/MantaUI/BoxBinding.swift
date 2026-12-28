import Foundation

// ===========================================================================
// One paired box, as one value. What is bound to it is sent only while the
// phone is still paired exactly that way: every request checks first.
// Foundation-only, unit-tested on Linux.
// ===========================================================================

/// Built from one read of the stored pairing (id, address, token); the client made with it has that
/// address and token and no other.
struct BoxBinding: Sendable {
    let boxId: String
    /// True only while the stored pairing equals the one this was built from.
    let isPaired: @Sendable () -> Bool

    func check() throws {
        guard isPaired() else { throw BoxChanged() }
    }
}

/// The phone was re-paired or unpaired: the request was not made, and what was to be sent stays as it was.
struct BoxChanged: Error {}

extension HomeAPI {
    func bound(to box: BoxBinding) -> HomeAPI {
        HomeAPI(
            home: { try box.check(); return try await home() },
            project: { try box.check(); return try await project($0) },
            needs: { try box.check(); return try await needs() },
            ready: { try box.check(); return try await ready($0) },
            send: { try box.check(); return try await send($0) },
            dismiss: { try box.check(); return try await dismiss($0) },
            looked: { try box.check(); try await looked($0, $1) },
            question: { try box.check(); return try await question($0) })
    }
}

extension VoiceTransport {
    /// `join` is work on the phone: the upload after it checks for itself.
    func bound(to box: BoxBinding) -> VoiceTransport {
        var bound = VoiceTransport(
            upload: { try box.check(); return try await upload($0, $1) },
            transcribe: { try box.check(); return try await transcribe($0) },
            join: join,
            send: { try box.check(); try await send($0) })
        bound.conversation = { try box.check(); return try await conversation($0) }
        return bound
    }
}
