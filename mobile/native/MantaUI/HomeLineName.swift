import SwiftUI

/// What Home's question cards need to name their side chat.
struct HomeLineLinks {
    /// By decision key.
    let found: [String: AskPlace]
    let look: @MainActor (Decision) async -> Void
    let open: @MainActor (LineDoor) -> Void
}

/// The side chat a question belongs to, by name. A box that sends no title gets no link.
struct HomeLineName: View {
    let place: AskPlace
    let tokens: Tokens
    let open: @MainActor (LineDoor) -> Void

    var body: some View {
        if let title = place.title, !title.isEmpty {
            Button { open(LineDoor.of(.line(place))) } label: {
                Text("\(title) ›")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.accentTx)
                    .multilineTextAlignment(.leading)
                    .frame(minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
        }
    }
}
