import ImageIO
import SwiftUI
import UIKit

// ===========================================================================
// A project's Files on the phone: one folder per screen, and the viewer.
// ===========================================================================

struct FolderScreen: View {
    let slug: String
    let projectName: String
    /// nil: the project's own folder.
    let folder: String?

    @Environment(\.colorScheme) private var colorScheme
    @StateObject private var model: FolderModel
    @State private var query = ""

    init(slug: String, projectName: String, root: String?, folder: String?) {
        self.slug = slug
        self.projectName = projectName
        self.folder = folder
        _model = StateObject(wrappedValue: FolderModel(
            projectName: projectName, root: root, folder: folder, api: .live(slug: slug)))
    }

    private var tokens: Tokens { Tokens.scheme(colorScheme) }
    private var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }

    var body: some View {
        List {
            if searching {
                results
            } else {
                contents
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(tokens.canvas)
        .navigationTitle(folder.map { ($0 as NSString).lastPathComponent } ?? "Files")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find a file")
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .refreshable { await reload() }
        .task { await model.load() }
        // Again once the box has said where the project is: there was nothing to search before.
        .task(id: [query, model.root ?? ""]) {
            if searching {
                do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
            }
            await model.search(query)
        }
    }

    private func reload() async {
        await model.load()
        await model.search(query)
    }

    @ViewBuilder
    private var contents: some View {
        Section {
            if let problem = model.problem {
                problemRow(problem.text, retry: problem.canRetry)
            }
            if model.isLoading {
                spinner
            }
            if let line = model.emptyLine {
                note(line)
            }
        } header: {
            if let path = model.path {
                Text(FilesRules.shownPath(path))
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
                    .textCase(nil)
            }
        }
        if let rows = model.rows, !rows.isEmpty {
            Section {
                ForEach(rows) { row($0) }
                if let more = model.moreLine {
                    note(more)
                }
            }
        }
    }

    @ViewBuilder
    private var results: some View {
        if let problem = model.searchProblem {
            problemRow(problem, retry: true)
        } else if let line = model.noMatchLine {
            note(line)
        } else if let matches = model.matches {
            ForEach(matches) { row($0) }
        } else if model.root == nil, let problem = model.problem {
            // The project's folder was never read, so there is nothing to search.
            problemRow(problem.text, retry: problem.canRetry)
        } else {
            spinner
        }
    }

    private func row(_ row: FileRow) -> some View {
        NavigationLink(value: row.isFolder
            ? HomeRoute.files(slug: slug, name: projectName, root: model.root, folder: row.path)
            : HomeRoute.file(path: row.path)) {
            HStack(spacing: Metrics.spacing.sp3) {
                Image(systemName: row.isFolder ? "folder" : "doc")
                    .foregroundColor(tokens.tx3)
                    .accessibilityLabel(row.isFolder ? "Folder" : "File")
                VStack(alignment: .leading, spacing: Metrics.spacing.spPx) {
                    Text(row.name)
                        .font(.manta(size: Metrics.type.body, weight: .medium))
                        .foregroundColor(tokens.tx1)
                    if let detail = row.detail {
                        Text(detail)
                            .font(.manta(size: Metrics.type.small))
                            .foregroundColor(tokens.tx3)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let mark = row.mark {
                    Text(mark.letter)
                        .font(.manta(size: Metrics.type.small, weight: .semibold))
                        .foregroundColor(mark == .added ? tokens.ok : tokens.warn)
                        .accessibilityLabel(mark.spoken)
                }
            }
            .accessibilityElement(children: .combine)
        }
        .listRowBackground(tokens.card)
    }

    private var spinner: some View {
        ProgressView()
            .accessibilityLabel("Loading")
            .frame(maxWidth: .infinity)
            .listRowBackground(Color.clear)
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(.manta(size: Metrics.type.body))
            .foregroundColor(tokens.tx3)
            .listRowBackground(Color.clear)
    }

    private func problemRow(_ text: String, retry: Bool) -> some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            Text(text)
                .font(.manta(size: Metrics.type.body))
                .foregroundColor(tokens.tx2)
            if retry {
                Button("Try again") { Task { await reload() } }
                    .buttonStyle(.borderless)
            }
        }
        .listRowBackground(Color.clear)
    }
}

/// Text with line numbers, rendered Markdown, an image, or the iPhone's preview.
struct FileViewerScreen: View {
    /// Pushes the file a Markdown link names.
    let open: @MainActor (HomeRoute) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL
    @StateObject private var model: FileModel
    @State private var note: String?
    @State private var fetching: Task<Void, Never>?

    init(path: String, open: @escaping @MainActor (HomeRoute) -> Void) {
        self.open = open
        _model = StateObject(wrappedValue: FileModel(path: path, api: .live))
    }

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(tokens.canvas)
            .navigationTitle(model.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    if model.copyText != nil {
                        Button { copy() } label: { Label("Copy", systemImage: "doc.on.doc") }
                    }
                    // A file that can't be shown offers Share in its own place, below.
                    if let url = model.shareURL, !offersShareInBody {
                        Button { share(url) } label: { Label("Share", systemImage: "square.and.arrow.up") }
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                if let note {
                    Text(note)
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.tx2)
                        .padding(Metrics.spacing.sp3)
                        .frame(maxWidth: .infinity)
                        .background(tokens.card)
                }
            }
            .task { await model.load() }
            // A share sheet must not open over a screen the person has left.
            .onDisappear { fetching?.cancel() }
    }

    private var offersShareInBody: Bool {
        switch model.content {
        case .binary, .tooLarge: return true
        default: return false
        }
    }

    @ViewBuilder
    private var content: some View {
        switch model.content {
        case .loading:
            ProgressView().accessibilityLabel("Loading")
        case .text(let lines):
            CodeLines(lines: lines, tokens: tokens)
        case .markdown(let text):
            ScrollView {
                MantaProse(text: text, tokens: tokens, linksThroughOpenURL: true)
                    .padding(.vertical, Metrics.spacing.sp3)
            }
            .environment(\.openURL, OpenURLAction { url in
                MainActor.assumeIsolated { follow(url) }
                return .handled
            })
        case .image:
            if let url = model.shareURL {
                FileImage(url: url, name: model.name, tokens: tokens)
            }
        case .preview:
            if let url = model.shareURL {
                QuickLookPreview(urls: [url], startIndex: 0)
            }
        case .empty:
            centered { message("Empty file") }
        case .binary:
            centered {
                message("Binary file")
                detail("\(model.name) can’t be shown as text")
                shareButton
            }
        case .tooLarge(let bytes):
            centered {
                message("Too large to preview")
                detail("\(model.name) is \(size(bytes)) · the limit is \(size(FileModel.previewLimit))")
                shareButton
            }
        case .failed(let text):
            centered {
                message(text)
                Button("Try again") { Task { await model.load() } }
                    .buttonStyle(.bordered)
            }
        }
    }

    private func centered(@ViewBuilder _ content: () -> some View) -> some View {
        ScrollView {
            VStack(spacing: Metrics.spacing.sp3) { content() }
                .multilineTextAlignment(.center)
                .padding(Metrics.spacing.sp6)
                .frame(maxWidth: .infinity)
        }
    }

    private func message(_ text: String) -> some View {
        Text(text)
            .font(.manta(size: Metrics.type.body, weight: .medium))
            .foregroundColor(tokens.tx1)
    }

    private func detail(_ text: String) -> some View {
        Text(text)
            .font(.manta(size: Metrics.type.small))
            .foregroundColor(tokens.tx3)
    }

    private func size(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .memory)
    }

    @ViewBuilder
    private var shareButton: some View {
        if model.sharing {
            ProgressView().accessibilityLabel("Getting the file")
        } else {
            Button {
                fetching = Task {
                    guard let url = await model.fetchForSharing(), !Task.isCancelled else { return }
                    share(url)
                }
            } label: {
                Label("Share", systemImage: "square.and.arrow.up")
            }
            .buttonStyle(.bordered)
        }
        if let problem = model.shareProblem {
            Text(problem)
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.danger)
        }
    }

    private func share(_ url: URL) {
        guard let top = ArtifactPresenter.topMost(from: nil) else {
            say("Couldn’t open the share sheet.")
            return
        }
        ArtifactPresenter.share(url: url, from: top) { _ in }
    }

    private func copy() {
        guard let text = model.copyText else { return }
        UIPasteboard.general.string = text
        say("Copied to the clipboard.")
    }

    private func say(_ text: String) {
        note = text
        UIAccessibility.post(notification: .announcement, argument: text)
    }

    private func follow(_ url: URL) {
        // A page of this box opens in the app, as everywhere.
        if PagePresenter.open(url: url) { return }
        switch FileLink.of(url, from: model.path) {
        case .web:
            openURL(url) { accepted in
                if !accepted { say("Couldn’t open the link.") }
            }
        case .file(let path):
            open(.file(path: path))
        case .unsupported(let link):
            say("Couldn’t open \(link)")
        }
    }
}

