// swift-tools-version: 6.0
//
// A LINUX-BUILDABLE VIEW OF THE APP'S PURE LOGIC.
//
// This package does not own any source. It lists a subset of the iOS app target's
// existing files — the ones that import nothing but Foundation — so they can be
// compiled and unit-tested headlessly with `swift test`, in Docker, on a machine
// with no Xcode. The Xcode project (generated from project.yml by xcodegen) still
// compiles the very same files for the app; this is a second, parallel view of
// them, not a fork.
//
// WHY: there is no Swift toolchain on the Linux dev box, so an agent working there
// otherwise cannot compile or test ANY Swift, and every change round-trips through
// a Mac. That loop is slow enough that logic regressions ship. Most of the testable
// logic needs a Mac only by accident of where it lives.
//
// The module is deliberately named `MantaUI` so the existing tests' `@testable
// import MantaUI` resolves unchanged. It is a separate build from the Xcode target
// of the same name; they never link together.
//
// NO `platforms:` CLAUSE ON PURPOSE — declaring an iOS platform would make this
// unbuildable on Linux, which is the entire point of the package.
//
// TO ADD A FILE: append it to `sources` and run ./verify.sh. If it fails to build,
// it depends on UIKit/SwiftUI (directly or through another type) and does not
// belong here. Never edit a source file to make it fit.

import PackageDescription

