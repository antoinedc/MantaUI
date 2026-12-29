import Combine
import UIKit

// ===========================================================================
// The list of asks on the wire, and the live wiring of `AsksStore`.
// ===========================================================================

private struct AsksSeenResult: Decodable { var ok: Bool }

extension MantaAPIClient {
    func asksList(project: String) async throws -> AsksList {
        try await callRequired("asks:list", args: [["project": project]], as: AsksList.self, failOnServerError: true)
    }

    func asksSeen(ask: String) async throws {
        let written = try await callRequired("asks:seen", args: [["ask": ask]], as: AsksSeenResult.self,
                                             failOnServerError: true)
        if !written.ok { throw MantaError.server("Your box didn’t take it") }
    }

    /// `asks:find`: the box answers null when nothing matches.
    func asksFind(_ lookup: AskLookup) async throws -> AskPlace? {
        let input: [String: Any]
        switch lookup {
        case .session(let id): input = ["sessionId": id]
        case .question(let id): input = ["question": id]
        }
        return try await call("asks:find", args: [input], as: AskPlace.self, failOnServerError: true)
    }
}

extension AsksAPI {
    /// The client is built on every call, so a re-paired phone reads the box it is paired with now.
    @MainActor
    static func live(capabilities: BoxCapabilitiesStore = .shared) -> AsksAPI {
        AsksAPI(
            box: { KeychainCredentialStore.shared.boxId ?? "" },
            supported: {
                if capabilities.has(.sideChats) == nil { await capabilities.refresh() }
                return capabilities.has(.sideChats)
            },
            list: { try await MantaAPIClient.live().asksList(project: $0) },
            seen: { try await MantaAPIClient.live().asksSeen(ask: $0) },
            find: { try await MantaAPIClient.live().asksFind($0) })
    }
}

/// Re-reads the store on `asks.changed`, on reconnect, on return to the foreground and when what the box can do
/// changes. It lives as long as the store, not the view: a line pushed over the page still hears changes.
@MainActor
final class AsksEvents {
    private let eventStore: MantaEventStore
    private let registration: MantaRawFrameRegistration
    private var subscriptions: Set<AnyCancellable> = []

    init(store: AsksStore, eventStore: MantaEventStore, capabilities: BoxCapabilitiesStore) {
        self.eventStore = eventStore
        registration = eventStore.addRawFrameHandler(kinds: ["asks.changed"]) { [weak store] frame in
            let hint = (try? frame.decodedPayload(AsksChangedHint.self)) ?? nil
            Task { await store?.changed(hint) }
        }
        eventStore.$connectionState.dropFirst().removeDuplicates().filter { $0 == .connected }
            .map { _ in () }
            .merge(with: NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)
                .map { _ in () })
            // An updated box is read without waiting for a change.
            .merge(with: capabilities.$state.dropFirst().map { $0.known?.has(.sideChats) }
                .removeDuplicates().map { _ in () })
            // `@Published` fires before the value is set: read on the next turn.
            .receive(on: DispatchQueue.main)
            .sink { [weak store] in Task { await store?.load() } }
            .store(in: &subscriptions)
    }

    deinit {
        let registration = registration
        let eventStore = eventStore
        Task { @MainActor in eventStore.removeRawFrameHandler(registration) }
    }
}

private struct WeakAsksStore { weak var store: AsksStore? }

extension AsksStore {
    private static var open: [String: WeakAsksStore] = [:]

    /// The project page and the lines pushed over it share one store, so they are one visit. It goes when the last
    /// screen holding it goes.
    static func live(project: String, eventStore: MantaEventStore,
                     capabilities: BoxCapabilitiesStore = .shared) -> AsksStore {
        if let store = open[project]?.store { return store }
        let store = AsksStore(project: project, api: .live(capabilities: capabilities))
        store.events = AsksEvents(store: store, eventStore: eventStore, capabilities: capabilities)
        open[project] = WeakAsksStore(store: store)
        return store
    }
}