/// Line numbers beside each line; long lines wrap. Only the lines on screen are built.
private struct CodeLines: View {
    let lines: [FileLine]
    let tokens: Tokens

    private var font: Font { .manta(size: Metrics.type.xs, design: .monospaced) }

    var body: some View {
        let widest = String(lines.last(where: { $0.number != nil })?.number ?? 1)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(lines) { line in
                    HStack(alignment: .firstTextBaseline, spacing: Metrics.spacing.sp2) {
                        // The widest number, hidden, holds the column at every text size.
                        Text(widest)
                            .hidden()
                            .overlay(alignment: .trailing) {
                                Text(line.number.map(String.init) ?? "").foregroundColor(tokens.tx4)
                            }
                        Text(line.text.isEmpty ? " " : line.text)
                            .foregroundColor(tokens.tx1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .font(font)
                    .accessibilityElement(children: .combine)
                }
            }
            .padding(Metrics.spacing.sp3)
        }
    }
}

/// An image from the box, decoded no larger than a screen needs.
private struct FileImage: View {
    let url: URL
    let name: String
    let tokens: Tokens

    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                ScrollView {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .accessibilityLabel(name)
                }
            } else if failed {
                Text("Couldn’t show this image.")
                    .font(.manta(size: Metrics.type.body))
                    .foregroundColor(tokens.tx2)
            } else {
                ProgressView().accessibilityLabel("Loading")
            }
        }
        .task {
            image = await Self.decode(url)
            failed = image == nil
        }
    }

    nonisolated private static func decode(_ url: URL) async -> UIImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 4096,
        ]
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }
}