let package = Package(
    name: "MantaCore",
    products: [
        .library(name: "MantaUI", targets: ["MantaUI"])
    ],
    dependencies: [
        // The parser the app's Markdown renderer uses (same version as project.yml).
        .package(url: "https://github.com/swiftlang/swift-markdown.git", exact: "0.8.0")
    ],
    targets: [
        .target(
            name: "MantaUI",
            dependencies: [.product(name: "Markdown", package: "swift-markdown")],
            path: "MantaUI",
            sources: [
                "AccountsModels.swift",
                "AccountsSignInModels.swift",
                "ArtifactAgentFileModel.swift",
                "ArtifactModels.swift",
                "ArtifactPresentation.swift",
                "BackgroundJobProgress.swift",
                "BackgroundMessages.swift",
                "BoxCapabilities.swift",
                "BoxDevicesModels.swift",
                "BoxPairingModels.swift",
                "ChatCardLogic.swift",
                "ChatCardModels.swift",
                "ChatJSON.swift",
                "ChatModel.swift",
                "ChatThreadLogic.swift",
                "CloneFromGitHubLogic.swift",
                "CloneFromGitHubSignInLogic.swift",
                "ComposerInsertion.swift",
                "ComposerModels.swift",
                "ComposerTypeahead.swift",
                "ExtensionsModels.swift",
                "GitForgeModels.swift",
                "HandoffModels.swift",
                "InboxModels.swift",
                "LineRules.swift",
                "MantaError.swift",
                "MantaModels.swift",
                "MantaNavigationModels.swift",
                "MantaPairingModels.swift",
                "MantaStreamModels.swift",
                "ModelsBoxBinding.swift",
                "ModelsWire.swift",
                "NotificationAnswer.swift",
                "NotificationOutcome.swift",
                "UsageAlertsLogic.swift",
                "UsageResumeLogic.swift",
                "ModelRecents.swift",
                "PendingPrompt.swift",
                "ProviderConnectionModels.swift",
                "ProviderEndpointModels.swift",
                "ProviderOAuthLease.swift",
                "SearchModels.swift",
                "SessionCloseLogic.swift",
                "SessionCreateLogic.swift",
                "SessionForgeModels.swift",
                "SessionModeLogic.swift",
                "SessionModels.swift",
                "SessionRouteLogic.swift",
                "SessionSwitcherLogic.swift",
                "SessionTreeModels.swift",
                "SettingsAppearance.swift",
                "SettingsNotificationModels.swift",
                "SettingsUpdatesModels.swift",
                "SettingsWireModels.swift",
                "TranscriptDisplayOptions.swift",
                "TranscriptLinkify.swift",
                "TranscriptLinkifyEngine.swift",
                "TranscriptMediaModel.swift",
                "TranscriptTurns.swift",
                "TranscriptViewModels.swift",
                "UpgradeModels.swift",
                "UsageMeters.swift",
                "UserPromptClamp.swift",
                "VoiceGesture.swift",
                "VoiceOutbox.swift",
                "BoxBinding.swift",
                "VoiceRecorder.swift",
                "Waveform.swift",
                "WebhookModels.swift",
                "WidgetModels.swift",
                "HomeWords.swift",
                "SettingsOnPhone.swift",
                "HomeNavigation.swift",
                "HomeModel.swift",
                "HomeAnswers.swift",
                "AnswerSender.swift",
                "NeedsCards.swift",
                "WorkModels.swift",
                "WorkWords.swift",
                "PageModels.swift",
                "FileBrowsing.swift",
                "ProseSafety.swift",
                "ArtifactMatch.swift",
                "RoutineCardModels.swift",
                "TaskWords.swift",
                "StepWords.swift",
                "TaskPills.swift",
                "AskModels.swift",
                "AskWords.swift",
                "AsksStore.swift",
                "AskPage.swift",
            ],
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "MantaUITests",
            dependencies: ["MantaUI"],
            path: "MantaUITests",
            sources: [
                "AccountsSignInTests.swift",
                "AccountsTests.swift",
                "ArtifactAgentFileTests.swift",
                "ArtifactPresentationTests.swift",
                "ArtifactWireTests.swift",
                "BackgroundJobProgressTests.swift",
                "BackgroundMessagesTests.swift",
                "BoxCapabilitiesTests.swift",
                "BoxViewFixture.swift",
                "BoxViewFixtureParityTests.swift",
                "ChatCardsTests.swift",
                "ChatThreadTests.swift",
                "CloneFromGitHubTests.swift",
                "ComposerInsertionTests.swift",
                "ComposerModelsTests.swift",
                "ComposerTypeaheadTests.swift",
                "GitForgeTests.swift",
                "GitHubDeviceSignInTests.swift",
                "HandoffModelsTests.swift",
                "InboxModelsTests.swift",
                "ModelsBoxBindingTests.swift",
                "ModelsTests.swift",
                "NotificationAnswerTests.swift",
                "PendingPromptStoreTests.swift",
                "ProviderConnectTests.swift",
                "ProviderEndpointTests.swift",
                "SearchTests.swift",
                "SessionActivityOrderTests.swift",
                "SecretScopeTests.swift",
                "SessionModelsTests.swift",
                "SessionsTests.swift",
                "SessionTreeTests.swift",
                "SettingsAppearanceTests.swift",
                "SettingsBoxTests.swift",
                "SettingsExtensionsTests.swift",
                "SettingsNotificationReminderTests.swift",
                "SettingsUpdatesTests.swift",
                "TranscriptLinkifyTests.swift",
                "TranscriptParityTests.swift",
                "TranscriptViewTests.swift",
                "UpgradeModelsTests.swift",
                "UsageEscalationTests.swift",
                "UsageMetersTests.swift",
                "UsageResumeTests.swift",
                "UserPromptClampTests.swift",
                "VoiceGestureTests.swift",
                "VoiceOutboxTests.swift",
                "VoiceRecorderTests.swift",
                "WaveformTests.swift",
                "WebhookTests.swift",
                "WorkWordsTests.swift",
                "SettingsOnPhoneTests.swift",
                "HomeNavigationTests.swift",
                "HomeModelTests.swift",
                "NeedsCardsTests.swift",
                "PhoneReviewFixesTests.swift",
                "AnswerRecordTests.swift",
                "PageModelsTests.swift",
                "FileBrowsingTests.swift",
                "ProseSafetyTests.swift",
                "ReplyCardTests.swift",
                "TaskWordsTests.swift",
                "StepWordsTests.swift",
                "AskWordsTests.swift",
                "AsksStoreTests.swift",
                "AskPageTests.swift",
                "LineRulesTests.swift",
            ],
            swiftSettings: [.swiftLanguageMode(.v6)]
        )
    ]
)
