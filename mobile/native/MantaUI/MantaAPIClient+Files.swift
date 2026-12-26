import Foundation

// The box calls behind a project's Files. All of them read.

extension FilesAPI {
    static func live(slug: String) -> FilesAPI {
        FilesAPI(
            root: {
                // The same place the project's Sessions come from: the folder of its own conversation.
                let api = MantaAPIClient.live()
                let found = try await api.openProjectChat(slug)
                guard let folder = try await ProjectSessions.folder(
                    projects: api.projects(), tmuxSession: found.tmuxSession, windowIndex: found.windowIndex)
                else { throw MantaError.server("That conversation couldn’t be opened") }
                return folder
            },
            list: { folder in
                try await MantaAPIClient.live().callRequired("fs:list", args: [["dir": folder]], as: FileListing.self)
            },
            changes: { root in
                try await MantaAPIClient.live().callRequired("fs:git-status", args: [["root": root]], as: FileGitStatus.self)
            },
            find: { query, root in try await MantaAPIClient.live().findFiles(query: query, directory: root) }
        )
    }
}

extension FileAPI {
    static let live = FileAPI(download: { path, destination, limit in
        do {
            try await MantaAPIClient.live().downloadPeekFile(path: path, to: destination, maxBytes: limit)
        } catch TranscriptFileFailure.tooLarge(let bytes) {
            throw FileTooLarge(bytes: bytes)
        }
    })
}
