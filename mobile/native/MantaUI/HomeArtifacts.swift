import SwiftUI
import UIKit

// ===========================================================================
// One thing an agent made, as Home's "Ready for you" and Artifacts draw it, and
// what its button does: Copy, Open, Download or Read. A press ends with its
// result on the row, or the reason it failed.
// ===========================================================================

struct ArtifactReading: Identifiable, Equatable {
    let id: String
    let title: String
    let body: String
}

@MainActor
final class ArtifactPresser: ObservableObject {
    @Published private(set) var notes: [String: String] = [:]
    @Published private(set) var errors: [String: String] = [:]
    @Published private(set) var busy: Set<String> = []
    @Published var reading: ArtifactReading?
    @Published var preview: PreviewFile?
    private var api: MantaAPIClient { .live() }

    struct PreviewFile: Identifiable {
        let url: URL
        var id: String { url.path }
    }

    func run(_ row: ReadyArtifact, onSeen: @escaping @MainActor () async -> Void = {}) async {
        if busy.contains(row.id) { return }
        busy.insert(row.id)
        defer { busy.remove(row.id) }
        notes[row.id] = nil
        errors[row.id] = nil
        do {
            try await perform(row, onSeen: onSeen)
            await onSeen()
        } catch {
            errors[row.id] = HomeErrors.words(error)
        }
    }

    private func perform(_ row: ReadyArtifact, onSeen: @escaping @MainActor () async -> Void) async throws {
        switch row.action {
        case "copy":
            let got = try await api.artifactContent(id: row.id).content
            guard got.availability == "available", let body = got.body else {
                throw MantaError.server("The text isn’t there any more.")
            }
            UIPasteboard.general.string = body
            notes[row.id] = "Copied to the clipboard."
            UIAccessibility.post(notification: .announcement, argument: "Copied to the clipboard.")
            try await markSeen(row)
        case "open":
            // A page opens in the app; its viewer says when it can't and marks it seen.
            if row.kind == "page" {
                let shown = PagePresenter.open(.artifact(id: row.id, title: row.title), onClose: { Task { await onSeen() } })
                if !shown { throw MantaError.server("Couldn’t open the page.") }
                return
            }
            guard let address = row.url, let url = URL(string: address) else {
                throw MantaError.server("This link has no address.")
            }
            if let expires = row.expiresAt, expires <= Date().timeIntervalSince1970 * 1000 {
                throw MantaError.server("This link has expired.")
            }
            if !PagePresenter.open(url: url) {
                guard await UIApplication.shared.open(url) else { throw MantaError.server("Couldn’t open the link.") }
            }
            try await markSeen(row)
        case "download":
            let got = try await api.artifactContent(id: row.id).content
            guard got.availability == "available" else {
                throw MantaError.server(got.availability == "expired" ? "This file has expired." : "The file isn’t there any more.")
            }
            guard let path = got.file?.path else { throw MantaError.server("The box didn’t say where this file is.") }
            let data = try await api.peekFile(path: path)
            let name = got.file?.name ?? (path as NSString).lastPathComponent
            let url = FileManager.default.temporaryDirectory.appendingPathComponent((name as NSString).lastPathComponent)
            try data.write(to: url)
            preview = PreviewFile(url: url)
            try await markSeen(row)
        case "read":
            let got = try await api.artifactContent(id: row.id, markSeen: true).content
            guard got.availability == "available", let body = got.body else {
                throw MantaError.server("The report isn’t there any more.")
            }
            reading = ArtifactReading(id: row.id, title: row.title, body: body)
        default:
            throw MantaError.server("Update the app to open this.")
        }
    }

    /// A failure here says so, since the action itself did happen.
    private func markSeen(_ row: ReadyArtifact) async throws {
        do {
            try await api.artifactSeen(id: row.id)
        } catch {
            throw MantaError.server("It worked, but it couldn’t be cleared from Ready: \(HomeErrors.words(error))")
        }
    }
}

struct ArtifactRowView: View {
    let row: ReadyArtifact
    /// Shown where the list mixes projects.
    let showProject: Bool
    @ObservedObject var actions: ArtifactPresser
    let tokens: Tokens
    var onSeen: @MainActor () async -> Void = {}
    /// The card under a reply puts the button under the words at accessibility text sizes.
    var stacksWhenLarge = false
    @Environment(\.dynamicTypeSize) private var typeSize

    private var label: String {
        switch row.action {
        case "copy": return "Copy"
        case "open": return "Open"
        case "download": return "Download"
        case "read": return "Read"
        default: return "Open"
        }
    }

    private var icon: String {
        switch row.action {
        case "copy": return "doc.on.doc"
        case "download": return "arrow.down.to.line"
        case "read": return "eye"
        default: return row.kind == "page" ? "arrow.up.left.and.arrow.down.right" : "arrow.up.right.square"
        }
    }

    /// A routine's report leads with the routine's name.
    private var title: String { row.source == "routine" ? row.routineName ?? row.title : row.title }

    private var subtitle: String {
        let who = row.agentName ?? row.agent
        let second = title != row.title ? row.title : nil
        return [showProject ? row.projectName : nil, second, who].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if stacksWhenLarge && typeSize.isAccessibilitySize {
                HomeRow(title: title, subtitle: subtitle, tokens: tokens) { EmptyView() } trailing: { EmptyView() }
                    .accessibilityElement(children: .combine)
                button
                    .padding(.horizontal, Metrics.spacing.sp3)
                    .padding(.bottom, Metrics.spacing.sp3)
            } else {
                HomeRow(title: title, subtitle: subtitle, tokens: tokens) { EmptyView() } trailing: { button }
            }
            if let note = actions.notes[row.id] {
                line(note, tokens.tx3)
            }
            if let error = actions.errors[row.id] {
                line(error, tokens.danger)
            }
        }
    }

    private var button: some View {
        HomeSecondaryButton(title: label, icon: icon, tokens: tokens, disabled: actions.busy.contains(row.id)) {
            Task { await actions.run(row, onSeen: onSeen) }
        }
        .accessibilityLabel("\(label) \(title)")
    }

    private func line(_ text: String, _ color: Color) -> some View {
        Text(text)
            .font(.manta(size: Metrics.type.small))
            .foregroundColor(color)
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp2)
    }
}

struct ArtifactReadingSheet: View {
    let reading: ArtifactReading
    let tokens: Tokens
    let onClose: () -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                MantaProse(text: reading.body, tokens: tokens)
                    .padding(Metrics.spacing.sp4)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(tokens.canvas)
            .navigationTitle(reading.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
        }
    }
}

/// Read and Download's screens, hung on whichever list shows the rows.
struct ArtifactPresentations: ViewModifier {
    @ObservedObject var actions: ArtifactPresser
    let tokens: Tokens

    func body(content: Content) -> some View {
        content
            .sheet(item: $actions.reading) { reading in
                ArtifactReadingSheet(reading: reading, tokens: tokens) { actions.reading = nil }
            }
            .background(
                Color.clear.fullScreenCover(item: $actions.preview) { file in
                    QuickLookPreview(urls: [file.url], startIndex: 0).ignoresSafeArea()
                        .overlay(alignment: .topLeading) {
                            Button("Close") { actions.preview = nil }.padding()
                        }
                }
            )
    }
}
