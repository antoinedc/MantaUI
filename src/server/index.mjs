// manta mobile server — runs on the Linux box, exposes tmux over HTTP+WS.
// Serves a touch-friendly single-page client at /.
//
// Why local-exec: this process IS the remote. tmux + node-pty run in the same
// box, so we skip any transport hop entirely — desktop + mobile both reach
// this server over HTTPS (paired, Bearer-token auth). One less moving part,
// one less auth surface.

// B2: patches child_process (spawn counter, later the spawn helper) — it must stay the first import, see spawnSeam.mjs
import "./spawnSeam.mjs";
import { createServer } from "node:http";
import { startMemoryGauge } from "./memoryGauge.mjs";
import { startBlockProfiler } from "./blockProfiler.mjs";
import { listProfiles, resolveProfileDir } from "./cpuProfile.mjs";
import { latency, startGaugeSampler, startLatencyReporter, trackHttpLatency } from "./latencyStats.mjs";
import { handleHeapSnapshotsAtBoot } from "./heapSnapshots.mjs";
import { isInternalSession, internalSessionIds, noteInternalSessionDeleted, pruneInternalSessions, migrateLegacyInternalSessions } from "./internalSessions.mjs";
import { readFile, stat, mkdir, rm, statfs } from "node:fs/promises";
import { createWriteStream, readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, extname, normalize, basename, relative } from "node:path";
import { homedir } from "node:os";
import { pipeline } from "node:stream/promises";
import { uploadRoot, statePath, agentReposRoot, hiddenRoot, STATE_DIRNAME, secretsRoot, SECRETS_DIRNAME } from "../shared/paths.mjs";
import { setUpSecretsLock } from "./secretsMove.mjs";
import { createSecretFiles } from "./secretFilesRoute.mjs";
import { WebSocketServer } from "ws";
import { createCounterfactualStore, validateCounterfactualReport, isLegacyReport } from "./optimizer/counterfactual.mjs";
import { createOptimizerSummary } from "./optimizer/summary.mjs";
import { createLedgerLatestCache } from "./optimizer/ledgerLatestCache.mjs";
import { createOptimizerSeries } from "./optimizer/series.mjs";
import { createOptimizerPrices, PRICES_PATH, resolveListPrice, isOneHourModel } from "./optimizer/prices.mjs";
import { createActivityLog } from "./optimizer/activityLog.mjs";
import { createPacingState } from "./optimizer/pacing.mjs";
import {
  createCompactionScheduler,
  COMPACT_POLL_MS,
  COMPACT_CACHE_TTL_FALLBACK_MS,
} from "./optimizer/compaction.mjs";
import { createConstraintStore, createConstraintExtractor } from "./optimizer/constraints.mjs";
import { startQuietChildren } from "./quietChildren.mjs";
import { createHistoryArchive } from "./historyArchive.mjs";
import { resolveDbPath } from "./opencodeDb.mjs";
import { runArchiveWrite } from "./historyArchiveWorker.mjs";
import { createHistoryMover } from "./historyMover.mjs";
import { protectionSources, readProtected } from "./historyProtection.mjs";
import { ensureHistoryCommand } from "./historyShim.mjs";
import { startPoller } from "./startPoller.mjs";
import { parseTailnetHosts } from "./tailnet.mjs";
import { getDb, lookupSessionDirectory } from "./opencodeDb.mjs";
import {
  resolvePolicy,
  optimizerCacheTtlMs,
} from "../shared/optimizerPolicy.mjs";
import { readJsonSync, writeJsonAtomic, settleJsonWrites, removeStaleTempFilesIn } from "./jsonStore.mjs";
import * as tmux from "./tmux.mjs";
import { createWindowsTrial } from "./windowsStore.mjs";
import { gitRun } from "./gitExec.mjs";
import * as oc from "./opencode.mjs";
import * as pty from "./pty.mjs";
import * as local from "./local.mjs";
import { conversationKindOf, explicitCacheTtl } from "../shared/cacheTtlPolicy.mjs";
import { createPeekHandler, createDownloadHandler } from "./peek.mjs";
import { createFilePath } from "./filePath.mjs";
import { createProjectsHandler } from "./projectsRoute.mjs";
import { delegateListResponse, delegateStopResponse, delegateSteerResponse, matchDelegateJobPath } from "./delegateRoute.mjs";
import { createAgentPublisher } from "./agentPublish.mjs";
import { createWorkers } from "./workers.mjs";
import { MACHINE_HOME } from "../coordinator/runs/remoteJobs.mjs";
import { OWN_ACCOUNT } from "../coordinator/runs/settings.mjs";
import { createOwnFreestyleKey } from "./ownFreestyleKey.mjs";
import { isPrivateServerUrl } from "../shared/transport.mjs";
import { checkKey } from "../coordinator/machines/freestyle.mjs";
import { createOwnServers } from "./ownServers.mjs";
import { createServersApi, readBox } from "./serversApi.mjs";
import { createSandboxTime } from "./sandboxTime/api.mjs";
import { agentGitResponse, matchAgentGitPath } from "./agentGitRoute.mjs";
import { questionWithdrawResponse } from "./questionWithdrawRoute.mjs";
import { createAgentMerger } from "./agentMerge.mjs";
import { COMMAND_CHECK_PATH, commandCheckResponse, createChatCommandRules, createUserStarted } from "./chatCommandRules.mjs";
import { createProjectLock, matchProjectLockPath, projectLockResponse } from "./projectLock.mjs";
import { chatChainOf } from "./chatChain.mjs";
import { keptFilesAccessEdits } from "./keptFilesAccess.mjs";
import { createUploadHandler } from "./uploadRoute.mjs";
import { createIosDiagnosticsHandler } from "./iosDiagnostics.mjs";
import { createCpuProfileRoute } from "./cpuProfileRoute.mjs";
import { HOOK_SAFE_500_MESSAGE, respondSafe500 } from "./safeApiError.mjs";
import { meteredRows } from "./optimizer/metered.mjs";

import { createBus, handleEventsRequest, attachEventsWs, parseKindsParam } from "./events.mjs";
import { attachPtyWs } from "./ptyWs.mjs";
import { resolveLauncherForSpawn } from "./launchersConfig.mjs";
import { devicesView } from "./settingsViews.mjs";
import {
  buildHandlers,
  dispatch,
  handleRpcRequest,
  providerAuthStart,
  startClaudeLogin,
  cancelClaudeLogin,
  onProviderOauthLanded,
} from "./rpc.mjs";
import { startStatusPoller } from "./status.mjs";
import { createStatusReconciler } from "./statusReconcile.mjs";
import { createPendingAsks } from "./pendingAsks.mjs";
import { backoffWhileOcQueued, PRIORITY_QUEUE_THRESHOLD } from "./ocBackoff.mjs";
import { createLocationUnloader, PASS_MS, UNLOAD_SOURCE } from "./locationUnload.mjs";
import { runAsOcSource, runAsRouteOcSource, DEFAULT_POLLER_CAP, ocSourceWaiting, currentOcSourceLabel } from "./ocSource.mjs";
import { createSyncState } from "./syncState.mjs";
import { createTopologyPersister } from "./topology.mjs";
import { createStreamInterpreter } from "./streamInterp.mjs";
import { createContextModelResolver } from "./sessionContext.mjs";
import { loadModelPrefs, getModelPrefs, seedModelPrefs } from "./modelPrefs.mjs";
import { createDefaultModelKeeper, createSessionModelResolver } from "./defaultModel.mjs";
import { createModelChoice, MODELS_UNAVAILABLE } from "./modelChoice.mjs";
import { createModelGone, modelOfKey } from "./modelGone.mjs";
import { createNamedModelsMigration } from "./namedModelsMigration.mjs";
import { createCommandCorrelator, createOriginStore } from "./commandOrigins.mjs";
import { createLifecycleAdapter, isQuestionForm } from "../shared/opencodeV2.mjs";
import { handlePermissionAsk, createAutoAnswerLedger } from "./permissionAskPump.mjs";
import { enrichProviderError, describeBackgroundCompaction } from "../shared/streamInterpretation.mjs";
import { createDelegateView } from "./delegateView.mjs";
import { createLivenessLog } from "./delegateLivenessLog.mjs";
import { createBackgroundBudget, createBackgroundBudgetStore, TICK_MS as BACKGROUND_BUDGET_TICK_MS, RETENTION_DAYS as BACKGROUND_BUDGET_RETENTION_DAYS } from "./backgroundBudget.mjs";
import { createSessionStatus } from "./sessionStatus.mjs";
import { createViewWindowArmer, createViewWindowCloser } from "./sessionMaterialize.mjs";
import { createSessionLinks, createSessionLinkActions } from "./sessionLinks.mjs";
import { createQuestionsDecorator } from "./questionsDecorator.mjs";
import { createLegacyQuestions } from "./legacyQuestions.mjs";
import { runBoundaryOf } from "./transcriptRuns.mjs";
import { providerStateLabel } from "../shared/providerHealthLabel.mjs";
import { startOutboxPoller, createArtifactSweep, listOutbox } from "./outbox.mjs";
import { artifactBodyPath, createArtifactWork } from "./work/wiring.mjs";
import { PAGE_ROUTE_PREFIX, createPageView } from "./work/pageStore.mjs";
import { createPageShare } from "./work/pageShare.mjs";
import { createNotify, createNotifyLedger } from "./notifyRoute.mjs";
import { artifactNewsOf, createNews } from "./tracker/news.mjs";
import { badgeStore, createDecisionWatch, decisionEntries, seenStore } from "./work/pingReads.mjs";
import { createRoutineFailures } from "./work/routineFailures.mjs";
import { readRunOnSeen } from "./work/routineReports.mjs";
import { openPullFinder, pullFinder, CATCH_UP_EVERY_MS } from "./work/pullArtifacts.mjs";
import { createContextWork } from "./work/contextWiring.mjs";
import { artifactKey, createQuestionContext } from "./work/contextKeys.mjs";
import { registerContextReaders } from "./work/contextGatherers.mjs";
import { createBoxWorkFeed } from "./work/feedWiring.mjs";
import { createBoxHandedActions } from "./work/handedWiring.mjs";
import { backfillEventProjects } from "./work/schema.mjs";
import { forgetKeptFiles, startUploadCleanupPoller } from "./uploads.mjs";
import { createActiveAreas, scanHeldPaths, startTempFolderGc } from "./tempFolderGc.mjs";
import { startMigrationCopyGc } from "./migrationCopyGc.mjs";
import { startWorktreeGc } from "./worktreeGc.mjs";
import { createKeptWork } from "./keptWork.mjs";
import { startSnapshotGc } from "./snapshotGc.mjs";
import {
  uploadVoiceNote,
  retryTranscript,
  resolvePlayback,
  loadNotes,
  startVoiceSweep,
} from "./voiceNotes.mjs";
import { startServerUpdatePoller, createOpencodeUpdateForwarder, lastUpdateUnfinished } from "./serverUpdate.mjs";
import { createCliDetector, upgradeCli } from "./cliUpdates.mjs";
import { CLAUDE_AUTO_UPDATE_TICK_MS, createClaudeAutoUpdate } from "./claudeAutoUpdate.mjs";
import { createClaudeCliVersionSync, startClaudeCliVersionSync } from "./claudeCliVersion.mjs";
import { runServerSelfUpdate, restartOpencode, reloadOpencodeConfig, listLoadedLocationDirs } from "./opencodeAdmin.mjs";
import { createBoxTimeZone, readRunningOpencodeTz, restartOpencodeService } from "./boxTimeZone.mjs";
import { createOpencodeService } from "./upgradeV2Service.mjs";
// `loadJobs` backs the tool-scan schedules surface (toolsGetSurfaces, W10/
// BET-1542). It was referenced there but never imported: the only other
// `loadJobs` in this file is delegate's, aliased away as `loadDelegateJobsShared`,
// so the bare name resolved to nothing and threw a ReferenceError. That throw
// escaped the per-reader `settleSurface` guards (it fires while BUILDING the
// Promise.all argument list, before any guard is entered), so the registry's
// outer catch recorded the catch-all `surfaces-unavailable` and the scan never
// completed — the failure looked like an unavailable config surface rather
// than a missing import.
import { startSchedulePoller, createJob, listJobs, deleteJob, loadJobs as loadScheduleJobs, isJobCancelled, setJobCancelledHook } from "./schedule.mjs";
import { createKnowledgeEngine } from "./knowledge/engine.mjs";
import { handleKnowledgeRoute } from "./knowledge/routes.mjs";
import { createBandOf as createKnowledgeBandOf, createForgeAdapters as createKnowledgeForgeAdapters, createIsUserAuthored as createKnowledgeIsUserAuthored, createIsUserAuthoredRef as createKnowledgeIsUserAuthoredRef, createIsManagedSession as createKnowledgeIsManagedSession, forwardListMessages as forwardKnowledgeListMessages, createKnowledgeRunner, knowledgePaths } from "./knowledge/integration.mjs";
import { createKnowledgeParts } from "./knowledge/wiring.mjs";
import { createShellCommandReader as createKnowledgeShellReader } from "./knowledge/readers.mjs";
import { runDbTask as knowledgeRunDbTask } from "./dbOffload.mjs";
import { createListPrices as createKnowledgeListPrices } from "./knowledge/pricing.mjs";
import { createMessageReader as createKnowledgeMessageReader, createSingleMessageReader as createKnowledgeSingleMessageReader } from "./knowledge/search.mjs";
import { createPromptOrigins } from "./promptOrigins.mjs";
import { createRoutineRunPersonReader } from "./routineRunPerson.mjs";
import { createTopicsLeadRoutes } from "./topics/leadRoutes.mjs"; // topics lead (phase 3c)
import { createTranscriptIndex } from "./transcriptIndex.mjs";
import { describeModel } from "../shared/modelGuide.mjs";
import { createFolderNotice, startFolderNotice } from "./routineFolderNotice.mjs";
import { createRoutinesEngine, createRoutineRemote, startRoutinesPoller, compactRoutinesStore, defaultStoreDeps as routinesStoreDeps, RoutineError, registryProjectName } from "./routines.mjs";
import { createUnauthorizedHandler } from "./codexLiveRefresh.mjs";
import { createClaudeSeatHealth } from "./claudeSeatHealth.mjs";
import { readCodexEntry } from "./codexRefresh.mjs";
import { ADAPTERS as USAGE_ADAPTERS, startUsagePoller, recheckAdapterAtLimit, providerIDForAdapter, adapterForProviderID, listSnapshots, listSeatSnapshots, getUsageHistory } from "./usage.mjs";
import { createAccountsService, ACCOUNT_PROVIDERS } from "./accounts.mjs";
import { createAccountsEvents } from "./accountsEvents.mjs";
import { createAccountsManager } from "./accountsManager.mjs";
import { createLimitSignalHandler } from "./seatLimitSignal.mjs";
import { createSeatAssigner, seatMoveActivityEntry } from "./seatAssignment.mjs";
import { readSeatStatesFrom } from "./seatTable.mjs";
import { installShutdownFlush } from "./shutdownFlush.mjs";
import { startHangWatchdog } from "./hangWatchdog.mjs";
import { createDrain } from "./drain.mjs";
import { createUsageCalibration } from "./usageCalibration.mjs";
import { createSeatAttribution } from "./seatAttribution.mjs";
import { createAccountsRouteHandler, ACCOUNTS_ROUTE_PATHS } from "./accountsRoute.mjs";
import { createSeatRetryWatch, lastUserModelFromMessages } from "./seatRetryWatch.mjs";
import { createModelRetryLog } from "./modelRetryLog.mjs";
import {
  createCapJob,
  getJob,
  listJobs as listCapJobs,
  startJob as startCapJob,
  appendLog as appendCapLog,
  completeJob as completeCapJob,
  startCapSweeper,
} from "./capabilities.mjs";
import { notifyCapSession } from "./capNotifier.mjs";
import { maxRunningJobs } from "./jobLimit.mjs";
import { cutOffEnd, forgeLaunch, logIdleAsks, createDelegateEngine, buildPermissionRuleset as delegateBuildPermissionRuleset, resolveForgeOwner, completionOwnerOf as delegateCompletionOwnerOf, loadJobsShared as loadDelegateJobsShared, loadJobsStrictShared as loadDelegateJobsStrictShared, newestRecordFor as newestDelegateRecordFor, rootJobOf as delegateRootJobOf, volumeInDoubt, setQueuedModels, readCutCommands, readJobCutCommands, machineRunKey } from "./delegate.mjs";
import { buildTitleInstruction, displayTitle as jobDisplayTitle } from "./jobTitle.mjs";
import {
  reportProgress,
  readProgressRecord,
  listProgress,
  clearProgress,
  startProgressSweeper,
} from "./progress.mjs";
import {
  startCleanupPoller,
  loadPages,
  pageUrl,
  readPage,
  pageResponseHeaders,
  isValidSubdomain,
} from "./servePage.mjs";
import {
  registerWidget,
  forgetSession as forgetWidgetsOfSession,
  widgetView,
  startCleanupPoller as startWidgetCleanupPoller,
} from "./widgets.mjs";
import { publishPlanBundle } from "./planRender.mjs";
import { listPeers, inspectPeer, sendPeerMessage, resolveWorkspace, summarizeTranscript } from "./peers.mjs";
import { createSessionLines } from "./sessionLine.mjs";
import { createProjectSummaries, createSummaryStore, shouldObserve, SUMMARY_HINT_KIND } from "./projectSummaries.mjs";
import { buildSessionLookup, createProjectActivity } from "./projectActivity.mjs";
import { createUserExcerptReader } from "./projectTimeline.mjs";
import { normalizeChecklist } from "./jobProgressView.mjs";
import { getSection } from "./knowledge/pages.mjs";
import { createFleetHint } from "./fleetHints.mjs";
import { createRequestsEngine } from "./requests/engine.mjs";
import { registerRequestArtifacts } from "./requests/artifactsIntegration.mjs";
import { createRequestStore } from "./requests/store.mjs";
import { createTrackerEngine, liveJobIds, retryableEnd } from "./tracker/engine.mjs";
import { createTrackerRoute } from "./tracker/routes.mjs";
import { routineToolRefusal } from "./projectScope.mjs";
import { createSetupReader } from "./tracker/setup.mjs";
import { withInternalMarker } from "./internalSessionMarker.mjs";
import { createRequestsRoute } from "./requests/routes.mjs";
import { createAsksEngine, createSessionFacts } from "./asks/engine.mjs";
import { createAskStore } from "./asks/store.mjs";
import { createAsksRoute } from "./asks/routes.mjs";
import { RULES_MAX as CHECKER_RULES_MAX } from "./asks/checker/packet.mjs";
import { createSideChats } from "./asks/wiring.mjs";
import { strictCard } from "./asks/questions.mjs";
import { createHiddenEventFilter } from "./hiddenAsk.mjs";
import { createScopeResolver } from "./requests/scope.mjs";
import { upsertStopped, markStoppedRan, bumpStoppedAttempts, listStopped, removeStopped, loadStoppedState } from "./stoppedStore.mjs";
import { createStoppedReconciler } from "./stoppedReconcile.mjs";
import { createUsageStopEngine } from "./usageStopEnroll.mjs";
import { createProviderLimits } from "./providerLimits.mjs";
import { createForeignResumeWatch, readServeProcess, readServeUptimeMs } from "./foreignResume.mjs";
import { createKilledCommandNotices, createNoticesStore } from "./killedCommandNotices.mjs";
import { createChatSupervisor } from "./chatSupervisor.mjs";
import { createConversationWork } from "./conversationWork.mjs";
import { createSupervisorStore } from "./chatSupervisorStore.mjs";
import { createPendingWork, createIsSupervised, createCandidates, createLimitFor } from "./chatSupervisorReaders.mjs";
import { classifyLimitSignal } from "./usageStopper.mjs";
import { createUsageResumeEngine } from "./usageResume.mjs";
import { createProviderHealth, createProviderNotice } from "./providerHealth.mjs";
import {
  startModelCatalogPoller as startRoutingModelCatalog,
  onModelCatalogRefreshed,
  matchModel as catalogMatchModel,
  allModels as catalogAllModels,
  catalogContextLimit,
} from "./modelCatalog.mjs";
import { createSummaryModel } from "./summaryModel.mjs";
import { createProviderOrder } from "./providerOrder.mjs";
import { createTopicsEngine } from "./topics/wiring.mjs";
import { isOpenDecision } from "./openDecision.mjs";
import { createContainerCheck, projectChatCandidate, projectForFirstSend } from "./topics/container.mjs";
import { createForgePulls } from "./topics/forgePulls.mjs";
import { requestTitleOfChild as topicRequestTitleOfChild, requestTitleOfMessage as topicRequestTitleOfMessage, sourceMessageOfChild as topicSourceMessageOfChild } from "./topics/requestFacts.mjs";
import { SUBSCRIPTION_PROVIDERS } from "./subscriptionProviders.mjs";
import { endpointSummary as routingEndpointSummary, providerTokenTotals, ROUTING_LEDGER_WINDOW_MS, fetchLedgerRows, latestLedgerRowsBySession } from "./modelLedger.mjs";
import * as appControl from "./appControl.mjs";
import { createBoxRead } from "./boxRead.mjs";
import { removeLegacyCtoData, removeLegacyCtoAgents } from "./legacyCleanup.mjs";
import { createScratchRetention, removeTaskScratch } from "./scratchRetention.mjs";
import { endpointAttempts, setOnProviderAttempt, attemptFromAssistantError } from "./endpointAttempts.mjs";
import { runEphemeral, createEphemeralReaper, setDefaultResolveReaders, usableModelsNow, resolveModelForClass, KNOWLEDGE_TITLE_PREFIX } from "./backgroundModelRunner.mjs";
import { searchMessages } from "./messageSearch.mjs";
import {
  dispatch as mediaDispatch,
  createPendingMediaStore,
  createMediaSweep,
} from "./media.mjs";
import { deleteSecret, loadSecretsStrict, shareSecret } from "./secrets.mjs";
import { createSecretAccess } from "./secretAccess.mjs";
import { createChatSettings } from "./chatSettings.mjs";
import { createExaKeySync, wireExaKeySync } from "./exaKeySync.mjs";
import { resourceSnapshot } from "./resourceSnapshot.mjs";
import { createPromptDelivery } from "./promptDelivery.mjs";
import { createProductionHandoff } from "./handoff/wiring.mjs";
import { createHandoffFiles, createHandoffStore } from "./handoff/store.mjs";
import { createDeliveryBridge, registerRequestDelivery } from "./requests/registration.mjs";
import { createHandoffHandler } from "./handoffRoute.mjs";
import { AGENTS_TMUX_SESSION, createAgentsEngine, currentBranch, isDefaultBranch } from "./agents.mjs";
import { createRunBinder } from "./work/runItem.mjs";
import { createOverview } from "./work/overview.mjs";
import { createActivityPush } from "./activityPush.mjs";
import { createRecoveryLedger, planLimitOfEnd, recordRunNow } from "./work/recovery/ledger.mjs";
import { FAILURE_RECOVERY } from "./work/recovery/flag.mjs";
import { createRecoveryEngine } from "./work/recovery/engine.mjs";
import { createRecoveryView } from "./work/recovery/view.mjs";
import { createRecoveryFacts } from "./work/recovery/boxFacts.mjs";
import { resumePrompt } from "./work/handedActions.mjs";
import { createOutsideCheck, createCheckAsk } from "./work/recovery/outsideCheck.mjs";
import { createRepeatGate } from "./work/recovery/repeatGate.mjs";
import { createRefusals } from "./work/recovery/refusals.mjs";
import { createWorkVersions } from "./work/versions.mjs";
import { createNeedsCounts, needsCountsOf } from "./work/needsCounts.mjs";
import { createSpokenNotes } from "./spokenNotes.mjs";
import { runInteractive } from "./ocLane.mjs";
import { answerWriter, createVoice, patientIds } from "./voice/wiring.mjs";
import { projectWindowOf, senderRule } from "./voice/window.mjs";
import { MAX_PAYLOAD_BYTES as VOICE_MAX_PAYLOAD } from "../shared/voiceWire.mjs";
import { createReadMemos, inPeopleLane } from "./work/needsMemo.mjs";
import { createProjectNames, createStatusReads } from "./work/statusReads.mjs";
import { createRealProjects, workspaceFoldersOf } from "./work/realProjects.mjs";
import { createProjectStart } from "./projectStart.mjs";
import { seedProjectMarks } from "./work/projectMark.mjs";
import { createAgentTrials, projectCheckoutCandidates, TRIAL_PROGRESS_PREFIX, trialScratchRoot } from "./agentTrials.mjs";
import { createAgentLearning, createLearningStore, createUserCommitReader } from "./agentLearning.mjs";
import { createHandoffClusters, createClusterStore } from "./handoffClusters.mjs";
import { createCheckupSummaries, askThroughRunner } from "./checkupSummaries.mjs";
import { makeTrackerAsk } from "./tracker/ask.mjs";
import { createProjectRules } from "./projectRules.mjs";
import { createCapturedSettler } from "./settleCaptured.mjs";
import { createChatQuestionCapture } from "./chatQuestionCapture.mjs";
import { createAbortedQuestionKeeper, createMissedQuestionSweep } from "./chatQuestionRescue.mjs";
import { createActiveSessionsList } from "./activeSessionsList.mjs";
import { checkLearnedRule } from "./agentScriptReview.mjs";
import { gradeRun } from "./agentTrialGrader.mjs";
import { createCheckModelResolver } from "./checkModel.mjs";
import { scanSymlinks as scanTrialSymlinks } from "./knowledge/trial.mjs";
import { createSecretScanner } from "./knowledge/secretScan.mjs";
import { createTaskQuestions } from "./taskQuestions.mjs";
import { createQuestionProjectOf } from "./questionProject.mjs";
import { createResearchEngine } from "./research.mjs";
import { createFolderOf } from "./research/sessionFolder.mjs";
import { createResearchSources } from "./researchSources.mjs";
import { createResearchLibrary, loadShippedResearch } from "./researchLibrary.mjs";
import { decide, effectivePolicy, isInsideMantaFolders } from "./autonomy.mjs";
import { createProjectActions, knowledgeSeam, projectPatterns as buildProjectPatterns } from "./projectActions.mjs";
import { parseMainWorktree } from "./knowledge/identity.mjs";
import {
  ensureMantaPlanAgent,
  editConfig as editOpencodeConfig,
  readCacheTtl as readProvidersCacheTtl,
  readOpencodeConfig,
} from "./providers.mjs";
import {
  createWebhookEngine,
  createHook,
  listHooks,
  deleteHook,
  createRateLimiter,
  findForgeHook,
  listForgeHooks,
} from "./webhooks.mjs";
import { putRegistry as pluginsPutRegistry, getRegistry as pluginsGetRegistry } from "./plugins.mjs";
import {
  getRules as forgeGetRules,
  listRules as forgeListRules,
  saveRulesFromTool as forgeSaveRulesFromTool,
  forgeIngest,
} from "./forgeRules.mjs";
import { createRulesEngine, eventLinkRef } from "./forge/rules.mjs";
import {
  createForgePoller,
  repoPollPlan,
  pollChecksFailed,
  pollIssueLabels,
  pollReviewRequested,
} from "./forge/poller.mjs";
import { ensureCommentByTopic } from "./forge/sinks.mjs";
import { parseRepoKey as forgeParseRepoKey } from "./forgeRules.mjs";
import { getAdapter, resolveRepoTarget as forgeResolveRepoTarget, forgeRepoAccess, forgeFindOpenPullRequest, forgeCreatePullRequest, forgeUpdatePullRequest, forgeMergeGate, forgeMergeAt, forgeReachable, forgeSignedIn } from "./forge/index.mjs";
import { resolveToken as forgeResolveToken } from "./forge/auth.mjs";
import { moveSharedSignIn } from "./forge/signIn.mjs";
import { detectForgeWithHosts } from "./forge/selfhost.mjs";
import { startForgeHealthCheck, healthCheckRepoHook } from "./forge/webhook.mjs";
import { parseRules as parseForgeRules } from "../shared/forgeRules.mjs";
import { detectForge as detectForgeUrl } from "../shared/forge.mjs";
import { sessionLink as readSessionLink } from "../shared/sessionLink.mjs";
import {
  ensureAuth,
  createAuthEngine,
  isLocalDirectRequest,
  pairMintRefusal,
  parseBearer,
  authorizationForRequest,
  AUTH_RL_CAPACITY,
  AUTH_RL_REFILL_PER_SEC,
} from "./auth.mjs";
import {
  validatePairQrQuery,
  renderPairQr,
  readPairAsset,
} from "./pairPage.mjs";
import * as push from "./push.mjs";
import { registerWithGateway, publicBaseUrl, loadAuthFile, DEFAULT_AUTH_PATH } from "./gatewayRegister.mjs";
import { readServerVersion, opencodeInfo, writeVersionResponse } from "./version.mjs";
import { handleAuthRevoke } from "./authRevokeRoute.mjs";
import { createUpgradeV2, createDefaultDeps as createUpgradeDeps, createUpgradeRoutes } from "./upgradeV2.mjs";
import { createHistoryShrink } from "./historyShrink.mjs";
import { createHistoryShrinkIo } from "./historyShrinkIo.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..", "..");

const bus = createBus();
// Model context windows for the interpreter's context reading. listModels() is
// a provider round-trip, so it is fetched once and refreshed only when a model
// we have never seen appears (a newly connected provider). A miss returns null
// and the interpreter falls back to the assumed window rather than blocking.
let modelContextLimits = null;
let modelContextRefresh = null;
function refreshModelContextLimits() {
  if (modelContextRefresh) return modelContextRefresh;
  modelContextRefresh = (async () => {
    try {
      const models = await oc.listModels();
      const next = new Map();
      for (const m of models ?? []) {
        const ctx = m?.limit?.context;
        if (typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0) {
          next.set(`${m.providerID}/${m.id}`, ctx);
        }
      }
      modelContextLimits = next;
    } catch {
      modelContextLimits = modelContextLimits ?? new Map();
    } finally {
      modelContextRefresh = null;
    }
  })();
  return modelContextRefresh;
}
function contextLimitFor(providerID, modelID) {
  if (!providerID || !modelID) return null;
  if (modelContextLimits === null) {
    void refreshModelContextLimits();
    return null;
  }
  const hit = modelContextLimits.get(`${providerID}/${modelID}`);
  if (hit) return hit;
  void refreshModelContextLimits();
  return null;
}

// Box-side stream interpretation (BET-551): interprets the opencode stream on
// the box and republishes derived events on THIS bus (single stream/endpoint).
// WS11 D2: the model a session's context is measured against (selected → default →
// last reply). Prefs are cached and invalidated by model-prefs:set/seed; the default
// is primed from the saved config here and refreshed by config:update.
const contextModels = createContextModelResolver({ loadPrefs: () => loadModelPrefs() });
void (async () => {
  try {
    contextModels.setDefaultModel((await local.configGet())?.defaultModel);
  } catch {
    /* non-fatal: no default until the next config:update */
  }
})();
// WS11 D10: a question that belongs to a plan_exit tool call carries the plan (title, text, counts, path, page URL),
// decided here from the session's transcript — on the `questions` frame, in the connect snapshot and from
// `opencode:questions`.
const questionsDecorator = createQuestionsDecorator({
  publish: (evt) => bus.publish(evt),
  listMessages: (sid) => oc.listMessages(sid, { slim: true }),
  baseUrl: () => publicBaseUrl(),
});
// The handoff engine, once built (further down): a client can subscribe before that, and its snapshot asks which chats were replaced.
const replacedChats = { current: null };
const streamInterp = createStreamInterpreter({
  publish: (evt) => questionsDecorator.publish(evt),
  isRetired: (sid) => Boolean(replacedChats.current?.successorOf(sid)),
  contextLimitFor,
  resolveContextModel: (a) => contextModels.resolve(a),
  // WS11 D11: the run ledger resolves an inbox delivery it could not classify at enqueue time from the delivered message
  // itself (the SAME predicate the canonical walk uses), and repairs a guessed boundary from canonical history.
  classifyDelivered: async ({ sessionId, messageID }) => {
    const m = await oc.getMessage(sessionId, messageID);
    if (!m) throw new Error("message not found");
    return { cls: runBoundaryOf(m), user: m.info?.role === "user" };
  },
  rebuildFromCanonical: (sid) => oc.listMessagesForRebuild(sid),
  // The cache pill predicts staleness against the TTL the session's requests really carry: the user's explicit choice
  // everywhere, else 1 hour for a conversation and 5 minutes for background work (src/shared/cacheTtlPolicy.mjs, applied
  // to the request by the manta-claude-max plugin).
  readCacheTtl: async () => explicitCacheTtl(await local.configGet()),
  isConversation: (sid) => conversationKindOf((id) => oc.readSession(id), sid),
  // V2 pushes no per-chunk shell event: a running shell is tailed by cursor.
  fetchShellOutput: (a) => oc.readShellOutput(a),
  // K3: the pending-user-message list is hydrated from V2's inbox.
  listInbox: (sid) => oc.listInbox(sid),
  heldItems: (sid) => replacedChats.current?.heldItems(sid) ?? [], // (the handoff engine is built further down)
});
// Slash-command origin (spec 2026-10-23 §3): the durable messageID → command
// record + the correlator that fills it. runCommand (opencode.mjs) opens a
// window per command POST, the pump below feeds it every raw
// `session.inbox.enqueued`, and a successful tag is announced as a
// `commandExecuted` frame by the interpreter.
const COMMAND_ORIGINS_PATH = statePath("command-origins.json");
// Late-bound: the delegate engine (below) adopts a command's child session once
// the last open command window of its parent has closed.
let onCommandWindowClosed = () => {};
// Side chats, built far down (asks/wiring.mjs): what asks about them earlier reads this.
let sideChatsRef = null;
const commandCorrelator = createCommandCorrelator({
  onWindowClosed: (w) => onCommandWindowClosed(w),
  origins: createOriginStore({
    load: () => readJsonSync(COMMAND_ORIGINS_PATH, {}),
    save: (o) => writeJsonAtomic(COMMAND_ORIGINS_PATH, JSON.stringify(o)),
    log: (...a) => console.warn(...a),
  }),
  log: (...a) => console.log(...a),
  onTag: (t) => {
    streamInterp.emitCommandExecuted(t.sessionId, t);
    sideChatsRef?.noteCommand(t);
  },
});
oc.setCommandCorrelator(commandCorrelator);
// The conversation archive (#93): requests about archived conversations. `onDeleted` takes the same path as OpenCode's own event.
const historyArchive = createHistoryArchive({
  chainOf: (id) => handoffEngine.chainOf(id),
  onDeleted: (sessionID) => onOpencodeEvent({ id: `evt_archive_${sessionID}`, type: "session.deleted", created: Date.now(), data: { sessionID } }),
});
oc.setHistoryArchive(historyArchive);
// BET-913 + BET-916 + BET-922: when a client (re)connects mid-state, replay the
// current edge-only state so frames that only fire on an edge aren't lost —
// the COMPLETE running picture as one authoritative `runningSet` frame (the
// reconcile-on-reconnect fix; a session absent from the set is not running,
// which is what clears a client latched on a turn that ended while it was
// disconnected) plus pending `questions` / `permissions` (lets a pending
// interactive card reappear and stay answerable on a thin client).
// `snapshotState()` returns these events; the bus replays them to each new
// subscriber.
// The terminal-status batch is only published when it changes (S8), so a new subscriber gets the last one here.
let statusBatchSnapshot = () => [];
bus.setSnapshot(() => [
  ...questionsDecorator.decorateSnapshot(streamInterp.snapshotState()),
  ...(sessionStatusRef.current?.snapshotFrames() ?? []),
  ...statusBatchSnapshot(),
]);
// Shared deps passed to store-mutating helpers so they can publish the
// `*.updated` bus event the renderer cards listen for (JobCard, WebhooksCard,
// etc). Single source of truth — every endpoint that creates/deletes a
// store entry uses this same deps object.
const BUS_PUBLISH_DEPS = { publish: (evt) => bus.publish(evt) };

// BET-675: materialized in-memory session/config state. tmux:list is served
// from memory (never a per-request tmux shell-out), and `sync` deltas are
// published on the bus as state changes so clients can recover just what they
// missed. `refreshNow()` is driven by the poller below; `tmux:list` lazily
// guarantees a first tick before serving anything.
// BET-1452: durable chat-window topology snapshot (~/.manta/topology.json) —
// hydrated by a later stage across box-server restarts. The persister is an
// OPTIONAL dep of createSyncState, so refreshNow's success branch is the
// single choke point (no new timer, no second tmux code path): every refresh
// path — the startup lazy tick, the 2s poller, the rename-session
// re-materialize — snapshots the exact tree it just applied. Persist
// failures are warned + swallowed inside syncState and can never flip a good
// refresh to stale; a failed listing never reaches the persister at all.
// WS11 D7: every window of the session list carries its background-job `job` ({id, status, parentWindowIndex}),
// annotated from the status aggregator's delegate records (assigned below, once the delegate engine exists).
const sessionStatusRef = { current: null };
// The agents engine is built far below the session status; the role facts read it through this once it exists.
const agentsEngineRef = { current: null };
// Failure recovery (work/recovery; failed-tasks brief 6). Off, everything below is null and every answer is what it was. The view reads
// the request store, which is opened further down: it is only called by then.
const recoveryView = FAILURE_RECOVERY ? createRecoveryView({ handle: { all: (...a) => requestsEngine.store.trackerHandle().all(...a) } }) : null;
const { promise: recoveryLater, resolve: recoveryBuilt } = Promise.withResolvers();
if (!FAILURE_RECOVERY) recoveryBuilt(null);
/** One actor per failure: may `actor` start work for this failed task? Always, while recovery is off. */
const mayStartRecovery = async (jobId, actor) => (await recoveryLater)?.mayStart(jobId, actor) ?? true;
// The topics engine (consolidated work, phase 3a) is built far below too; the role facts and the handoff hook reach it through this.
const topicsEngineRef = { current: null };
// Remove tmux (windowsStore.mjs): box config `windowsStore`, read at boot and once a minute. "shadow": the box keeps its own
// window list beside tmux and logs where they differ. "decide": chats come from that list. Anything else: off.
const windowsTrial = createWindowsTrial({ configGet: () => local.configGet(), setShadow: tmux.setWindowsShadow });
// awaited: the first listing after a restart already follows the setting
await windowsTrial.tick();
setInterval(() => void windowsTrial.tick(), 60_000).unref();
const syncState = createSyncState({
  listProjects: async () => {
    const projects = await tmux.listProjects();
    return sessionStatusRef.current ? sessionStatusRef.current.annotateProjects(projects) : projects;
  },
  publish: (env) => bus.publish(env),
  persistTopology: createTopologyPersister(),
});
// Seed the config baseline at startup so the first snapshot already carries it.
syncState.applyConfig(await local.configGet());

// DELETE handler for /api/<store> endpoints: `?id=<id>` → store.deleteFn(id,
// BUS_PUBLISH_DEPS) → 200 {deleted:bool}. The boilerplate (id-required 400,
// the await + publish-deps call, the success response) is identical across
// /api/schedule, /api/webhook, and /api/secrets — extracting it removes a
// 22-line intra-file clone jscpd flagged in BET-155.
async function handleApiDelete(req, url, res, deleteFn) {
  const id = url.searchParams.get("id");
  if (!id) {
    respondJson(res, 400, { error: "id is required" });
    return;
  }
  const result = await deleteFn(id, BUS_PUBLISH_DEPS);
  respondJson(res, 200, { deleted: result.deleted });
}

// rpcHandlers is built further down — after authEngine exists — so the
// `auth:pair` channel can call authEngine.pair() in-process. The dispatch
// only fires inside the HTTP request handler below, which runs lazily once
// the listen() callback returns, so the late binding is safe.
let rpcHandlers = null;

// Desktop notification leg: the notification router (push.mjs) publishes a
// `desktopNotify` bus envelope when it decides the desktop should be notified.
// The Electron app subscribes to GET /events and renders it as an OS
// Notification. push.mjs stays bus-decoupled via this sink.
push.setDesktopSink((payload) =>
  bus.publish({ kind: "desktopNotify", payload }),
);

// Periodically capture every tmux pane and push WindowStatus[] batches so the
// mobile sidebar's activity/attention dots work (parity with desktop status.ts).
// eslint-disable-next-line no-unused-vars
const { stop: stopStatusPoller, snapshot: statusSnapshot } = startStatusPoller(bus, { intervalMs: 2000 });
statusBatchSnapshot = statusSnapshot;
// The latest terminal-window activity batch (chat windows are answered by the stream interpreter), so the box can
// say whether a window is mid-turn without a client (WS11 D6).
const terminalRunning = new Map();
bus.subscribe((evt) => {
  if (evt?.kind !== "status" || !Array.isArray(evt.payload)) return;
  terminalRunning.clear();
  for (const w of evt.payload) terminalRunning.set(`${w.session}:${w.windowIndex}`, w.running === true);
});

// BET-675: sync-state poller — materialize tmux session/config state in memory
// every 2s. Follows the exact shape of the other pollers (in-flight guard +
// unref'd timer so the poller alone never holds the process open). Fire one
// tick immediately at startup (not awaited) so state is warm without waiting a
// full interval.
let syncInFlight = false;
async function syncTick() {
  if (syncInFlight) return;
  syncInFlight = true;
  try {
    await latency.time("poller", "sync-state", () => syncState.refreshNow());
  } finally {
    syncInFlight = false;
  }
}
void syncTick();
const syncTimer = setInterval(() => void syncTick(), 2000);
syncTimer.unref();

// Agent → device file push: watch ~/.manta-outbox/ for files the AI drops and
// publish `agentFile` bus events so connected devices show a "Save" toast
// (parity with the desktop outbox poller; see src/server/outbox.mjs).
// eslint-disable-next-line no-unused-vars
const { stop: stopOutboxPoller } = startOutboxPoller(bus, { intervalMs: 3000, skip: backoffWhileOcQueued("outbox") });

// Upload cleanup (BET-427): hourly sweep of ~/.manta-uploads/ that deletes
// per-batch <ts> dirs older than `uploadCleanupHours` (box config, default
// 24, 0 disables) and prunes session dirs left empty. Runs box-server-side
// (the box is a persistent service; the desktop is often offline) and reads
// box config via configGet — same channel worktreePerSession rides. See
// src/server/uploads.mjs.
// eslint-disable-next-line no-unused-vars
const { stop: stopUploadCleanupPoller } = startUploadCleanupPoller({
  configGet: local.configGet,
  uploadRoot: uploadRoot(),
});

// Temp-folder GC (tracker #67, src/server/tempFolderGc.mjs): ONLY the folders named in MANTA_TEMP_GC_DIRS are swept (none named: nothing happens;
// /tmp/opencode is never swept unless named). One bounded async sweep a minute after boot and then hourly removes top-level entries whose whole
// tree has been idle for 48 h, never one a live process or a running task / busy session is in, a git checkout, or one with a .keep-temp-gc file.
// A folder that is, or contains, home, the system temp folder or a project folder is refused. One `[temp-gc]` journal line per run; no setting.
// eslint-disable-next-line no-unused-vars
const { stop: stopTempFolderGc } = startTempFolderGc({
  activeAreas: createActiveAreas({
    loadJobs: loadDelegateJobsShared,
    listActiveSessionIds: oc.listActiveSessionIds,
    sessionDirectory: oc.cachedSessionDirectory,
  }),
  projectFolders: async () => (await tmux.listProjects()).flatMap((p) => [p.defaultCwd, ...(p.windows ?? []).map((w) => w.paneCurrentPath)]),
});

// Migration safety copies (tracker #199, src/server/migrationCopyGc.mjs): the request store's `state.sqlite.pre-v<N>-<date>` and the topic store's
// `state.sqlite.pre-resort-…-<date>` are deleted once the date in the name is over 60 days old. At start and then daily; one journal line per file; no setting.
// eslint-disable-next-line no-unused-vars
const { stop: stopMigrationCopyGc } = startMigrationCopyGc();

// The Summary model (cold-cache handoff spec, Part A): the connected model that
// writes handoffs after a long break, session titles and remembered instructions.
// The reconciler picks one at boot (and after a provider change / catalogue
// refresh); the choice lives in config.json, written only by this module.
// Connected SUBSCRIPTION providers = those the box holds a credential for.
async function connectedSubscriptionIds() {
  const held = new Set(await oc.readAuthedProviderIds());
  // The ids are opencode PROVIDER ids (the models' providerID): the Kimi row stands for its region providers.
  return new Set(SUBSCRIPTION_PROVIDERS.flatMap((p) => p.regions ?? [p.id]).filter((id) => held.has(id)));
}
// The user's provider order for hidden work (providerOrder.mjs); it reads the ticked models from modelChoice, built further
// down, so both reach each other at call time.
const providerOrder = createProviderOrder({
  getProviders: oc.getProviders,
  userProviderIds: () => oc.getUserSetUpProviderIds(),
  readRows: () => modelChoice.readRows(),
  configGet: () => local.configGet(),
  configUpdate: async (patch) => {
    const next = await local.configUpdate(patch);
    syncState.applyConfig(next);
    return next;
  },
  subscriptionIds: connectedSubscriptionIds,
  listSnapshots,
  adapterForProviderID,
  publish: (evt) => bus.publish(evt),
});
const summaryModel = createSummaryModel({
  providerOrder: () => providerOrder.ids(),
  listSettlesInMs: () => oc.modelListSettlesInMs(),
  whenListSettled: () => oc.whenModelListSettled(),
  listModels: () => oc.listModels({}, { strict: true }),
  configGet: () => local.configGet(),
  configUpdate: async (patch) => {
    const next = await local.configUpdate(patch);
    syncState.applyConfig(next);
    return next;
  },
  catalog: { matchModel: (id, facts) => catalogMatchModel(id, facts), allModels: () => catalogAllModels() },
  loadPriceCatalog: () => readJsonSync(PRICES_PATH, null),
  readOpencodeConfig,
  subscriptionIds: connectedSubscriptionIds,
  lastUsedModel: (sid) => oc.lastUsedModel(sid),
});
// Triggers (never inside config:get): boot — retried a few times when opencode isn't
// answering yet —, a login landing, each catalogue refresh. Provider key / disconnect
// / Claude sign-in nudge it from the rpc handlers.
function reconcileSummaryModelAtBoot(attempt = 0) {
  summaryModel
    .reconcile()
    .then(() => summaryModel.status())
    .then((s) => {
      if (s.state === "unknown" && attempt < 5) setTimeout(() => reconcileSummaryModelAtBoot(attempt + 1), 30_000).unref();
    })
    .catch((e) => console.warn("[summary-model] boot reconcile failed:", e?.message ?? e));
}
reconcileSummaryModelAtBoot();

// The default model is set as soon as one can be used, and never moved afterwards (defaultModel.mjs).
const defaultModelKeeper = createDefaultModelKeeper({
  whenListSettled: () => oc.whenModelListSettled(),
  userProviderIds: () => oc.getUserSetUpProviderIds(),
  listModels: () => oc.listModels({}, { strict: true }),
  configGet: () => local.configGet(),
  configUpdate: async (patch) => {
    const next = await local.configUpdate(patch);
    syncState.applyConfig(next);
    if (contextModels.setDefaultModel(next?.defaultModel)) streamInterp.reemitAllContext();
    return next;
  },
  opencodeDefault: () => oc.getDefaultModel(),
  getModelPrefs: () => getModelPrefs(),
  seedModelPrefs: async (input) => {
    await seedModelPrefs(input, { publish: (evt) => bus.publish(evt) });
    contextModels.invalidatePrefs();
  },
  listChatSessions: async () =>
    (await tmux.listProjects()).flatMap((p) => (p.windows ?? []).map((w) => w.opencodeSessionId).filter(Boolean)),
  lastReplyModel: (sid) => oc.lastUsedModelStrict(sid),
});
// The chat's model (spec no-auto-model §4), for a launch that names none of its own.
const chatModels = createSessionModelResolver({
  listModels: () => oc.listModels({}, { strict: true }),
  configGet: () => local.configGet(),
  getModelPrefs: () => getModelPrefs(),
  lastReplyModel: (sid) => oc.lastUsedModelStrict(sid),
  readSession: (sid) => oc.readSession(sid),
  agentModel: (directory, agent) => oc.getAgentModel(directory, agent),
});
// (while the model list isn't complete yet the resolver may not find the chat's model in it: the last reply's, else the default)
const chatModelOf = async (sessionId) =>
  (await chatModels.resolve(sessionId))?.model ??
  (oc.modelListSettlesInMs() > 0 ? ((await oc.lastUsedModelStrict(sessionId)) ?? (await local.configGet())?.defaultModel ?? null) : null);

// Boot retries while opencode isn't answering yet.
function ensureDefaultModel(attempt = 0) {
  defaultModelKeeper.ensure().catch((e) => {
    console.warn("[default-model] not set yet:", e?.message ?? e);
    if (attempt < 5) setTimeout(() => ensureDefaultModel(attempt + 1), 30_000).unref();
  });
}
ensureDefaultModel();
onProviderOauthLanded(() => {
  ensureDefaultModel();
  return summaryModel.reconcile();
});
onModelCatalogRefreshed(() => {
  ensureDefaultModel();
  void summaryModel.reconcile();
});

// Shared prompt-delivery engine (BET-375). ONE instance, shared by every
// sender that injects a prompt into an opencode session: the scheduled-prompt
// poller, the capability-job notifier, peer messages, and inbound webhooks.
// It tracks per-session busy state from the opencode event firehose
// (observeEvent, called in the pump below) and DEFERS a delivery when its
// target session is mid-turn — so a scheduled tick, a peer agent, a plugin
// job finishing, or an external webhook can NEVER abort the user's in-flight
// model turn. See src/server/promptDelivery.mjs.
// Auto-handoff (docs/superpowers/specs/2026-10-26-auto-handoff.md): the engine
// that replaces a long conversation with a fresh one carrying a handoff prompt.
// It is also the ONE admission resolver (§6.1): every sender below sends through
// it, so a message for a replaced conversation lands in its successor and one
// that arrives mid-transition is held, never lost or reordered. Its collaborators
// that are built later in the boot (delegate engine, the
// constraint store) are reached lazily.
let requestDeliveryRegistration = null;
const requestDeliveryBridge = createDeliveryBridge(() => requestDeliveryRegistration);
const handoffStore = createHandoffStore({ files: createHandoffFiles({ file: statePath("handoffs.json"), dir: statePath("handoff-records") }) });
const handoffEngine = createProductionHandoff({
  requestDelivery: requestDeliveryBridge,
  oc,
  tmux,
  configGet: () => local.configGet(),
  publish: (evt) => bus.publish(evt),
  delegate: () => delegateEngine,
  openQuestions: (sid) => taskQuestions.openFor(sid), // (built further down: a handoff resumed before that says the cards couldn't be read)
  openAsks: (sid) => asksForHandoff(sid), // (a function declared further down)
  // the automatic handoff budget: the window opencode reports, else the models.dev catalogue's window for the one entry the id matches
  contextLimitFor: (providerID, modelID) => contextLimitFor(providerID, modelID) ?? catalogContextLimit(modelID, catalogMatchModel),
  loadContextLimits: () => refreshModelContextLimits(),
  onLinksChanged: () => sessionStatusRef.current?.linksChanged(),
  onReplaced: (sid) => streamInterp.retireAttention(sid),
  isSideChat: (sid) => !!sideChatsRef?.work.askOfSession(sid), // (side chats are built further down)
  onHeldChanged: (sid) => streamInterp.heldChanged(sid),
  inheritChatOrigin: (pred, succ, directory) => knowledgeEngine.inheritChatOrigin(pred, succ, directory), // a successor keeps its chat's project
  inheritSeat: (pred, succ) => seatAssigner.inherit(pred, succ), // …and its account organisation
  onConversationReplaced: async (pred, succ) => {
    await requestsEngine?.successor(pred, succ);
    await agentsEngine.conversationReplaced(pred, succ);
    topicsEngineRef.current?.live.onConversationReplaced(pred, succ); // the project chat's live session follows (never throws into the handoff)
  },
  constraints: { snapshot: () => optimizerConstraints.snapshot() },
  extractConstraints: (sid, opts) => extractAndStoreConstraints(sid, opts),
  // Cold-cache handoff (spec B1): the Summary model ONLY when its status is `ok`
  // (never the session's own model), the shared effective cache TTL, a strict
  // session-less one-shot, and the session model's list price for the Rewrite estimate.
  summaryModel: () => summaryModel.activeModel(),
  cacheTtlMs: async () => {
    try {
      return optimizerCacheTtlMs((await optimizerSummary())?.ttl ?? null);
    } catch {
      return COMPACT_CACHE_TTL_FALLBACK_MS;
    }
  },
  generateCheap: (model, instruction, { signal } = {}) => oc.generateTextStrict({ instruction, model, signal }),
  listPrice: async ({ providerID, modelID }) => {
    try {
      const [config, providers, models, subs] = await Promise.all([
        readOpencodeConfig().catch(() => null),
        oc.getProviders().catch(() => null),
        oc.listModels().catch(() => []),
        connectedSubscriptionIds().catch(() => new Set()),
      ]);
      const model = models.find((m) => m.providerID === providerID && m.id === modelID) ?? null;
      const oneHour = isOneHourModel({ config, providers, providerID, modelID });
      const listPrice = resolveListPrice({ providerID, modelID, config, catalog: readJsonSync(PRICES_PATH, null), model, oneHour });
      return { listPrice, oneHour, subscription: subs.has(providerID) };
    } catch {
      return null;
    }
  },
  loadState: () => handoffStore.load(),
  snapshotState: (state) => handoffStore.snapshot(state),
  saveState: (snapshot) => handoffStore.write(snapshot),
});
replacedChats.current = handoffEngine;
// Shared knowledge §9.2: the durable record of WHO authored each prompt message. Installed before
// anything can send one; the SAME instance is
// the knowledge engine's evidence check (`isUserAuthoredRef`).
const promptOrigins = createPromptOrigins();
// Set after the registry/agents are ready; no request DB is opened merely by import.
let requestsEngine = null;
// Background work budget (spec 2026-11-17 §8, §17.16): "has the user started a turn lately" rides the one chokepoint
// every prompt passes through (a `user` origin is set only by a human's send — desktop or phone). Background sessions
// are excluded by `noteUserPrompt`, assigned where the budget is created (it needs engines built further down). 0 after a restart.
let lastUserPromptAt = 0;
let noteUserPrompt = null;
// The chat supervisor (level 1 of the supervision tree, src/server/chatSupervisor.mjs): built further down; every hook below is a no-op until then.
let chatSupervisor = null;
let killedCommandNotices = null; // built with the supervisor
oc.setPromptOrigins({
  record: (a) => {
    try {
      if (a?.origin === "user" && typeof a.sessionID === "string") {
        noteUserPrompt?.(a.sessionID);
        chatSupervisor?.noteUserPrompt(a.sessionID); // the user wrote: a Stop is over and an incident is theirs
      }
    } catch {
      /* presence bookkeeping never fails a prompt */
    }
    const recorded = promptOrigins.record(a);
    // The owner wrote something: the project's summary is due (inside its 15-minute throttle) — the Fleet summary writer's own debounce hears this hint
    try {
      if (recorded && a?.origin === "user") bus.publish({ kind: SUMMARY_HINT_KIND, payload: {} });
    } catch {
      /* a hint never fails a prompt */
    }
    return recorded;
  },
  // who sent each of these messages (a Map by id): stamped as `info.origin` onto the transcript's background user messages
  getRecords: (ids) => promptOrigins.getRecords(ids),
  // is the session running right now? (null: the interpreter has not seen it) — read before a user prompt is sent and recorded with it
  isBusy: (sid) => {
    const st = streamInterp.getState(sid);
    return st ? st.running === true : null;
  },
});
const promptDelivery = createPromptDelivery({
  // The admission seam: resolves to the live session.
  sendPrompt: (args) => handoffEngine.admitOwnedPrompt(args), // accepted here: kept through a switch
  isSwitching: (sid) => handoffEngine.isSwitching(sid),
  resolveTarget: (sid) => handoffEngine.resolveAdmissionTarget(sid),
  getSessionStatus: (sid) => oc.getSessionStatus(sid),
  // A scheduled firing waiting behind a busy turn is dropped when its schedule is cancelled (see schedule.mjs).
  isCancelled: isJobCancelled,
});
// A cancelled schedule also recalls its firing held in the handoff admission journal (durable, survives a restart).
setJobCancelledHook((scheduleId) => handoffEngine.dropHeldForSchedule(scheduleId));
// Re-check sessions that have been "busy" and silent for a long time.
promptDelivery.startStaleSweep();

// Box timezone (spec 2026-10-29-desktop-timezone): the desktop reports its OS zone on the
// presence heartbeat; this sets TZ for manta-server at once and for opencode via its service
// definition, restarting opencode only while no session is running. Started BEFORE the
// schedule poller so cron is evaluated in the stored zone from its very first tick.
const opencodeService = createOpencodeService();
// What the rest of this module needs read from disk is read HERE, before any boot work (recoveries, pollers) is started: a
// top-level `await` further down lets that work run while the constants below it don't exist yet. Add none there.
// Secret files move out of commands' reach (secretsMove.mjs) before anything below reads one; then the password leaves the
// opencode unit. A failure is logged and the box runs as before.
const secretsLocked = await setUpSecretsLock({ payloadRoot: PROJECT_ROOT });
await opencodeService.protectPassword({ locked: secretsLocked }).catch((e) => console.warn(`[secrets-lock] the OpenCode password is still in its service file: ${e?.message ?? e}`));
const boxAuth = await ensureAuth();
const SERVER_VERSION = await readServerVersion(PROJECT_ROOT);
const bootConfig = await local.configGet();
// The address a task's machine calls back, "" without one: a private one (Tailscale) can't be reached from there, and on macOS the
// installer sets up no public one.
function machineAddress() {
  const url = publicBaseUrl();
  return process.platform === "darwin" || isPrivateServerUrl(url) ? "" : url;
}
// The user's own servers (ownServers.mjs): they call the box. With none added, no file and no timer.
const ownServers = createOwnServers({
  releaseRoot: PROJECT_ROOT,
  boxId: () => boxAuth.box_id,
  // (both are made below; a server calls only once this box listens)
  busy: (serverId) => workers.serverBusy(serverId),
  changed: () => void serversApi.changed(),
  removed: () => void workers.serversRemoved().catch((e) => console.warn(`[servers] the coordinator did not hear of a removal: ${e?.message ?? e}`)),
});
// Tasks on machines (workers.mjs): nothing starts while workers are off. Everything here is read at call time.
const workers = await createWorkers({
  oc,
  engine: () => delegateEngine,
  records: () => loadDelegateJobsShared(),
  git: (args, opts) => gitRun(args, opts),
  copiesDir: join(agentReposRoot(), "workers"),
  registry: () => openedRegistry(),
  seats: () => seatAssigner,
  onAccounts: (listener) => {
    const off = bus.subscribe((evt) => evt?.kind?.startsWith("accounts.") && listener());
    const offRefresh = accountsService.onRefreshOutcome(() => listener());
    return () => (off(), offRefresh());
  },
  publicUrl: machineAddress,
  boxId: () => boxAuth.box_id,
  api: `http://127.0.0.1:${Number(process.env.MANTA_MOBILE_PORT ?? 8787)}`,
  releaseRoot: PROJECT_ROOT,
  onEvent: (raw) => onOpencodeEvent(raw),
  resync: (ids) => resyncAfterReconnect(ids),
  hasForm: (id) => taskQuestions.hasForm(id),
  askHolder: (kind, id) => pendingAsks.holderOf(kind, id),
  onAccountRefused: (why) => void ownFreestyleKey.refused(why),
  ownServers,
  taskSecrets: (asked) => secretAccess.machineFiles(asked),
});
// Where sandbox time goes (sandboxTime/): nothing is read until the page asks. (`openedRegistry` is made below; it is read at a call.)
const sandboxTime = createSandboxTime({
  projects: async () => {
    const registry = await openedRegistry();
    if (!registry) throw new Error("the project registry isn't ready yet");
    return registry.list();
  },
});
// The app's calls about them. Its address is the one the box really has, Tailscale included: a server, unlike a machine, can use that.
const serversApi = createServersApi({ ownServers, views: () => workers.servers(), sandboxes: () => workers.sandboxes(), setFreestyleLimit: (key, value) => workers.setFreestyleLimit(key, value), setTaskLimit: (value) => local.setTaskLimit(value), sandboxTime, box: () => readBox({ runningTasks: () => delegateEngine.runningJobCount(), places: maxRunningJobs(), limits: local.taskLimitState }), address: () => publicBaseUrl(), publish: () => bus.publish({ kind: "servers.changed" }) });
const boxTimeZone = createBoxTimeZone({
  loadStored: async () => (await local.configGet())?.boxTimeZone ?? null,
  saveStored: async (tz) => void (await local.configUpdate({ boxTimeZone: tz })),
  service: opencodeService,
  readRunningTz: () => readRunningOpencodeTz({ supervisor: opencodeService.supervisor }),
  listActiveSessionIds: async () => workers.localSessions(await oc.listActiveSessionIds()),
  restart: () =>
    restartOpencodeService({
      service: opencodeService,
      restartSystemd: () => restartOpencode(),
      invalidate: (opts) => oc.invalidateProvidersCache(opts),
    }),
});
await boxTimeZone.start();

// The internal-sessions provenance store moved out of the retired CTO's folder: copy it across once, before
// anything reads it (an existing new file is never overwritten, so booting again changes nothing). Only after
// that copy has finished is the retired feature's data deleted.
await migrateLegacyInternalSessions();
await removeLegacyCtoData();
// Manta's own GitHub sign-in used to be the shared secret GITHUB_TOKEN, which every agent can ask for: move it into Manta's private store,
// once (never throws; a failure keeps the shared entry and retries at the next start). Tracker #119. It first empties the store's old place in
// the state folder, so no sign-in file is left there (#324).
await moveSharedSignIn();

// Temp files of an interrupted atomic store write (a crash, or a full disk before writeJsonAtomic cleaned up after itself) are never
// reused; remove the ones left in the state folder, any store's, once per boot. A file under 10 minutes old is kept (a write in flight).
{
  const leftovers = (await removeStaleTempFilesIn(statePath())) + (await removeStaleTempFilesIn(join(hiddenRoot(), STATE_DIRNAME))) + (await removeStaleTempFilesIn(statePath("handoff-records")));
  if (leftovers > 0) console.log(`[state] removed ${leftovers} leftover temp file(s) of interrupted store writes`);
}

// Scheduled-prompt engine: durable jobs in ~/.manta/schedule.json, fired
// by re-submitting the stored prompt into its opencode session — the
// scheduled work then streams into the user's open ChatPanel as a new turn.
// Server-owned (survives Mac-app-close / reboot). The remote AI creates jobs
// via the global opencode `schedule` tool → POST /api/schedule (below). See
// src/server/schedule.mjs + docs/. Delivery routes through the shared
// prompt-delivery engine so a firing while the session is busy is deferred,
// not aborted.
// eslint-disable-next-line no-unused-vars
const { stop: stopSchedulePoller } = startSchedulePoller(
  {
    sendPrompt: (args) => promptDelivery.deliver(args),
    isSwitching: (sid) => handoffEngine.isSwitching(sid),
    fireNotify: (args) => push.fireNotify({ ...args, source: "reminder" }),
    publish: (evt) => bus.publish(evt),
  },
  { intervalMs: 30000 },
);

// set once the artifact record and the request store exist (work modes S2): a routine run's report as an artifact, and whether a failed run was picked up
let routineReportSink = null;
let routineReadSink = null;
let routinePagesSink = null;
let routineFailuresSink = null;
let routineNewsSink = null;
// a command of a task or routine run, redacted before it is stored or shown; null: it couldn't be checked
async function redactCommandText(text) {
  const r = await trialScanner.redact(String(text ?? ""));
  return r.unavailable ? null : r.text;
}
// Routines (src/server/routines.mjs, spec docs/superpowers/specs/2026-10-30-routines-design.md):
// server-owned scheduled work whose every run starts a fresh HEADLESS opencode session. The
// poller (started further down) reconciles runs a previous process left in flight, then ticks (scheduling + the FIFO
// queue); the opencode pump feeds the engine raw + lifecycle events (observeRaw /
// observeLifecycle below); `routines:*` rpc channels and /api/routines* serve the UI and the AI.
const routinesEngine = createRoutinesEngine({
  ...routinesStoreDeps,
  // a run cut off by a restart is resumed once, behind the same gate as a task (both built further down)
  mayRepeat: async (a) => ((await mayStartRecovery(a.jobId, "resume")) ? (await repeatGateLater).mayRepeat(a) : "ask"),
  recoveryView,
  sentBy: async (jobId, how) => (await repeatGateLater).sentBy(jobId, how),
  cutCommands: (job) => readJobCutCommands(job, { listRawTimeline: (sid, o) => oc.listRawTimeline(sid, o), listInbox: (sid) => oc.listInbox(sid), redactText: redactCommandText }),
  recovery: { holdsRun: (id) => recoverySink?.holdsRun(id) === true, closeRun: (id) => recoverySink?.closeRun(id) },
  failureNews: (a) => routineNewsSink(a),
  // the model a run is given (spec no-auto-model §2, §3, §6): all read at call time, they are built further down
  requireModel: (input, opts) => modelChoice.requireModel(input, opts),
  defaultModel: async () => modelOfKey(await namedModels.forNew()) ?? (await local.configGet())?.defaultModel,
  modelUnavailable: (model) => modelGone.unavailable(model),
  pendingModel: (routine) => namedModels.forRoutine(routine),
  // (both sinks are built further down; before they are, recording throws and the failure notifies as usual)
  recordFailure: FAILURE_RECOVERY ? (jobId) => recordRunNow({ loadJobs: () => delegateEngine.loadRecordsStrict(), runBinder: () => runItemSink, ledger: recoverySink })(jobId) : null,
  oc,
  tmux,
  local: {
    gitAddWorktree: (a) => local.gitAddWorktree(a),
    gitRemoveWorktree: (a) => local.gitRemoveWorktree(a),
    git: (args) => gitRun(args),
  },
  push,
  // what the user set to "Never" holds in routine runs, named agent or not (both are built further down, so read at call time)
  autonomyPolicy: () => autonomyPolicy(),
  projectActions: { listed: (a) => projectActions.listed(a) },
  // Agents Phase 2: a routine can run as an agent. The agents engine is created further down, so it is read at call time
  // (an async wrapper: a call before it exists is a rejection the routine handles, never a synchronous throw).
  agents: {
    routineAgent: async (slug, directory, opts) => agentsEngine.routineAgent(slug, directory, opts),
    // Agent screens §5.4: the monthly refresh runs as a delegate task started by the agents engine; the same wrappers (read at call time)
    refresh: async (slug, ctx) => agentsEngine.refresh(slug, ctx),
    // the weekly team check-up ("fleet-checkup"): the Architect's round over the fact sheet, and the highlights the run's report opens with
    checkup: async (ctx) => agentsEngine.checkup(ctx),
    checkupHighlights: async (jobId) => agentsEngine.checkupHighlights(jobId),
    changesForJob: async (jobId) => agentsEngine.changesForJob(jobId),
    outcomeLinesForJob: async (jobId) => agentsEngine.outcomeLinesForJob(jobId),
  },
  // Routine runs as background jobs of the project chat (all read at call time: the job and agents engines are built further down):
  // the job engine's own launch and stop, the project a folder belongs to and its chat, the tasks a chat started.
  jobs: {
    start: (input) => delegateEngine.startJob(input),
    stop: (id) => delegateEngine.stopJob(id),
  },
  chats: {
    projectOf: (directory) => agentsEngine.routineProjectOf(directory),
    open: (input) => agentsEngine.routineChat(input),
  },
  // the item a routine names (`item` on routine_create / routine_update) must be one of the project that owns its folder
  itemIdOf: async ({ directory, item }) => {
    const project = await agentsEngine.routineProjectOf(directory);
    return (project && trackerEngine.workSeam.itemNamed(project.slug, item)?.id) ?? null;
  },
  // a routine's folder must belong to a project with a folder on this box (a refusal at create / folder change; read at call time like the rest)
  projectFolderOf: async (directory) => {
    if (!knowledgeEngine.registry) throw new Error("the project registry isn't ready yet");
    return agentsEngine.routineFolderOf(directory);
  },
  // the project a routine shows under on the Routines page: the project registry's (the identity the tracker and the Work reads use), read at call time like the rest
  projectNameOf: (directory) => registryProjectName(knowledgeEngine.registry)(directory),
  jobsOf: async (sessionId) => ((await delegateEngine.loadRecords()) ?? []).filter((j) => j.parentSessionID === sessionId),
  // the work-tracker items a run filed: its report links them (the tracker engine is built further down, read at call time)
  itemsOfRun: (runId) => trackerEngine.itemsOfRun(runId),
  // work modes S2: a run's filed report becomes an artifact of its project; the Schedules count of failed runs asks whether the work store says one was picked up.
  // Both are built once the request store exists: before that a call throws, which the engine logs and retries (a report) or counts as not picked up (a failure).
  deliverReport: (a) => {
    if (!routineReportSink) throw new Error("the artifact record isn't ready yet");
    return routineReportSink(a);
  },
  // a run that was read has its report in Ready set seen (the engine logs a failure; the read has succeeded)
  onRunsRead: (runs) => {
    if (!routineReadSink) throw new Error("the artifact record isn't ready yet");
    return routineReadSink(runs);
  },
  // HTML artifacts step 2: the pages a run delivered while it ran (the report page draws them in its card)
  pagesOfRun: (a) => {
    if (!routinePagesSink) throw new Error("the artifact record isn't ready yet");
    return routinePagesSink(a);
  },
  failurePickedUp: (run) => {
    if (!routineFailuresSink) throw new Error("the work store isn't ready yet");
    return routineFailuresSink.pickedUpReason(run.jobId);
  },
  // a delegate job record by id (null: gone; throws when the store can't be read): the refresh run's safety net reads it
  getJob: async (id) => ((await delegateEngine.loadRecordsStrict()) ?? []).find((j) => j.id === id) ?? null,
  publish: (evt) => bus.publish(evt),
  config: () => local.configGet(),
  generateText: (a) => oc.generateText(a),
  resolveSession: (sid) => handoffEngine.resolveAdmissionTarget(sid).target,
  schedule: {
    listJobs: () => listJobs(undefined),
    createJob: (input) => createJob(input, BUS_PUBLISH_DEPS),
    deleteJob: (id) => deleteJob(id, BUS_PUBLISH_DEPS),
  },
});
// A store written by an older release is brought down to what the retention rules keep today before anything else reads it (never throws).
compactRoutinesStore(routinesEngine).catch((e) => console.warn("[routines] boot compaction failed:", e?.message ?? e));
// Deferred mobile-push deliveries (BET-1044): every 30s, resolve notifications
// parked by the router (deferMobile) against the live desktop state and deliver
// the ones whose user has gone away. See push.mjs / startDeferredMobilePoller.
// eslint-disable-next-line no-unused-vars
const { stop: stopDeferredMobilePoller } = push.startDeferredMobilePoller();

// Subscription plan usage engine (BET-737): polls each connected provider
// adapter (claude/codex/kimi — src/server/usageAdapters/) for its rolling-5h
// + weekly plan usage and publishes `usage.updated` on the bus whenever the
// snapshot set actually changes. State is an in-memory cache (the poll
// interval IS the cache TTL); the read side is the `usage:list` RPC channel
// (src/server/rpc.mjs → usage.mjs listSnapshots()). NOT the context-window
// indicator — see src/server/usage.mjs for that boundary.
// Optimizer P2.3 (BET-1345): the pacing state. Reads/writes
// `optimizer-pacing.json` through the shared jsonStore atomic writer; observes
// the usage poller's publish point to accumulate a deficit queue per quota
// window, and serves the per-provider shadow price the router folds in.
// `ledgerTokens` is the MEASURED token total per provider (modelLedger),
// memoised behind a short TTL inside the pacing state — a null ledger read
// means NO pacing pressure (fail-open, never a guess). Created BEFORE
// startUsagePoller and buildHandlers so both share one instance — the const
// must be initialised before it is referenced (a TDZ ReferenceError here
// crashes the server on boot, and tests never load index.mjs to catch it).
const optimizerPacing = createPacingState({
  load: () => readJsonSync(statePath("optimizer-pacing.json"), {}),
  save: (s) => writeJsonAtomic(statePath("optimizer-pacing.json"), JSON.stringify(s, null, 2)),
  now: Date.now,
  ledgerTokens: async () =>
    providerTokenTotals({ sinceMs: Date.now() - ROUTING_LEDGER_WINDOW_MS }),
});

// Multi-account (spec §2/§6, phase 1): the seat store. Discovery adopts the
// logins already on the box (the live Claude file, any seat directories under
// ~/.manta-secrets/accounts/claude, opencode's OpenAI entry) into
// ~/.manta/accounts.json. It is idempotent and never throws; the usage poller
// and the credential-refresh sweep below both read seats through this service,
// and a provider with no seats keeps today's single-credential behaviour.
const accountsService = createAccountsService();
void accountsService.discover({ force: true });

// The LIVE ChatGPT (Codex) login is opencode's own and opencode only refreshes it
// on a model request, so while Codex sits idle it expires and the usage dial
// vanishes (every usage call 401s). One refresher, shared by the proactive sweep
// and the usage poller's 401 recovery, so the two can never spend the same
// rotating refresh token twice.
const liveCodexRefresher = oc.createLiveCodexRefresher(accountsService);
const codexOnUnauthorized = createUnauthorizedHandler({
  live: liveCodexRefresher,
  seatStates: (provider) => accountsService.seatStates(provider),
  refreshSeat: (t) => oc.refreshCodexSeatAndNote(accountsService, t),
  readSeatEntry: readCodexEntry,
});
// A Claude SEAT (not the live login) whose usage call answers 401: refresh it once,
// and if that does not bring it back mark it signed out; a later good reading
// clears the mark. See claudeSeatHealth.mjs.
const claudeSeatHealth = createClaudeSeatHealth({
  seatStates: (provider) => accountsService.seatStates(provider),
  refreshSeat: (t) => oc.refreshClaudeSeatAndNote(accountsService, t),
  markSignedOut: (provider, seatId) => accountsService.markSeatSignedOut(provider, seatId),
  noteReadingOk: (provider, seatId) => accountsService.noteSeatReadingOk(provider, seatId),
});
const usageOnUnauthorized = (args) =>
  args?.adapterId === "claude" ? claudeSeatHealth.onUnauthorized(args) : codexOnUnauthorized(args);

// Multi-account phase 3: the bus events (`accounts.updated`, throttled to one per
// provider per second, and `accounts.moved`). A store change, a conversation
// being placed or moved, and every fresh usage reading all mean "the list a
// client holds may be stale".
const accountsEvents = createAccountsEvents({ publish: (evt) => bus.publish(evt) });
accountsService.onChange(({ provider }) => accountsEvents.updated(provider));
// eslint-disable-next-line no-unused-vars
const stopAccountsUsageEvents = bus.subscribe((evt) => {
  if (evt?.kind === "usage.updated") for (const p of ACCOUNT_PROVIDERS) accountsEvents.updated(p);
});

// Multi-account phase 2: which seat a conversation's requests use. Called by the
// `manta-accounts` opencode plugin (GET /api/accounts/resolve, POST
// /api/accounts/refresh below); each call also proves the plugin is installed,
// which is what turns per-conversation routing on (accounts.mjs).
// K (full 5h windows per weekly window), measured from paired readings the usage
// poller feeds it below; read by the placement rules through `kFor` and by the
// `usage:calibration` RPC.
// The per-request placement log; its queue counters ride on `usage:calibration`.
const seatAttribution = createSeatAttribution();
const usageCalibration = createUsageCalibration({ queueStats: () => seatAttribution.stats() });
const seatAssigner = createSeatAssigner({
  kFor: (provider) => usageCalibration.readerFor(provider),
  attribution: seatAttribution,
  accounts: accountsService,
  listSeatSnapshots,
  onChange: (provider) => accountsEvents.updated(provider),
  onMoved: (evt) => {
    // A reset-soon move and a weekly-deadline rebalance are routine optimisation (the cache is shared within an org, so they cost nothing) — no in-chat notice.
    if (!evt.silent && evt.reason !== "reset-soon") accountsEvents.moved(evt);
    // Phase 4: every automatic move is also a line in the activity log — the
    // same trust surface the optimizer uses ("Moved a conversation from …").
    // `optimizerActivity` is declared further down; this runs long after startup.
    optimizerActivity.append(seatMoveActivityEntry(evt)).catch((e) => console.warn("[accounts] logging a seat move failed:", e?.message ?? e));
    // A conversation asleep in an opencode retry (the 429 backoff) is woken by
    // the move. `seatRetryWatch` is declared further down (late-bound, like
    // `optimizerActivity`); the event fires long after startup.
    void seatRetryWatch.onMoved(evt);
  },
  refreshSeatCredentials: (provider, t) =>
    provider === "claude"
      ? oc.refreshClaudeSeatAndNote(accountsService, { seatId: t.seatId, dir: t.dir })
      : oc.refreshCodexSeatAndNote(accountsService, { seatId: t.seatId, file: t.file }),
});
// The seat table (the in-memory seat states every placement reads) is rebuilt in
// the background: now, every 10 s, on an accounts store change, on a seat directory
// change and after any seat refresh outcome (seatTable.mjs). A refresh rewrote the
// seat's file — and a refresh that worked also clears the seat's limit / auth marks.
accountsService.onRefreshOutcome(({ provider, seatId, outcome }) => seatAssigner.noteRefreshOutcome(provider, seatId, outcome));
seatAssigner.start();
// Pins are saved write-behind (a few seconds after a change): flush on shutdown so a
// restart does not forget the last placements, then exit (shutdownFlush.mjs).
// The background budget's current-hour refusal rows are coalesced in memory: write them too (it is created further down,
// so a signal this early finds nothing to flush — the settled-promise wrapper swallows that).
// A restart first drains the HTTP surface (drain.mjs: in-flight requests finish, sockets close with a reconnect hint), then
// flushes. `httpDrain` is created where the listeners are (below); a signal before that has nothing to drain.
let httpDrain = null;
installShutdownFlush({
  // (a voice call's waiting notifications go out first: the call's end released them)
  drain: () => push.drainAfterNews(() => httpDrain?.drain()),
  // Also waits for the store writes already started (jsonStore.mjs), so a background write queued just before the signal lands.
  flush: () => Promise.allSettled([(async () => seatAssigner.flush())(), (async () => backgroundBudget.flushEvidence())(), settleJsonWrites(), workers.close(), windowsTrial.flush()]),
});
// a server's held poll is answered at once: the drain above must not wait for it
for (const signal of ["SIGTERM", "SIGINT"]) process.prependListener(signal, () => ownServers.wakeAll());
// Multi-account phase 3: the `accounts:*` RPC surface (list, mode, active seat,
// rename, remove, add-a-seat sign-in). The sign-in flows are the EXISTING ones —
// the claude-login launcher (pointed at the seat's own directory) and opencode's
// OpenAI OAuth — started through the same code the connect card uses.
const accountsManager = createAccountsManager({
  accounts: accountsService,
  seatAssigner,
  listSeatSnapshots,
  // The Settings views read the seat table (memory), not disk + opencode on every click (#76).
  readSeatStates: readSeatStatesFrom(seatAssigner.seatTable, (provider) => accountsService.seatStates(provider)),
  refreshSeatStates: () => seatAssigner.refreshSeatTable(),
  kFor: (provider) => usageCalibration.readerFor(provider),
  claudeLogin: {
    start: (configDir, seatId) => startClaudeLogin("anthropic", { configDir, seatId }),
    cancel: (sessionKey) => {
      cancelClaudeLogin(sessionKey, { force: true });
      pty.kill(sessionKey);
    },
  },
  codex: {
    startConnect: async () => {
      let epoch;
      const connect = await providerAuthStart(oc, "openai", { onOauthEpoch: (e) => (epoch = e) });
      return epoch === undefined ? connect : { ...connect, epoch };
    },
    readLive: () => oc.readLiveCodexEntry(),
    restoreEntry: (entry) => oc.setProviderAuthEntry("openai", entry),
  },
  // A seat that just landed or was re-signed shows its usage straight away.
  // `usagePollerTick` is declared further down; this only runs long after startup.
  refreshUsage: () => usagePollerTick(),
});
onProviderOauthLanded((evt) => accountsManager.onProviderLoginLanded(evt));
// A seat sign-in is resolved by looking at its credentials file, not by a client
// asking: the login can finish after the panel stopped polling. Short cadence,
// and a tick with no sign-in in flight does nothing at all.
// eslint-disable-next-line no-unused-vars
const { stop: stopAccountsFlowSweep } = startPoller(() => accountsManager.tick(), {
  intervalMs: 5_000,
  label: "accounts-flows",
});
// ONE limit handler (mark limited → debounced usage refresh → reconsider) shared
// by the usage-stop engine's `session.error` path, the retry watch and the
// plugin's POST /api/accounts/limit, so they share the 30 s refresh debounce.
// `usagePollerTick` is declared just below; it is only called lazily.
const seatLimitSignal = createLimitSignalHandler({ refreshUsage: () => usagePollerTick(), assigner: seatAssigner, meteredProviders: USAGE_ADAPTERS.map((a) => a.id) });
const handleAccountsRoute = createAccountsRouteHandler({
  seatAssigner,
  readJson: (req) => readJsonBody(req),
  respondJson: (res, status, body) => respondJson(res, status, body),
  refreshUsageInBackground: (provider) => seatLimitSignal.refreshInBackground(provider),
});

// eslint-disable-next-line no-unused-vars
const { stop: stopUsagePoller, tick: usagePollerTick } = startUsagePoller(bus, {
  // Optimizer P2.3 (BET-1345): the pacing controller observes the SAME publish
  // point as recordWindowObservations — no second poller, no adapter change.
  pacing: optimizerPacing,
  calibration: usageCalibration,
  seats: accountsService,
  onUnauthorized: usageOnUnauthorized,
  onSeatSignedOut: (args) => claudeSeatHealth.onSignedOut(args),
  onSeatOk: (args) => claudeSeatHealth.onSeatOk(args),
  // A Go key the usage call rejects (401 / 403) reaches the Accounts row and Auto through the account health.
  onReading: async ({ adapterId, ...reading }) => {
    const providerID = await providerIDForAdapter(adapterId);
    return providerID ? providerHealth.noteUsageRead({ providerID, ...reading }) : undefined;
  },
});

// Usage-stop resume engine (BET-1048): watches the ARMED entries in the
// usage-stopped record and resumes them once their provider's usage genuinely
// recovers — sending the literal "Keep going" on the model pinned in the
// record, staggered a few seconds apart, via the shared prompt-delivery engine
// (so a mid-turn conversation defers until idle). It reuses THIS usage poller:
// every `usage.updated` snapshot drives a check, and a one-shot re-check timer
// at the earliest still-limited provider reset forces usagePollerTick() to
// re-fetch immediately — no second polling loop. observeEvent is fed the
// opencode pump below. This engine replaces (and only the engine replaces) the
// old renderer-side reset+60s continuation path, which is deleted.
const resumeEngine = createUsageResumeEngine({
  markRan: (input) => markStoppedRan(input, { publish: (evt) => bus.publish(evt) }),
  bumpAttempts: (input) => bumpStoppedAttempts(input, { publish: (evt) => bus.publish(evt) }),
  deliver: (args) => promptDelivery.deliver(args),
  providerIDForAdapter,
  forceRecheck: () => usagePollerTick(),
  publish: (evt) => bus.publish(evt),
});
// Stale-entry sweep for the usage-stopped record: drops conversations whose
// session was deleted or no longer has a sidebar window, and unarmed ones whose
// provider has recovered since the stop. Runs every minute and, on every usage
// poll, just BEFORE the resume engine plans its batch (armed entries are never
// cleared for recovery — resuming them is the engine's job).
const stoppedReconciler = createStoppedReconciler({
  remove: (input) => removeStopped(input, { publish: (evt) => bus.publish(evt) }),
  sessionExists: (sid) => oc.sessionExists(sid),
  visibleSessionIds: async () => {
    const ids = new Set();
    // Unfiltered (null install home): include the server's own project too, so
    // a conversation there is never mistaken for one with no window.
    for (const p of await tmux.listProjects(null)) {
      for (const w of p.windows ?? []) if (w.opencodeSessionId) ids.add(w.opencodeSessionId);
    }
    return ids;
  },
  snapshots: () => listSnapshots(),
});
stoppedReconciler.start();
// eslint-disable-next-line no-unused-vars
const stopUsageResume = bus.subscribe((evt) => {
  if (evt?.kind === "usage.updated" && Array.isArray(evt.payload?.snapshots)) {
    // Sweep stale entries FIRST so the resume batch never plans a "Keep going"
    // for a conversation that is already gone or windowless.
    const snapshots = evt.payload.snapshots;
    void stoppedReconciler
      .run()
      .then(() => resumeEngine.deliverSnapshots(snapshots))
      .catch((e) => console.warn("[usage-resume] deliverSnapshots failed:", e?.message ?? e));
  }
});
// Prime on startup: covers the poller's immediate first tick racing our
// subscription, and the "box asleep across the reset -> run on wake, however
// late" case — evaluate now against whatever the poller already has cached.
// Safe by construction: with no reading yet (the pre-first-poll cache is
// empty) the engine WAITS, so this warmup can never send "Keep going" before
// the first real poll confirms quota returned. Recovery is then driven by the
// first real `usage.updated`.
// Chained after the startup sweep for the same reason as the usage path.
void stoppedReconciler
  .run()
  .then(() => resumeEngine.deliverSnapshots(listSnapshots()))
  .catch((e) => console.warn("[usage-resume] initial deliverSnapshots failed:", e?.message ?? e));

// Usage-stop enrolment (BET-1047 stage 1): derives durable "stopped
// conversation" records from the opencode stream (see usageStopEnroll.mjs).
// Either a refusal-word match or the provider's meter sitting at its limit
// (re-checked on the failure via the EXISTING usage adapters) enrols a
// conversation into the stoppedStore. observeEvent is called from the pump
// below. Scope: the three subscription providers only.
// The shared "is this plan at its limit, until when" fact (providerLimits.mjs, spec 2026-12-17 §4.L): fed by the poller's windows and by every
// failed turn that is a plan limit, first-call refusals included. It informs the tracker's breaker; it never picks or swaps a model.
const providerLimits = createProviderLimits({
  adapterForProviderID,
  windowsOf: (adapterId, seatId) => {
    const snap = (seatId ? listSeatSnapshots() : listSnapshots()).find((x) => x.provider === adapterId && (!seatId || x.seatId === seatId));
    return snap ? { windows: snap.windows, fetchedAt: snap.fetchedAt } : null;
  },
});
const usageStopEngine = createUsageStopEngine({
  limits: providerLimits,
  // a refusal on a task's very first call has no step event to name its model: the task's own record does
  resolveModel: async (sessionId) => {
    const job = ((await delegateEngine.loadRecordsStrict()) ?? []).find((j) => j.childSessionID === sessionId);
    const model = typeof job?.model === "string" ? job.model : null;
    const cut = model ? model.indexOf("/") : -1;
    return cut > 0 ? { providerID: model.slice(0, cut), modelID: model.slice(cut + 1) } : null;
  },
  seatOf: (sessionId) => seatAssigner.sessionAssignment(sessionId)?.assignment?.seatId ?? null,
  upsert: (input) => upsertStopped(input, { publish: (evt) => bus.publish(evt) }),
  recheckAtLimit: (adapterId) => recheckAdapterAtLimit(adapterId),
  // Multi-account: a turn that hit a rate/usage limit forces a fresh usage poll
  // and re-places the conversation on a seat with room (seatLimitSignal.mjs).
  onLimitSignal: seatLimitSignal,
  resolveWorkspace: async (sessionId) => {
    try {
      const dir = await oc.getSessionDirectory(sessionId);
      if (!dir) return "";
      const leaf = basename(dir);
      return leaf || dir;
    } catch {
      return "";
    }
  },
});

// Seat retry watch (docs/superpowers/specs/2026-10-12-seat-switch-mid-turn.md,
// layer 2): a seat that hits its limit mid-turn makes opencode SLEEP in a 429
// retry (a `session.status` retry event, never a `session.error`). When that
// conversation has been moved to another seat, abort the sleep and say "Keep
// going". Fed by the event pump below and by the seat assigner's `onMoved`.
const seatRetryWatch = createSeatRetryWatch({
  sessionAssignment: (sid) => seatAssigner.sessionAssignment(sid),
  conversationSeatFull: (sid) => {
    const a = seatAssigner.sessionAssignment(sid);
    return a ? seatAssigner.conversationSeatFull(a.provider, sid) : null;
  },
  reconsider: (provider, sid) => seatAssigner.reconsider(provider, sid),
  // The sweep asks opencode itself which sessions are asleep in a retry. Only
  // directories holding a session that has a seat matter (a box can know ~100).
  listDirectories: () => oc.knownSessionDirectories((sid) => !!seatAssigner.sessionAssignment(sid)),
  // A deleted worktree is never asked about (its status read only fails); any other stat error leaves the question to opencode.
  directoryExists: (dir) => stat(dir).then(() => true, (e) => e?.code !== "ENOENT"),
  listStatuses: (dir) => oc.listSessionStatuses(dir),
  sessionDirectory: (sid) => oc.cachedSessionDirectory(sid),
  onLimitSignal: seatLimitSignal,
  abortSession: (sid) => oc.abortSession(sid),
  // The last user message pins the model "Keep going" goes out on (so the
  // resumed turn keeps the user's model). A recent window first; the whole
  // transcript only if a long turn pushed the user message out of it.
  lastUserModel: async (sid) =>
    lastUserModelFromMessages(await oc.listMessages(sid, { limit: 100 })) ??
    lastUserModelFromMessages(await oc.listMessages(sid)),
  deliver: (args) => promptDelivery.deliver(args),
});
// A retry event fires once per attempt (hours apart for a plan limit) and is
// lost across a restart, and nothing else moves a sleeping conversation — so the
// watch also polls opencode. One run shortly after startup, then every minute (15 directories a time, in rotation);
// `sweep()` carries its own in-flight guard and never rejects.
setTimeout(() => void seatRetryWatch.sweep(), 10_000).unref();
// eslint-disable-next-line no-unused-vars
const { stop: stopSeatRetrySweep } = startPoller(() => seatRetryWatch.sweep(), {
  intervalMs: 60_000,
  label: "seat-retry-sweep",
  immediate: false,
  skip: backoffWhileOcQueued("seat-retry-sweep"),
});

// Websearch quota (#211): a shared `EXA_API_KEY` secret becomes OpenCode's `exa` integration key (lifts the keyless per-IP
// cap), checked once after boot and on every secrets change. No such secret: OpenCode is never called.
// eslint-disable-next-line no-unused-vars
const stopExaKeySync = wireExaKeySync({
  sync: createExaKeySync({
    loadSecrets: loadSecretsStrict,
    readKey: oc.readProviderApiKey,
    setKey: oc.setProviderApiKey,
    removeAuth: oc.removeProviderAuth,
  }),
  subscribe: (fn) => bus.subscribe(fn),
});

// (the request store is opened further down: the notice is built at the first event)
let providerNoticeBuilt = null;
const providerNotice = (payload) => {
  providerNoticeBuilt ??= createProviderNotice({ handle: requestsEngine.store.trackerHandle(), send: (a) => push.fireNotify({ ...a, source: "provider" }) });
  return providerNoticeBuilt(payload);
};

// Provider health (W4/W5/W8, BET-1536): the TWO health registers — account
// (providerID → out-of-credit/unauthorized) and endpoint (endpointKey →
// unproven/degraded/dead/not-found/forbidden/rate-limit deadline) — in the ONE
// durable store (endpoint-health.json, patchStore RMW). The engine consumes
// S2's provider attempts ONLY (fed by the attempts recorder's post-persist
// hook right below — no SSE-pump coupling, no per-session attribution cache);
// recovered by evidence only — never by a clock. providerHealth.mjs remains
// as the provider-keyed compatibility facade over this engine.
const providerHealth = createProviderHealth({
  // BET-1270 6d: a provider that needs the user must SURFACE: the ONE transition event goes to the notification router through `providerNotice`
  // (which states push, and how often). The words are the Accounts row's (accountsCopy), so the two surfaces cannot disagree.
  publish: (evt) => {
    if (evt?.kind === "provider-health.needs-attention") {
      void providerNotice(evt.payload).catch((e) => console.warn("[push] provider notice failed:", e?.message ?? e));
      return;
    }
    bus.publish(evt);
  },
  providerIDForAdapter,
  // The meter recheck in the W8 manual reset (supported providers only —
  // custom providers have no meter to read).
  adapterForProvider: adapterForProviderID,
  recheckAtLimit: (adapterId) => recheckAdapterAtLimit(adapterId),
  // W8's bounded real probe: ONE cheap pinned call (short instruction,
  // bounded output, ~10s poll bound), marked `probe: true` so the attempt
  // lands as probe evidence — never production evidence (no budget row, no
  // operation statistics, no class-watcher row).
  probeRun: async ({ providerID, modelID, kind }) => {
    const res = await oc.runSynchronousSession({
      directory: "~",
      instruction: "Reply with exactly: OK",
      model: { providerID, modelID },
      title: "manta-health-probe",
      operation: `health-probe:${kind}`,
      probe: true,
      maxAttempts: 10,
      pollIntervalMs: 1000,
    });
    const text = String(res?.text ?? "").trim().toUpperCase();
    return {
      outcome: text === "OK" ? "success" : "failure",
      code: text === "OK" ? null : "probe-unexpected-output",
    };
  },
  // §4.5a: the timestamp of the last SUCCESSFUL credential recovery (epoch
  // SECONDS) — resets the 401 arming counter when a recovery lands between
  // two 401s. Live ESM binding, so the getter reads the current value.
  lastRecoverySuccessAt: () => oc._lastRecoverySuccessAt,
});

// W4 (BET-1536): feed the health registers from the attempts pipeline's
// post-persist hook — ONE hook, ONE wiring point. The engine's read-models
// fold every production attempt (authoritative slots + counters) and every
// probe attempt (probe evidence) exactly once, AFTER the evidence is durable.
// Guarded inside the recorder: a health failure never breaks recording.
setOnProviderAttempt((attempt) => providerHealth.engine.recordAttempt(attempt));

// Recovery path #3 (issue §Three ways the flag clears): a supported provider's
// reader reporting funds on a normal poll clears its evidence-only
// out-of-credit flag. Reuses the EXISTING usage poller's `usage.updated`
// snapshots — no second poller — exactly as resumeEngine.deliverSnapshots does.
// eslint-disable-next-line no-unused-vars
const stopProviderHealthFunds = bus.subscribe((evt) => {
  if (evt?.kind === "usage.updated" && Array.isArray(evt.payload?.snapshots)) {
    providerHealth.deliverSnapshots(evt.payload.snapshots);
  }
});
// Prime on startup with whatever the poller already has cached (same rationale
// as resumeEngine's warmup; a provider marked exhausted stays excluded).
providerHealth.deliverSnapshots(listSnapshots());

// BET-1535 (W0): the background model runner's default model resolver consumes the SAME live
// routing readers the composition root wires into delegate's startJob and rpc's
// routing:choose — one buildRoutingServices assembly, one set of readers. Without
// this registration it would build its services with health/quota/telemetry all
// null (the path that picked a dead endpoint 363 times).
setDefaultResolveReaders({
  providerHealthState: (providerID) => providerHealth.state(providerID),
  endpointHealthSnapshot: () => providerHealth.engine.endpointSnapshot(),
  endpointHealth: providerHealth.engine,
  hiddenWorkInputs: () => providerOrder.inputs(),
  snapshots: listSnapshots,
  endpointSummary: routingEndpointSummary,
  pacing: optimizerPacing,
});

// The models something new may run on (modelChoice.mjs): what the `model_list` tool reads.
const modelChoice = createModelChoice({
  providerOrder: () => providerOrder.ids(),
  listModels: (overrides) => oc.listModels(overrides, { strict: true }),
  configGet: () => local.configGet(),
  listSnapshots,
  providerHealthState: (providerID) => providerHealth.state(providerID),
  endpointHealthSnapshot: () => providerHealth.engine.endpointSnapshot(),
  // list prices, not opencode's live cost, which is $0 on a subscription
  priceReader: async () => {
    const config = await readOpencodeConfig().catch((e) => {
      console.warn("[model-choice] opencode config unreadable, prices come from the catalogue:", e?.message ?? e);
      return null;
    });
    const catalog = readJsonSync(PRICES_PATH, null);
    return (m) => resolveListPrice({ providerID: m.providerID, modelID: m.id, config, catalog });
  },
});
// Whether a saved model can still be used (modelGone.mjs): every launch of one asks before anything is created.
const modelGone = createModelGone({
  listModels: (overrides) => oc.listModels(overrides, { strict: true }),
  configGet: () => local.configGet(),
  listSnapshots,
  providerHealthState: (providerID) => providerHealth.state(providerID),
  settlesInMs: () => oc.modelListSettlesInMs(),
});
// Everything saved before a launch had to name a model gets one (namedModelsMigration.mjs). The engines it reads and
// writes are built further down, so they are read at call time.
const namedModels = createNamedModelsMigration({
  whenListSettled: () => oc.whenModelListSettled(),
  settlesInMs: () => oc.modelListSettlesInMs(),
  listModels: () => oc.listModels({}, { strict: true }),
  configGet: () => local.configGet(),
  userProviderIds: () => oc.getUserSetUpProviderIds(),
  ensureDefault: () => defaultModelKeeper.ensure(),
  storedRouting: () => readJsonSync(statePath("config.json"), {}).modelRouting,
  configUpdate: async (patch) => syncState.applyConfig(await local.configUpdate(patch)),
  agents: {
    unnamed: () => agentsEngine.agentModels(),
    modelOf: (key) => agentsEngine.modelOfAgentKey(key),
    set: (slug, model) => agentsEngine.setAgentModel(slug, model),
  },
  routines: { facts: () => routinesEngine.modelFacts(), setModel: (id, model) => routinesEngine.fillModel(id, model) },
  jobs: { list: () => delegateEngine.loadRecordsStrict(), setModels: (models) => setQueuedModels(models) },
  sessionModels: (ids) => knowledgeRunDbTask("sessionsById", { ids, withModel: true }, { timeoutMs: 5_000 }),
  chats: {
    list: async () => (await tmux.listProjects()).flatMap((p) => (p.windows ?? []).map((w) => w.opencodeSessionId).filter(Boolean)),
    saved: async () => (await getModelPrefs()).sessions,
    lastReply: (sid) => oc.lastUsedModelStrict(sid),
    seed: async (input) => {
      await seedModelPrefs(input, { publish: (evt) => bus.publish(evt) });
      contextModels.invalidatePrefs();
    },
  },
  marker: {
    load: () => readJsonSync(statePath("named-models.json"), {}),
    save: (mark) => writeJsonAtomic(statePath("named-models.json"), JSON.stringify(mark)),
  },
});

// BET-1252: the box's model catalogue (provider-agnostic, for routing
// identity/quality). Starts the page poller (immediate first tick, inFlight
// guard, timer.unref()) and exposes its controller as the routing catalogue
// index the production callers (delegate startJob + rpc routing:choose) build
// their RoutingServices from. Degrades to an empty catalogue until the first
// successful fetch — routing treats that as "models unidentifiable" and falls
// back to the incumbent, never an error.
const routingCatalogIndex = startRoutingModelCatalog({});

// Capability-job sweeper: same shape as startSchedulePoller — fails out stale
// `running` jobs (30 min) and expired `queued` jobs (24h), then prunes terminal
// jobs past retention/cap. Notifies the originating session on every
// transition, so the user sees a fresh turn when a job times out. See
// src/server/capabilities.mjs + docs/mantaui-plugins.md §Layer 1.
// Capability-job completion → opencode session notification. Wired via
// src/server/capNotifier.mjs (see that file for why the field translation
// lives in one place). Shared by the sweeper and the /api/cap/:id/done REST
// handler below — one definition, two callers. The notifier routes through
// the shared prompt-delivery engine so a completion notice defers while busy.
const capNotify = (args) => notifyCapSession(args, { deliver: promptDelivery.deliver });
// eslint-disable-next-line no-unused-vars
const { stop: stopCapSweeper } = startCapSweeper({
  publish: (evt) => bus.publish(evt),
  notifySession: capNotify,
});

// Inbound webhook engine: external actors POST to the public /hook/<token>
// route (below) to wake a chat session with an event — the push counterpart to
// the schedule poller. The engine owns the per-token rate limiter and delegates
// busy-tracking + the defer-until-idle queue to the shared prompt-delivery
// engine. See src/server/webhooks.mjs + docs.
// The rules engine (BET-798) is built after the delegate engine it dispatches
// through (created further down); the webhook-engine closure references it by
// the `let` binding, so it is always the live single instance at delivery time.
let forgeRulesEngine = null;

const webhookEngine = createWebhookEngine({
  sendPrompt: (args) => handoffEngine.admitPrompt(args),
  delivery: promptDelivery,
  publish: (evt) => bus.publish(evt),
  // Forge hooks route to the forge ingest path instead of waking a session.
  // Ingest verifies + dedupes + filters (all in webhooks.mjs), RECORDS every
  // verified delivery to the box-side event log, then — when the rules engine
  // is live — dispatches through it (the pay-off: an event can start an agent
  // in its own worktree). With the global toggle off nothing routes (no forge
  // hooks exist anyway — registration is gated; this check is
  // belt-and-suspenders).
  forgeIngest: async (args) => {
    const cfg = await local.configGet();
    if (cfg?.forgeRulesEnabled !== true) return null;
    const rec = await forgeIngest(args);
    if (forgeRulesEngine) await forgeRulesEngine.handleEvent(args);
    return rec;
  },
});

// ---------------------------------------------------------------------------
// Background work budget (src/server/backgroundBudget.mjs, spec docs/superpowers/specs/2026-11-17-background-work-budget.md):
// ONE budget for shared knowledge — a share of the plan's quota windows on a subscription, a
// dollar cap per day on a pay-per-token key. Created ONCE here, BEFORE the knowledge engine that is handed it (a const referenced
// earlier is a TDZ crash on boot, and tests never load this file). Its dependencies are all defined above this point.
// ---------------------------------------------------------------------------
const backgroundPrices = createKnowledgeListPrices({
  listProviders: oc.getProviders,
  readConfig: readOpencodeConfig,
  loadCatalog: () => readJsonSync(PRICES_PATH, null),
});
const backgroundBudgetLog = createLivenessLog({
  path: statePath("background-budget.jsonl"),
  markerPath: statePath("background-budget.deployed"),
  retentionMs: BACKGROUND_BUDGET_RETENTION_DAYS * 24 * 60 * 60_000,
});
const backgroundBudget = createBackgroundBudget({
  store: createBackgroundBudgetStore(),
  log: { append: (row) => backgroundBudgetLog.appendSegment(row) },
  configGet: () => local.configGet(),
  listSnapshots,
  providerTokenTotals,
  getPrices: backgroundPrices.get,
  bandOf: createKnowledgeBandOf(describeModel),
  adapterForProviderID,
  resolveDefaultModel: async () => {
    const dm = (await local.configGet())?.defaultModel;
    return dm?.providerID && dm?.modelID ? { providerID: dm.providerID, modelID: dm.modelID } : null;
  },
  desktopState: () => push.desktopState(push.getDesktopPresence(), Date.now()),
  lastUserPromptAt: () => lastUserPromptAt,
  pacingWindows: () => optimizerPacing.pressureWindows(),
  listConnectedProviders: async () => {
    const { connected } = await oc.getProviders();
    return Array.isArray(connected) ? connected : [];
  },
});

// Background-job engine (BET-378): durable jobs that run as a V2 child session
// in their own worktree + chat-mode window and
// report ONE result back to the parent session (a V2 synthetic). See src/server/delegate.mjs. Completion is detected from the
// child's raw execution outcome (delegateEngine.observeRaw in the opencode pump
// below) and re-checked from opencode's own state on every sweep; the sweeper
// fails out stale running jobs (30 min) and prunes terminal retention; the 10s
// activity poller refreshes the `activity` summary for running jobs.
// Agents Phase 5A: an Architect job reached a final state (finished, failed, stopped) — its held proposals are released.
// Assigned once the agents engine exists (it is built much further down); until then a no-op.
let architectJobEndedSink = null;
let agentLearningSink = null; // set once the agents engine exists (Architect v2 §5.1)
let trackerJobEndedSink = null; // set once the work-item tracker exists: a task its dispatcher started has ended
let runItemSink = null; // set once the work-item tracker exists: binds every run of a project to its item (src/server/work/runItem.mjs)
let recoverySink = null; // set once the request store exists: the recovery ledger (src/server/work/recovery), which only records failures
let refusalsSink = null; // and what each account organisation has refused, or passed (work/recovery/refusals.mjs)
let questionContext = null; // set once the request store exists (work modes W5b, work/contextKeys.mjs): the raise and settle sites of the questions' context text
const earlyContext = []; // what happened before that (a job that ended, a question stored during start-up): kept in order and applied the moment it exists
const withQuestionContext = (fn) => { if (questionContext) fn(questionContext); else earlyContext.push(fn); };
let decisionWatch = null; // set once the work store exists (work modes S3, work/pingReads.mjs): told when what waits for the person may have moved
let pullArtifactsSink = null; // set once the artifact record exists (work modes W6): a task that ended may have left a PR to record
let architectJobPausedSink = null;
// Agents Phase 3 (src/server/autonomy.mjs): the user's CURRENT autonomy policy, read strictly from `~/.manta/config.json`
// (throws when the file can't be read or parsed, so the caller refuses instead of guessing). Shared by the delegate
// engine (a specialist's task: start / continue / resume) and the agents engine (lead brief, handoff, dispatch).
const autonomyPolicy = async () => effectivePolicy(await local.readAgentAutonomyStrict());
// Agents Phase 3c (src/server/projectActions.mjs): the project's own "Actions in this project" commands for a specialist's
// task. The knowledge engine is built much further down, so every part of it is read at call time (a call before it exists
// answers "no knowledge", never throws).
const projectActions = createProjectActions({
  ...knowledgeSeam(() => knowledgeEngine),
  gitMainWorktree: async (dir) => {
    try {
      return parseMainWorktree((await gitRun(["-C", dir, "worktree", "list", "--porcelain"]))?.stdout);
    } catch {
      return null;
    }
  },
});
const { promise: handedActionsLater, resolve: handedActionsBuilt } = Promise.withResolvers(); // built further down, after this engine
const { promise: repeatGateLater, resolve: repeatGateBuilt } = Promise.withResolvers(); // built further down too
// The ask record, once built (further down): the engines built before it reach it through this.
let asksRef = null;
const linkAsk = (input) => asksRef?.link(input);
const quietAsksLogged = new Map();
const trialAskProjects = async () => (await local.configGet())?.asks?.trialProjects ?? [];
/** The open asks a handoff carries over: those of the chat's project (Manta's own chat: of every trial project), for a chat Manta leads. */
async function asksForHandoff(sessionID) {
  const trial = await trialAskProjects();
  if (!trial.length || !asksRef) return [];
  const chat = await createSessionFacts({ classifySession: (sid) => agentsEngine.classifySession(sid), projectScope: (sid) => agentsEngine.projectScope(sid) })(sessionID);
  if (!chat.led) return [];
  const lines = await Promise.all((chat.own ? trial : [chat.project]).map((p) => asksRef.openLines(p, 30)));
  return lines.flat().slice(0, 30);
}
/** Asks spec §2.3: only a log line, nothing is woken. A scheduled task of the conversation the ask was opened in counts as a timer. */
async function lookForQuietAsks() {
  const trial = await trialAskProjects();
  if (!trial.length) return;
  const store = createAskStore({ handle: requestsEngine.store.trackerHandle() });
  await logIdleAsks({
    openAsks: () => trial.flatMap((p) => store.openAsks(p, 100)),
    linksOf: (id) => store.linksOfAsk(id),
    loadRecords: () => delegateEngine.loadRecordsStrict(),
    card: (id) => taskQuestions.get(id),
    hasTimer: async (a) => {
      const sessions = new Set([a.home_session, handoffEngine.resolveAdmissionTarget(a.home_session).target]);
      return (await loadScheduleJobs()).some((j) => sessions.has(j.sessionID));
    },
    logged: quietAsksLogged,
  });
}

// (the routines engine is built further down, so it is read at call time)
const routineRemote = createRoutineRemote((runId) => routinesEngine.mayLeave(runId));
const delegateEngine = createDelegateEngine({
  get remote() {
    return routineRemote(workers.remote());
  },
  get local() {
    return workers.local();
  },
  // a task cut off because opencode stopped is resumed once by the box itself (delegate.settleCutRound)
  autoResume: async (job, { cut, sent }) => {
    // (a refusal: the round's result is delivered as for any other, and the failure's own question stands)
    if (!(await mayStartRecovery(job.id, "resume"))) throw Object.assign(new Error("the failure is already being handled"), { rpcStatus: 409 });
    return (await handedActionsLater).resumeAfterRestart(job.id, cut, sent);
  },
  // nothing that may have gone out is repeated (work/recovery)
  mayRepeat: async (a) => (await repeatGateLater).mayRepeat(a),
  sentBy: async (jobId, how) => (await repeatGateLater).sentBy(jobId, how),
  requestDelivery: requestDeliveryBridge,
  autonomyPolicy,
  projectActions,
  // (`secretAccess` is built further down: called at a launch, never at construction)
  projectSecretFiles: (task) => secretAccess.taskFiles(task),
  // which ask each run belongs to (src/server/asks, built further down), and the trial's quiet-ask log
  linkAsk: (input) => asksRef?.link(input),
  sweepAsks: async () => { if (asksRef) await lookForQuietAsks(); },
  // a task started, paused, resumed or stopped is also a hint for the Fleet page (the client debounces its refetch)
  publish: (evt) => {
    bus.publish(evt);
    if (evt?.kind === "delegate.updated") {
      bus.publish({ kind: "agentFleet", payload: {} });
      // a task started or ended in a chat a routine run wrote into: that run's "what happened next" line is read again
      if (typeof evt.payload?.id === "string") routinesEngine.onJobEvent(evt.payload.id).catch((e) => console.warn("[routines] a task event failed:", e?.message ?? e));
    }
  },
  // an ask's working conversation has no window: where no workspace holds its folder, its launches use the main conversation's
  mainSessionOf: (sid) => sideChatsRef?.mainOf(sid),
  // a routine run whose project chat has no window, in a folder no workspace holds: the chat is opened again (read at call time)
  openSessionChat: (input) => agentsEngine.openSessionChat(input),
  // a routine run's task posts only its findings card (or nothing); the run's line learns whether the card arrived
  routineResult: (job) => routinesEngine.routineResult(job),
  routineResumes: (job) => routinesEngine.routineResumes(job),
  afterRoutineCard: (job, state) => routinesEngine.afterRoutineCard(job, state),
  listProjects: () => tmux.listProjects(),
  newWindow: (input) => tmux.newWindow(input),
  killWindow: (input) => tmux.killWindow(input),
  onJobEnded: async (job) => {
    return architectJobEndedSink ? await architectJobEndedSink(job) : undefined;
  },
  // a PAUSED Architect round stops its trial runs like an ended one (they would otherwise run on, unwatched, up to 15 minutes)
  onJobPaused: async (job) => {
    if (architectJobPausedSink) await architectJobPausedSink(job);
  },
  // Agent screens §5.4: the one hook every Manta-owned task that ended (finished, failed, stopped) goes through, after its proposals
  // were released — it settles a refresh routine's run, and tells the Fleet page something changed.
  // every run of a project has an item (spec 2026-12-18-work-modes-backend §1.3): bound when its record is made, settled when it ends and by the 60 s sweep
  bindRun: (job, ctx) => runItemSink?.bindRun(job, ctx),
  seatOf: (sessionId) => seatAssigner.sessionAssignment(sessionId)?.assignment?.seatId ?? null,
  workSweep: (records) => runItemSink?.sweep(records),
  dropRun: (jobId) => {
    runItemSink?.dropRun(jobId);
    void knowledgeEngine.notesTrial.roundDropped(jobId); // never rejects
  },
  // the shared-knowledge test (knowledge/notesTrial.mjs): a piece of work whose item already had a run before the test stays out
  notesTrial: {
    roundStarted: (job) =>
      knowledgeEngine.notesTrial.roundStarted(job, {
        startedBefore: (unit, at) => !!trackerEngine.workSeam.get("SELECT 1 AS x FROM item_run WHERE item_id=? AND created_at<? LIMIT 1", unit, at),
      }),
    roundEnded: (job) => knowledgeEngine.notesTrial.roundEnded(job),
  },
  afterJobEnded: async (job) => {
    await knowledgeEngine.notesTrial.roundEnded(job);
    bus.publish({ kind: "agentFleet", payload: {} });
    try { runItemSink?.runEnded(job); } catch (e) { console.warn("[work] recording the end of a run failed (the sweep settles it):", e?.message ?? e); }
    withQuestionContext((c) => c.raiseReview(job)); // a task that ended on a decision for the user: its context text is queued (guarded: never throws)
    await routinesEngine.settleFromJob(job);
    // Architect v2 §5.1: a finished agent task is read for the user's corrections 30 minutes from now (never blocks, never throws)
    if (agentLearningSink) await Promise.resolve(agentLearningSink(job)).catch((e) => console.warn("[agent-learning] noting a finished task failed:", e?.message ?? e));
    // a task the tracker's dispatcher started: its end is recorded on the item (and a launch that threw is settled at the next sweep if this fails)
    // every end, not only the tracker's own tasks: the slot it frees is what the tracker's waiting launches are held for
    if (trackerJobEndedSink) await Promise.resolve(trackerJobEndedSink(job)).catch((e) => console.warn("[tracker] recording a finished task failed:", e?.message ?? e));
    // after the tracker, which has by now closed or kept the step the task was for; not awaited, so the result isn't held up
    if (recoverySink) void recoverySink.jobEnded(job).catch((e) => console.warn("[recovery] recording an end failed (the sweep tries again):", e?.message ?? e));
    if (refusalsSink) void refusalsSink.jobEnded(job).catch((e) => console.warn("[refusals] recording an end failed:", e?.message ?? e));
    // a run that left commits while a PR is open for its branch records a link artifact (work modes W6). One forge question, never waited on: the
    // 10-minute catch-up pass finds what this misses.
    if (pullArtifactsSink) void pullArtifactsSink(job).catch((e) => console.warn("[pull-artifacts] couldn't record a PR for a finished task:", e?.message ?? e));
  },
  // BET-1377: stamp the job's window owner as "job" (see tmux.stampOwner).
  stampOwner: (sessionName, windowIndex, owner) =>
    tmux.stampOwner(sessionName, windowIndex, owner),
  getWindowOption: (s, i, name) => tmux.getWindowOption(s, i, name),
  setWindowOption: (s, i, name, value) => tmux.setWindowOption(s, i, name, value),
  rebaseHolder: (s, i, dir) => tmux.rebaseHolder(s, i, dir),
  gitAddWorktree: (input) => local.gitAddWorktree(input),
  // the engine removes only the worktrees of runs that ended: Manta's own lock on a running job's worktree is lifted for it
  gitRemoveWorktree: (input) => local.gitRemoveWorktree(input, { unlockManta: true }),
  gitRun: (args, opts) => gitRun(args, opts),
  // a process still in a task's folder keeps it (the same /proc read the worktree sweep uses)
  heldPaths: scanHeldPaths,
  keptWork: createKeptWork({ git: (args, opts) => gitRun(args, opts) }),
  // a task's own temp folder goes with its worktree
  removeTaskScratch,
  // (`opts.signal`: the delegate engine's read limit aborts the request, so a timed-out transcript read does not keep its socket)
  listMessages: (sid, opts) => oc.listMessages(sid, opts),
  // The plain-language title of a new task, written once when it starts (the same one-shot, on the same writer, as auto-rename): the
  // Summary model, else the asking conversation's own. "" on any failure — the first sentence of the request stays.
  generateTitle: async ({ text, sessionID }) => {
    const writer = await summaryModel.resolveCheapWriter(sessionID);
    if (!writer) return "";
    return oc.generateText({ instruction: buildTitleInstruction(text), model: { providerID: writer.providerID, modelID: writer.modelID } });
  },
  listModels: (overrides) => oc.listModels(overrides),
  // every launch names its model (spec no-auto-model): these answer for one that was saved earlier
  modelUnavailable: (model, surface) => modelGone.unavailable(model, surface),
  pendingModel: (job) => namedModels.forJob(job),
  modelListSettlesInMs: () => oc.modelListSettlesInMs(),
  chatModel: (sid) => chatModelOf(sid),
  agentModelOf: (key) => agentsEngine.modelOfAgentKey(key),
  // an agent's default effort, for a task that names none (the agents engine is built below; only launches call this)
  agentEffort: (key) => agentsEngine.effortOfAgentKey(key),
  // what `pickOtherModel` reads to say whether the default model can run now
  configGet: () => local.configGet(),
  listSnapshots,
  providerHealthState: (providerID) => providerHealth.state(providerID),
  endpointHealthSnapshot: () => providerHealth.engine.endpointSnapshot(),
  abortSession: (sid) => oc.abortSession(sid),
  // V2 jobs (Stage B): authoritative reads for completion / reconcile, the
  // wrapped command run's launch, and the one result posted to the parent (N7).
  // The readers the settle path uses take `{signal}`: the delegate engine gives each a 15 s limit (delegate.limitReads) and aborts the request.
  readSession: (sid, opts) => oc.readSession(sid, opts),
  listActiveIds: () => oc.listActiveSessionIds(),
  // A run waiting on a person is never judged cut off (delegate.judgeLostRun).
  listPermissions: (sid, opts) => oc.listPermissions(sid, opts),
  listQuestions: (sid, opts) => oc.listQuestions(sid, opts),
  // the raw forms, for a question found pending after a restart (capturing it needs its fields)
  listQuestionForms: (sid) => oc.listQuestionForms(sid, { strict: true }),
  listChildSessions: (sid, opts) => oc.listChildSessions(sid, opts),
  // the commands a session started that are still running when its job ends (a fact on the job, never a reason to hold it)
  listRunningShells: (directory) => oc.listRunningShells({ directory }),
  // what an ended task left running is stopped (delegate.finishOwedStop)
  removeShell: (shell) => oc.removeShell(shell),
  // the same secret scanner the trials use: a still-running command is redacted before it is stored or shown
  redactText: redactCommandText,
  listRawTimeline: (sid, opts) => oc.listRawTimeline(sid, opts),
  listInbox: (sid, opts) => oc.listInbox(sid, opts),
  createChildSession: (input) => oc.createSession(input),
  // a chat whose folder was deleted is moved before a child is created under it (parentFolder.mjs): the project it started in and its main folders
  parentFolders: { chatProjectOf: async (sid, dir) => { const at = await knowledgeEngine.chatOrigin(sid, dir); return at?.slug && at.canonicalId !== "box" ? at.slug : null; }, projectOf: async (dir) => (await knowledgeEngine.registry?.lookup?.(dir))?.slug ?? null, projectFolders: (slug) => agentsEngine.registeredFoldersOf(slug) },
  // C1: a delegate job's child is moved into its worktree, then gets its opening
  // prompt DIRECTLY (not through promptDelivery, which swallows the failure the
  // launch has to classify as refused-vs-unknown).
  moveSession: (sid, directory) => oc.moveSession(sid, directory),
  sendChildPrompt: (input) => oc.sendPrompt(input),
  // Shared knowledge: a job's project is its worktree's, known only once it has been moved there.
  // A task that must be pinned to its project (an agent's conversation task) gets the boundary closed: `{disabled:true}` only when the layer is
  // explicitly off; "couldn't check" throws (the launch is refused, nothing is sent) — see knowledge `pinForTask`.
  pinKnowledgeSession: (args) => knowledgeEngine.pinForTask(args),
  checkKnowledgeNotes: (args) => knowledgeEngine.checkForTask(args), // the same lookup, for a task that may still wait
  runCommandOnChild: (input) => oc.runCommand(input),
  deleteSession: (sid) => oc.deleteSessionRaw(sid),
  // N7 result to the parent: an admission like any other (§6.1) — a replaced
  // parent's result lands in its successor, one mid-switch refuses it (the job stays pending and is retried).
  postSynthetic: async (sid, body) => {
    const posted = await handoffEngine.admitSynthetic(sid, body);
    void chatSupervisor?.noteArrival(posted?.deliveredTo ?? sid, "result"); // a result reached the chat: if its last turn ended badly it is woken
    return posted;
  },
  // §6.3: a job whose own session has a pending `send` handoff does not settle
  // yet; a parent's job list spans its whole replacement chain.
  deferSettlement: (sid) => handoffEngine.hasPendingSend(sid),
  // A stopped / paused job is never moved onto a handoff successor.
  cancelPendingHandoff: (sid) => handoffEngine.cancelPendingSends(sid),
  isHandoffSuccessor: (sid) => handoffEngine.isSuccessor(sid),
  // who may stop / steer / extend / list a job: the chat that started it, every part of its handoff chain and its project chat's lineage (a cleared lead chat)
  replacementChain: (sid) => chatChainOf(sid, { handoff: handoffEngine, topics: topicsEngineRef.current }),
  // A background result opencode posted to a RETIRED session is re-admitted at the live end (handoff engine).
  successorOf: (sid) => handoffEngine.successorOf(sid),
  relayBackgroundResult: (a) => handoffEngine.relayBackgroundResult(a),
  // Manta's ephemeral inference sessions (provenance tombstones): never adopted as observed jobs.
  isInternalSession: (sid) => isInternalSession(sid),
  openCommandWindows: (sid) => commandCorrelator.openWindows(sid),
  // BET-418 §B: detect a running job whose parent opencode session is gone so
  // the sweeper can stop + clean it up (nobody left to report to).
  // Direct lookup, NOT a listSessions scan: `GET /session` is capped at 100
  // and the unscoped form is box-wide, so a healthy parent that simply isn't
  // among the 100 most recent sessions read as "gone" and the sweeper stopped
  // the job. See opencode.mjs:sessionExists.
  sessionExists: (sid, opts) => oc.sessionExists(sid, opts),
  oc,
  // BET-790: the job card shows the child's live progress record and clears it
  // when the job ends. Reads the same progress.json store delegate reads —
  // no second store/event.
  readProgress: (sid) => readProgressRecord(sid),
  clearProgress: (sid) => clearProgress(sid),
  // Liveness (spec 2026-11-14): the tail of a session's transcript (what is running NOW) for the sweep's reconstruction,
  // the pump backstop's rejections, and the evidence log the follow-up routine reads.
  listTailMessages: (sid, opts) => oc.listMessages(sid, { limit: 3, ...opts }),
  rejectPermission: (a) => oc.replyPermission({ ...a, reply: "reject" }),
  rejectQuestion: (a) => oc.rejectQuestion(a),
  livenessLog: createLivenessLog(),
});
// The interpreter's activity tap feeds the engine's per-job liveness (the stall rule, the progress view).
streamInterp.onActivity(delegateEngine.observeActivity);
// Agent screens §4 (src/server/taskQuestions.mjs): a specialist task's question that does not block the task. Handed to the delegate
// engine BEFORE the first reconcile (the boot reconcile and the 60 s sweep settle what a restart left in flight).
const { promise: knowledgeLayer, resolve: knowledgeLayerBuilt } = Promise.withResolvers(); // the knowledge layer is built later, after a few awaits
const questionProjectOf = createQuestionProjectOf(() => knowledgeLayer);
const taskQuestions = createTaskQuestions({
  linkAsk,
  // side chats are built further down
  askQuestions: { shownIn: async (sid) => sideChatsRef?.questions.shownIn(sid), shownBy: async (id) => sideChatsRef?.questions.shownBy(id) },
  delegate: delegateEngine,
  oc,
  publish: (payload) => {
    bus.publish({ kind: "taskQuestion", payload });
    bus.publish({ kind: "agentFleet", payload: {} });
  },
  // the registry project owning the task's folder, for Needs you and the Fleet grid
  projectOf: (job) => questionProjectOf(job.parentDirectory),
  policy: autonomyPolicy, // `act` on each question, and the spoken-answer gate
  // A chat's (or a subagent's) answer is a message into a session, through the same admission as every other message into a chat: a chat a handoff
  // replaced is followed to its live end. Steered into a running turn, else sent as an ordinary message that starts one.
  sessions: {
    isBusy: async (sid) => (await oc.listActiveSessionIds()).includes(handoffEngine.resolveAdmissionTarget(sid).target),
    isSwitching: (sid) => handoffEngine.isSwitching(sid),
    send: async (args) => {
      // The user has been told the answer or dismissal was taken: a handoff's switch keeps it in its journal.
      const sent = await handoffEngine.admitOwnedPrompt(args);
      void chatSupervisor?.noteArrival(sent?.deliveredTo ?? args.sessionId, "answer"); // the user's answer reached the chat
      return sent;
    },
    exists: (sid) => oc.sessionExists(handoffEngine.resolveAdmissionTarget(sid).target),
    liveEnd: async (sid) => handoffEngine.resolveAdmissionTarget(sid).target,
    // the tracker's hidden conversation is not a chat: the project's most recent led chat takes its place (both are built further down)
    standIn: async (sid) => {
      const project = trackerEngine.projectOfTrackerSession(sid);
      if (!project) return undefined;
      return (await agentsEngine.ledChatsByProject([project]))[project] ?? null;
    },
  },
  // a card whose item closed is cleared, or its chat asked about it (the tracker is built further down; a pass before that is retried)
  itemFacts: (ref) => trackerEngine.itemFacts(ref),
  post: async (sid, text, id) => {
    const posted = await handoffEngine.admitSynthetic(sid, { id, text, description: "Questions", metadata: { source: "questions" }, delivery: "queue", resume: true });
    void chatSupervisor?.noteArrival(posted?.deliveredTo ?? sid, "result");
  },
  // the settle check (spec 2026-12-15 §5.4): wired once the settler exists (a question stored later than that is checked at once)
  afterCapture: (question, form) => settleCapturedRef.current?.(question, form),
  // the context text of a question (work modes W5b): queued when one is stored open, settled when it leaves the user's list
  context: { raiseQuestion: (q) => withQuestionContext((c) => c.raiseQuestion(q)), settleQuestion: (q) => withQuestionContext((c) => c.settleQuestion(q)) },
});
const settleCapturedRef = { current: null };
// Released apps only know OpenCode's own question calls: they get the stored cards through those (legacyQuestions.mjs)
const legacyQuestions = createLegacyQuestions({ questions: taskQuestions, bus });
delegateEngine.setTaskQuestions(taskQuestions);
// WS02 (SF-4): the box's reading of background-job records for the chat screen.
const delegateView = createDelegateView({
  // The RAW record list: assertWritable runs on every guarded request, so it must not
  // pay the per-job progress reads that listJobs does.
  loadJobs: () => delegateEngine.loadRecords(),
  recovery: () => recoveryView,
  listProjects: () => tmux.listProjects(),
  listModels: () => oc.listModels(),
});
// WS11 D7 (S13, S14): per-window status (running / busy beneath / subagents / attention / stopped) and job nesting,
// aggregated from authoritative sources only (the interpreter's own-session frames, parent edges, delegate records) and
// published as one `windowStatus` frame per session whose payload changed.
const sessionLinks = createSessionLinks({ changed: () => sessionStatusRef.current?.linksChanged() });
// Viewer windows (`@manta-owner=view`, opened by sessions:materialize) are armed once their session is seen working and
// close once it has been finished a while. Both take materialize's ordering: chain exclusion, then the session lock.
const viewWindowOrdering = {
  listProjects: () => tmux.listProjects(),
  refresh: () => syncState.refreshNow(),
  chainOf: (sid) => handoffEngine.chainOf(sid),
  canonicalSessionOf: (sid) => sessionStatusRef.current?.canonicalSessionOf(sid) ?? sid,
  withChainExclusive: (sid, fn) => handoffEngine.withChainExclusive(sid, fn),
};
const closeViewWindow = createViewWindowCloser({
  ...viewWindowOrdering,
  listActiveSessionIds: () => oc.listActiveSessionIds(),
  killWindow: (a) => tmux.killWindow(a),
});
const armViewWindow = createViewWindowArmer({
  ...viewWindowOrdering,
  stampViewArmed: (project, windowIndex) => tmux.stampViewArmed(project, windowIndex),
});
const sessionStatus = createSessionStatus({
  closeViewWindow,
  armViewWindow,
  linkOf: (sid) => sessionLinks.linkOf(sid),
  linkEndpoints: () => sessionLinks.endpoints(),
  // Unknown reads retain an edge; only confirmed deletion prunes it. Hydration already reads these candidates.
  pruneLinks: () => sessionLinks.prune(async (sid) => (await oc.readSession(sid))?.state !== "missing"),
  publish: (evt) => bus.publish(evt),
  windowedSessionIds: () => {
    const ids = [];
    for (const p of syncState.snapshot().projects ?? []) for (const w of p.windows ?? []) if (w.opencodeSessionId) ids.push(w.opencodeSessionId);
    return ids;
  },
  loadJobs: () => delegateEngine.loadRecords(),
  loadStopped: async () => new Set(((await listStopped()).records ?? []).map((r) => r.conversation)),
  listActiveSessionIds: () => oc.listActiveSessionIds(),
  getSessionParent: (id) => oc.getSessionParent(id),
  readSession: (sid) => oc.readSession(sid),
  listRawTimeline: (sid, opts) => oc.listRawTimeline(sid, opts),
  handoffSuccessors: () => handoffEngine.successorsStarting(),
  pendingAskSessionIds: () => streamInterp.knownSessionIds().filter((sid) => {
    const state = streamInterp.getState(sid);
    return !handoffEngine.successorOf(sid) && (state?.questions?.length > 0 || state?.permissions?.length > 0);
  }),
  runningSince: (id) => streamInterp.getState(id)?.runningSince ?? null,
  // A job's window appears/disappears on the box: the session list (and its `job` fields) is re-read at once.
  onJobsChanged: () => syncState.refreshNow(),
  // The session graph's conversation nodes (a handoff chain is one node).
  chainOf: (sid) => handoffEngine.chainOf(sid),
  successorOf: (sid) => handoffEngine.successorOf(sid),
  threadResolver: () => handoffEngine.threadResolver(), // `threadId` on every window
  // Manta's own sessions are never rows (same predicate the delegate engine uses).
  isInternalSession: (sid) => isInternalSession(sid),
  // A row's role (consolidated work, phase 1): routine runs, agent homes and empty conversations are read in the background.
  loadRoutineRunSessions: () => routinesEngine.runSessionIds(),
  loadAgentHomes: async () => (agentsEngineRef.current ? agentsEngineRef.current.agentHomeRoots() : null), // null = not built yet: asked again on the next pass
  loadLedChats: async (slugs) => (agentsEngineRef.current ? agentsEngineRef.current.ledChatsByProject(slugs) : null),
  loadTopicRoles: async () => (topicsEngineRef.current ? topicsEngineRef.current.live.roleFactsNow() : null), // phase 3a; null = not built yet
  isSideChat: (sid) => {
    try {
      return !!sideChatsRef?.work.sideChatOf(sid);
    } catch (e) {
      console.warn("[asks] couldn't tell whether this is a side chat, so it isn't shown as a workspace's conversation:", e?.message ?? e);
      return true;
    }
  },
  // The workspace's one conversation (live feedback, phase 3; contract C1): Manta's, and the registry project of a workspace's folder (read-only lookup).
  loadMantaConversation: async () => (agentsEngineRef.current ? agentsEngineRef.current.leadConversation() : null), // null = not built yet
  projectOfFolder: async (folder) => {
    // the topics engine is assigned after the knowledge layer and the container check it reads exist: undefined = not up yet
    if (!topicsEngineRef.current || !knowledgeEngine.registry) return undefined;
    return (await projectForFirstSend(await knowledgeEngine.registry.lookup(folder), topicContainers))?.slug ?? null; // a workspace root is no project
  },
  sessionEmptiness: async (ids) => (await knowledgeRunDbTask("sessionEmptiness", { ids }, { timeoutMs: 8_000, lane: "user" })).results,
  // A routine run the person has written in is a regular chat: the engine's own founder test over the run's messages, read in the db worker.
  routineRunPerson: createRoutineRunPersonReader({
    personTest: async () => (topicsEngineRef.current ? topicsEngineRef.current.live.core.personTest() : null), // null = not built yet
    readMessages: (ids) => knowledgeRunDbTask("topicUnitMessages", { sessionIds: ids, maxChars: 600, answerChars: 0, answersFor: 0, budgetMs: 6_000 }, { timeoutMs: 10_000 }),
  }),
});
sessionStatusRef.current = sessionStatus;
const sessionLinkAction = createSessionLinkActions({ store: sessionLinks, readSession: (sid) => oc.readSession(sid), sessionStatus });
push.setSessionProjectsReader(() => syncState.snapshot().projects ?? []);
bus.subscribe((evt) => sessionStatus.observe(evt));
// a session starting or stopping work, or a progress report, changes the Fleet page without any job event: one throttled hint
const fleetHint = createFleetHint({ publish: () => bus.publish({ kind: "agentFleet", payload: {} }), intervalMs: 1000 });
bus.subscribe((evt) => fleetHint.observe(evt));
// Boot reconciliation of pre-C2 records (a job from before every job ran on the V2
// engine): a `running` one is failed "interrupted by upgrade" and reports its one
// result; a `paused` one is upgraded in place so it can still be resumed. A healthy
// box reconciles nothing. (V2 jobs are re-checked from opencode's own state by
// reconcileV2 below.) Best-effort, non-blocking.
// First the jobs store is brought down to what the retention rules keep today (a store written by an older release can be many MB of
// superseded copies; `compactStore` never throws and does nothing to a store that is already small).
delegateEngine
  .compactStore()
  .then(() => delegateEngine.reconcileJobsOnBoot())
  .catch((e) => console.warn("[delegate] boot reconciliation failed:", e?.message ?? e));
onCommandWindowClosed = (w) => delegateEngine.windowClosed(w);
// read once at boot, before the first event; a failure is logged there and tried again with the next request
historyArchive.load().catch(() => {});
ensureHistoryCommand(join(homedir(), ".local", "bin", "manta")).catch((e) => console.warn("[history-archive] couldn't add `manta history` to the manta command:", e?.message ?? e));
startQuietChildren({ loadJobs: loadDelegateJobsShared, quiet: (id) => oc.quietChildSession(id) }); // tasks made before OpenCode 2.6.7 must not report twice
// Boot recovery, in order — each step's failure is logged and the chain goes on:
//   1. auto-handoff (§5.5): finish or roll back every start a restart interrupted, drain
//      anything held, prune dead history/links (fences and held admissions were already in
//      force from the engine's synchronous load);
//   2. V2 jobs: re-check every unfinished one from authoritative reads and retry any result
//      not yet posted to its parent (opencode may not be up yet at boot — the sweeper repeats
//      this every minute and the stream's (re)connect triggers it too);
//   3. the active-session reconciler adopts every busy session nothing tracks (work that
//      started while this server was down), then its poller starts — never before recovery is done.
// Assigned once the chain reaches the last step; the upgrade pause/resume at the bottom reads it.
let stopDelegateReconciler = null;
// The handoff engine's maintenance poller. Part of the upgrade's pause/resume list (below): while the box migrates opencode the
// engine is PAUSED too (it defers every post / cancel / interrupt / link cut) and the poller stops.
let stopHandoffMaintenance = null;
function startHandoffMaintenance() {
  stopHandoffMaintenance?.();
  stopHandoffMaintenance = startPoller(() => handoffEngine.maintain(), { intervalMs: 60_000, label: "handoff", immediate: false }).stop;
}
function pauseHandoffMaintenance() {
  handoffEngine.setPaused(true);
  stopHandoffMaintenance?.();
  stopHandoffMaintenance = null;
}
function resumeHandoffMaintenance() {
  startHandoffMaintenance();
  handoffEngine.setPaused(false); // runs the repair and a maintenance pass for what was deferred
}
(async () => {
  try {
    await handoffEngine.recover();
    await handoffEngine.sweep((sid) => oc.sessionExists(sid));
  } catch (e) {
    console.warn("[handoff] boot recovery failed:", e?.message ?? e);
  }
  // One-time repair (marker in the handoff state): cut handoff links made FROM a `task` subagent. Detached: reads
  // sessions with bounded concurrency and must not delay the recovery steps below.
  handoffEngine.repairTaskChildLinks().catch((e) => console.warn("[handoff] subagent link repair failed:", e?.message ?? e));
  // The engine's periodic maintenance: unresolved relays, watched subagent links, leftover arrivals, expiry. Bounded per pass.
  startHandoffMaintenance();
  try {
    await delegateEngine.reconcileV2();
  } catch (e) {
    console.warn("[delegate] boot V2 reconciliation failed:", e?.message ?? e);
  }
  try {
    await delegateEngine.reconcileActiveSessions();
  } catch (e) {
    console.warn("[delegate] boot active-session reconciliation failed:", e?.message ?? e);
  }
  try {
    stopDelegateReconciler = delegateEngine.startActiveSessionReconciler().stop;
  } catch (e) {
    console.warn("[delegate] starting the active-session reconciler failed:", e?.message ?? e);
  }
})();

// eslint-disable-next-line no-unused-vars
const { stop: stopDelegateSweeper } = delegateEngine.startSweeper();

// Worktree GC (tracker #69, src/server/worktreeGc.mjs): the worktree of a finished background job that is not cleaned up yet is removed (its
// branch never): a clean one 24 hours after the job ended, one with uncommitted changes after 14 days, its work saved on a git reference first. One bounded sweep two minutes after boot
// and then hourly; `git worktree prune` weekly. Never one a running task, a busy session or a live process is in, one that is not a linked
// sibling worktree of its repository, one holding commits no branch or tag does, or one with no job record. One `[worktree-gc]` journal line per
// run; no setting.
// eslint-disable-next-line no-unused-vars
const { stop: stopWorktreeGc } = startWorktreeGc({
  engine: delegateEngine,
  loadJobs: loadDelegateJobsShared,
  activeAreas: createActiveAreas({
    loadJobs: loadDelegateJobsShared,
    listActiveSessionIds: oc.listActiveSessionIds,
    sessionDirectory: oc.cachedSessionDirectory,
  }),
  projectFolders: async () => (await tmux.listProjects()).map((p) => p.defaultCwd),
  git: (args, opts) => gitRun(args, opts),
  // (a folder whose record is gone is only looked for when the records can really be read)
  loadJobsStrict: loadDelegateJobsStrictShared,
});

// Undo-copy GC (brief B1, src/server/snapshotGc.mjs): OpenCode's undo store of a folder that no longer exists is removed once it has been idle for
// 24 h, unless OpenCode has the folder loaded, a task or busy session uses it, or its disk may not be mounted. A few minutes after boot, then
// hourly; one `[snapshot-gc]` journal line per run; no setting.
// eslint-disable-next-line no-unused-vars
const { stop: stopSnapshotGc } = startSnapshotGc({
  git: (args) => gitRun(args),
  loadedDirs: listLoadedLocationDirs,
  activeAreas: createActiveAreas({
    loadJobs: loadDelegateJobsShared,
    listActiveSessionIds: oc.listActiveSessionIds,
    sessionDirectory: oc.cachedSessionDirectory,
  }),
});
// eslint-disable-next-line no-unused-vars
const { stop: stopDelegateActivityPoller } = delegateEngine.startActivityPoller();

// Progress-store sweeper (BET-790): prunes records not updated within 7 days.
// Same startPoller shape as the other pollers (immediate first tick, inFlight
// guard, timer.unref()).
// eslint-disable-next-line no-unused-vars
const { stop: stopProgressSweeper } = startProgressSweeper({ publish: (evt) => bus.publish(evt) });

// ---- rules engine + polling fallback + progress sinks (BET-798) ----------
//
// The rules engine is pure composition: matched rule in, existing engine
// called. Nothing is spun up here that does not already exist:
//   - delegate → the EXISTING delegate engine (delegateEngine.startJob).
//   - notify   → the EXISTING notification router (push.fireNotify).
//   - inbox    → invalidate the inbox cache.
// The engine is OFF by default (forgeRulesEnabled, read live from config).
//
// The box's own forge identity (its gh login) is used to ignore self-caused
// events; resolved lazily once. When it cannot be resolved, self-filtering is
// simply off (the cap + fork guards still hold).
let forgeSelf = null;
local
  .detectForgeCli()
  .then((cli) => {
    if (cli?.login) forgeSelf = cli.login;
  })
  .catch(() => {});
const forgeRefusalLog = new (class {
  // A plain box-side refusal record; never a queue. Appended to the same
  // box-side events log forge ingest already writes.
  append(entry) {
    console.warn(`[forge-rules] refusal: ${entry?.reason ?? ""} (${entry?.repoKey ?? "?"})`);
  }
})();
const forgePollSeen = new Map(); // repoKey -> { issues, checks, reviews } seen-sets (poller de-dup)

forgeRulesEngine = createRulesEngine({
  enabled: async () => (await local.configGet())?.forgeRulesEnabled === true,
  startDelegate: async ({ prompt, repoKey, event, rule }) => {
    // Resolve a parent directory to branch the worktree off: the box's own
    // local checkout of the linked repo (found via the same repo scan the
    // forge probe uses, matched by repoKey). This replaces the BET-798 stopgap
    // that required a hand-made directory at ~/.manta/forge-checkouts/<repo>.
    const cwd = await resolveForgeParentDirectory(repoKey);
    if (!cwd) {
      return {
        ok: false,
        error: "no local checkout of this repo to branch the job worktree off",
      };
    }
    // Session-link primitive (§3.4⑥, BET-844): carry the triggering issue / PR
    // on the job's session record so the forge progress sink comments on the
    // ISSUE, not a job-own-PR guess. checks.failed has no issue/PR number →
    // no link → the sink no-ops (no distinct target), which is correct.
    const link = eventLinkRef(repoKey, event);
    // Resolve the real parent: the tmux project that owns this repo's checkout,
    // so the job's window has a home (the stopgap's synthetic "forge" parent
    // could never resolve an owner, so a forge delegate could not actually
    // launch). Refused when no local project wraps the checkout.
    const owner = resolveForgeOwner(await tmux.listProjects(), cwd);
    if (!owner) {
      return {
        ok: false,
        error: "no local project wraps this repo checkout to host the job window",
      };
    }
    const permission = delegateBuildPermissionRuleset([
      { permission: "bash", pattern: "**" },
      { permission: "write", pattern: "**" },
      { permission: "edit", pattern: "**" },
      { permission: "webfetch", pattern: "**" },
    ]);
    // onBox: a rule's job may be asked for a pull request, and a machine has no forge sign-in
    return delegateEngine.startJob(
      forgeLaunch({ prompt, parentSessionID: owner.parentSessionID, parentDirectory: cwd, permission, link, onBox: true }, await chatModelOf(owner.parentSessionID)),
    );
  },
  // not awaited: a forge gives its webhook 10 s, and a notification said in a voice call can take 30
  notify: async ({ message, event }) => {
    void push
      .fireNotify({ source: "forge", message: message ?? "Forge event", title: event?.type ?? "Forge", urgent: false })
      .catch((e) => console.warn(`[forge-rules] couldn't notify: ${e?.message ?? e}`));
  },
  invalidateInbox: async ({ repoKey }) => {
    // The inbox cache is invalidated on the bus; the engine never logs or
    // wakes a session for an inbox verb.
    bus.publish({ kind: "forge.inbox.invalidated", payload: { repoKey } });
  },
  recordRefusal: (entry) => forgeRefusalLog.append(entry),
  self: () => forgeSelf,
});

// The polling fallback — a required peer for boxes with no public ingress
// (Tailscale-only / macOS) and for forges that kill failing webhooks. Reuses
// startPoller (via createForgePoller) and the forge request layer's ETag/304;
// never polls a repo that has a working webhook.
const { stop: stopForgePoller } = createForgePoller({
  intervalMs: 60_000,
  listRepos: async () => {
    const cfg = await local.configGet();
    if (cfg?.forgeRulesEnabled !== true) return [];
    const rows = await forgeListRules();
    const hostKinds = cfg?.forgeHosts ?? [];
    const out = [];
    for (const row of rows) {
      if (!row.valid) continue; // invalid rules never dispatch (listed in Settings)
      // Provider-aware poll plan (BET-855): a GitLab hook is stored under
      // `provider: "gitlab"`, so webhookRegistered must be resolved with the
      // repo's forge kind or the poller would poll a repo that has a working
      // webhook — violating "never both: a working webhook wins".
      const plan = await repoPollPlan(
        { repoKey: row.repoKey, yaml: row.yaml ?? "", hostKinds, findHook: findForgeHook },
        { parse: parseForgeRules },
      );
      if (!plan) continue;
      out.push(plan);
    }
    return out;
  },
  pollRepo: async (repo) => {
    const tok = await forgeResolveToken(repo.parts.host).catch(() => null);
    if (!tok) return { events: [] };
    // Use the repo's forge kind, not a hardcoded github adapter — a GitLab repo
    // on a box that cannot register webhooks is polled against the GitLab API.
    const adapter = getAdapter(repo.kind ?? "github", tok.token);
    const prRepo = { owner: repo.parts.owner, repo: repo.parts.repo };
    let state = forgePollSeen.get(repo.repoKey);
    if (!state) {
      state = { issues: new Set(), checks: new Set(), reviews: new Set() };
      forgePollSeen.set(repo.repoKey, state);
    }
    const events = [];
    if (repo.label) {
      const { events: ev } = await pollIssueLabels(
        { repo: prRepo, label: repo.label, listIssues: (r, f) => adapter.listIssues(r, f) },
        { seen: state.issues },
      );
      events.push(...ev);
    }
    if (repo.pollChecksFailed) {
      const { events: ev } = await pollChecksFailed(
        { repo: prRepo, listPullRequests: (r, f) => adapter.listPullRequests(r, f), getChecks: (r, sha) => adapter.getChecks(r, sha) },
        { seen: state.checks },
      );
      events.push(...ev);
    }
    if (repo.pollReviewRequested) {
      const { events: ev } = await pollReviewRequested(
        { repo: prRepo, listPullRequests: (r, f) => adapter.listPullRequests(r, f) },
        { seen: state.reviews },
      );
      events.push(...ev);
    }
    return { events: events.map((e) => ({ ...e, repoKey: repo.repoKey })) };
  },
  handleEvent: (ev) => forgeRulesEngine.handleEvent(ev),
});

// The forge hook health check (BET-855) — the production caller for the
// re-enable capability in forge/webhook.mjs. GitLab permanently disables a
// failing webhook with no automatic recovery, so a periodic pass iterates the
// persisted forge-hook store, resolves each GitLab host's token, and re-enables
// (`PUT {active:true}`) any hook GitLab disabled. Same startPoller cadence as
// the forge poller above; does nothing while the forge-rules toggle is off (no
// gitlab hooks exist then anyway). Github hooks are skipped — GitHub never
// auto-disables. 15 min: a box that sleeps at night falls a few checks behind
// but re-arms promptly on wake, far below GitLab's permanent-disable threshold.
const FORGE_HEALTH_INTERVAL_MS = 15 * 60_000;
// eslint-disable-next-line no-unused-vars
const { stop: stopForgeHealthCheck } = startForgeHealthCheck({
  intervalMs: FORGE_HEALTH_INTERVAL_MS,
  listHooks: async () => {
    const cfg = await local.configGet();
    if (cfg?.forgeRulesEnabled !== true) return [];
    return (await listForgeHooks().catch(() => []))
      .map((h) => {
        const parts = forgeParseRepoKey(h.repoKey);
        if (!parts) return null;
        return {
          kind: h.provider ?? "github",
          host: parts.host,
          owner: parts.owner,
          repo: parts.repo,
          hookId: h.hookId,
        };
      })
      .filter(Boolean);
  },
  resolveToken: async (host) => ((await forgeResolveToken(host).catch(() => null))?.token) ?? null,
  checkHook: healthCheckRepoHook,
});

// Resolve a parent directory to branch a forge-triggered job's worktree off.
// The parent-directory the session-link primitive names (spec §3.4⑥, BET-844):
// the box's own local checkout of the linked repo — found via the same repo
// scan the forge probe uses, matched by repoKey — rather than the BET-798
// stopgap convention of a hand-made ~/.manta/forge-checkouts/<repo> directory.
// Returns the checkout path, or null when the repo isn't checked out on this
// box (the job is then refused: you cannot branch a worktree off a clone you
// don't have).
async function resolveForgeParentDirectory(repoKey) {
  if (typeof repoKey !== "string" || !forgeParseRepoKey(repoKey)) return null;
  try {
    const { repos } = await local.scanRepos({ roots: local.buildRoots() });
    const hit = (repos ?? []).find((r) => r.repoKey === repoKey);
    return hit?.path ?? null;
  } catch {
    return null;
  }
}

// Resolve the forge progress sink target from the session-link primitive
// (spec §3.4⑥, BET-844): the LINKED pull request or issue on the job's own
// session record — the triggering issue. Replaces the BET-798 stopgap that
// walked worktree → origin → open PR (which could only ever reach a job's own
// PR, never the issue that started it). Returns { adapter, repo, number } or
// null (the sink no-ops) when the job has no link — e.g. checks.failed, which
// carries no issue/PR number in its event.
async function resolveForgeSinkTarget(childSessionID) {
  try {
    const { jobs } = await delegateEngine.listJobs();
    // (the newest run of the session: a continued job's older records share its child)
    const job = newestDelegateRecordFor(jobs, childSessionID);
    const link = readSessionLink(job ?? null);
    const ref = link?.pr ?? link?.issue;
    if (!ref) return null;
    const parts = forgeParseRepoKey(ref.repoKey);
    if (!parts) return null;
    const forge = detectForgeUrl(`https://${parts.host}/${parts.owner}/${parts.repo}`);
    if (!forge) return null;
    const tok = await forgeResolveToken(forge.host).catch(() => null);
    if (!tok) return null;
    const adapter = getAdapter(forge.kind, tok.token);
    return { adapter, repo: { owner: forge.owner, repo: forge.repo }, number: ref.number };
  } catch {
    return null;
  }
}

// Single-box auth gate (M1, job zero). Every request must carry the box_token
// as `Authorization: Bearer <token>` except the pairing handshake (/auth/*) and
// the public webhook delivery leg (/hook/<token>, self-authenticated). The box
// identity ({box_id, box_token}) is generated + persisted 0600 on first run.
//
// Enforcement is ON by default. MANTA_AUTH_DISABLED=1 is an escape hatch for an
// existing self-hoster mid-upgrade who hasn't paired yet — it disables the gate
// and prints a loud warning. New deployments should never set it.
const authEnforced = process.env.MANTA_AUTH_DISABLED !== "1";
const authEngine = createAuthEngine({ auth: boxAuth, enforce: authEnforced });
// Rate limiter for the unauthenticated /auth/* surface (the brute-force target).
const authRateLimit = createRateLimiter({
  capacity: AUTH_RL_CAPACITY,
  refillPerSec: AUTH_RL_REFILL_PER_SEC,
});
if (!authEnforced) {
  console.warn(
    "[auth] ⚠️  MANTA_AUTH_DISABLED=1 — the server is UNAUTHENTICATED. " +
      "Anyone who can reach this port has full access. Unset it and pair a device.",
  );
} else {
  console.log(`[auth] gate enabled — box_id ${boxAuth.box_id}`);
}

// Now that authEngine exists, wire the /rpc dispatch — the `auth:pair` channel
// needs authEngine.pair() (POST /auth/pair is loopback-only, so the renderer can
// only reach it through this in-process call, not as an HTTP round-trip).
//
// `serverVersion` is the SAME value `GET /api/version` returns — read once at
// startup from package.json and threaded into both the REST route handler
// below and the `server:version` RPC channel here, so the two surfaces can
// never drift apart on a given box. The renderer goes through the RPC channel
// (in-process, no HTTP round-trip); curl + future non-renderer clients use the
// REST route.
// BET-428: the opencode version surfaced in the same `server:version` RPC
// response + `/api/version` body. It is the PINNED version this release ships
// (never a `opencode --version` shell-out — the binary is not on the service's
// PATH, which made this read "0.0.0" on a healthy V2 box).
const OPENCODE_VERSION = opencodeInfo().version;
// The liveness evidence log notes the first boot of a box with the feature (spec 2026-11-14 §8): the follow-up routine
// starts its week from this line.
try {
  let gitSha = null;
  try {
    const stamp = JSON.parse(readFileSync(join(PROJECT_ROOT, "RELEASE.json"), "utf-8"));
    gitSha = typeof stamp?.git_sha === "string" ? stamp.git_sha : null;
  } catch {
    /* no release stamp (a source checkout): the line still records the version */
  }
  void delegateEngine.recordDeployed({ version: SERVER_VERSION, gitSha });
} catch (e) {
  console.warn("[delegate] recording the liveness deployment failed:", e?.message ?? e);
}

// BET-1335: the observe-mode masking counterfactual store. Reads/writes
// `optimizer-counterfactual.json` through the shared jsonStore atomic writer
// (the same temp-file-then-rename primitive schedule.mjs reuses — already a
// single shared source, no duplicate to extract). Wired into buildHandlers so
// the `optimizer:summary` read model merges the counterfactual, and used by
// the POST /api/optimizer/counterfactual ingest route below.
const optimizerCounterfactual = createCounterfactualStore({
  load: () => readJsonSync(statePath("optimizer-counterfactual.json"), {}),
  save: (s) => writeJsonAtomic(statePath("optimizer-counterfactual.json"), JSON.stringify(s, null, 2)),
  now: Date.now,
});

// Optimizer P2.5 (BET-1347): the activity log store — the trust surface that
// lists every parameter change the optimizer made on its own. Wired so the
// compaction scheduler and the eco recorder can append, and exposed
// on the `optimizer:summary` read model's `activity` slice.
const optimizerActivity = createActivityLog({
  load: () => readJsonSync(statePath("optimizer-log.json"), []),
  save: (s) => writeJsonAtomic(statePath("optimizer-log.json"), JSON.stringify(s, null, 2)),
  now: Date.now,
});

// The metered (pay-per-token) endpoints for the dashboard's slim row: the
// user's OWN endpoints (opencode's live per-provider view) that are NOT covered
// by a plan's usage window (credit accounts are listed, marked), with their blended $/Mtok from the SHARED
// blendedPrice (never a guess — a model with no price is skipped). A metered
// endpoint has no window and never resets, so there is nothing to fill — the
// row is deliberately role+price, no gauge.
// [] when the provider list or pricing is unavailable (the section is then
// absent).
async function readMeteredEndpoints({ cacheShare = {} } = {}) {
  try {
    // BET-1359: never await optimizerSummary() here — reading the summary this
    // is a dependency of was a self-await deadlock.
    // BET-1367: "metered endpoints" means the USER'S OWN pay-per-token
    // endpoints — opencode's per-provider /provider view — NOT the
    // provider-agnostic models.dev catalogue (which listed ~360 models the
    // user may never have configured, and carried no pricing). Flatten
    // connected providers → models; each already carries `providerID` and a
    // normalised camelCase `cost`.
    const models = [];
    try {
      const { connected: connectedIds, all } = await oc.getProviders();
      const connected = new Set(Array.isArray(connectedIds) ? connectedIds : []);
      for (const p of Array.isArray(all) ? all : []) {
        if (!p || typeof p.id !== "string" || !connected.has(p.id)) continue;
        const pModels = p.models && typeof p.models === "object" ? p.models : {};
        for (const modelId of Object.keys(pModels)) {
          const m = oc._normalizeProviderModel(p.id, modelId, pModels[modelId]);
          if (m) models.push(m);
        }
      }
    } catch {
      /* provider list unavailable → no metered rows (the section is absent) */
    }
    return meteredRows({ models, snapshots: listSnapshots(), cacheShare });
  } catch {
    return [];
  }
}

// BET-1343: the memoized `optimizer:summary` read model, created ONCE at module
// scope here (not inside buildHandlers) so the SAME 10 min memo + in-flight guard
// is shared by the RPC `optimizer:summary` channel and the GET
// /api/optimizer/policy route. Same wiring as the pre-BET-1343 internal
// construction: getDb + the observe-mode counterfactual + the quota-window
// forecast sources + the configured cache-TTL read.
const optimizerSummary = createOptimizerSummary({
  getDb,
  counterfactualStore: optimizerCounterfactual,
  usageSnapshots: listSnapshots,
  usageHistory: getUsageHistory,
  // What opencode is CONFIGURED to send, for the measured-vs-configured TTL check. With no explicit choice the TTL differs per
  // session (1 hour for conversations, 5 minutes for the rest), so there is no single configured value to compare against.
  readCacheTtl: async () => (explicitCacheTtl(await local.configGet()) ? readProvidersCacheTtl() : null),
  activityStore: optimizerActivity,
  // The last built cache lifetime, for callers that ask before the first build after a restart is done.
  ttlStore: {
    load: () => readJsonSync(statePath("optimizer-ttl.json"), null),
    save: (ttl) => writeJsonAtomic(statePath("optimizer-ttl.json"), JSON.stringify(ttl)),
  },
  // BET-1347: per-window pacing pressure (deficit / tokens-per-pct) for the
  // chips under each gauge.
  pressureWindows: async () => {
    try {
      return await optimizerPacing.pressureWindows();
    } catch {
      return {};
    }
  },
  // BET-1347: the compaction scheduler's "X of Y in background" stat.
  compactionStat: async () => {
    try {
      return compactionScheduler.stat();
    } catch {
      return null;
    }
  },
  meteredEndpoints: readMeteredEndpoints,
});

// BET-1369: the windowed `optimizer:series` read model, created ONCE at module
// scope (like optimizerSummary) so the card's per-range selector shares one
// 60s memo per range. DIFFERENT read from optimizerSummary on purpose: a 24h
// window must read one day of ledger rows and must not perturb the shared
// 30-day `optimizer:summary` memo (four other consumers read that).
const optimizerSeries = createOptimizerSeries({
  getDb,
  counterfactualStore: optimizerCounterfactual,
});

// Sticky-trims C1: the memoized per-model price reader (~60s). ONE instance
// shared by the GET /api/optimizer/prices route (plugin), the RPC
// `optimizer:prices` channel (Settings) and `opencode:set-model-cost`'s
// invalidation. Resolution: opencode.jsonc `cost` → Manta's own price cache
// (written by modelCatalog.mjs) → unpriced; see optimizer/prices.mjs.
const optimizerPrices = createOptimizerPrices({
  listProviders: oc.getProviders,
  readConfig: readOpencodeConfig,
  loadCatalog: () => readJsonSync(PRICES_PATH, null),
});

// A user-started turn in a session that is not background work (a delegate job, an ephemeral or
// routine session) says the user is here. If a session cannot be classified it counts: batch work then waits.
noteUserPrompt = (sessionID) => {
  void (async () => {
    try {
      if (delegateEngine.ownsSession(sessionID)) return;
      if (await isInternalSession(sessionID)) return;
    } catch {
      /* unknown → counts as the user being here */
    }
    lastUserPromptAt = Date.now();
  })();
};
// Plan usage is attributed on its own 10-minute poller AND whenever the usage poller publishes a new reading.
// eslint-disable-next-line no-unused-vars
const { stop: stopBackgroundBudgetTick } = startPoller(() => backgroundBudget.tick(), {
  intervalMs: BACKGROUND_BUDGET_TICK_MS,
  label: "background-budget",
});
// eslint-disable-next-line no-unused-vars
const stopBackgroundBudgetUsageTick = bus.subscribe((evt) => {
  if (evt?.kind === "usage.updated") void backgroundBudget.tick();
});

// Shared knowledge (src/server/knowledge/, spec docs/superpowers/specs/2026-11-16-shared-knowledge.md):
// the box's cross-session memory: its own budget and pollers. The opencode pump feeds it session events (observeRaw below);
// /api/knowledge/* serves the AI tools and the `knowledge:*` rpc channels the desktop Knowledge card.
// Every part is wired: the task-class runner (`knowledgeRunner`, curator + capture + corrections + skills), the
// curator layer (inside the engine), and — through `createParts` — capture, the correction detector, repository
// writes, the skill trial + learned skills (knowledge/wiring.mjs).
// Their transcript reads go through opencode's HTTP API or the db worker thread, never opencode's database on
// the event loop.
//
// Transcript search runs in worker threads (transcriptIndex.mjs): the index sync, whose size-cap
// eviction ends in a 20-60 s/GB FTS5 optimize, must never block this process's event loop.
// Agents publish and fetch through Manta (agent-isolation spec, FR-015/016): the push runs here, from a Manta-owned copy of the project's
// repository, with the box's own credentials. The allow-list (branches this route created) and the outcome counts live in one small file.
const AGENT_PUBLISH_PATH = statePath("agent-publish.json");
const agentPublisher = createAgentPublisher({
  git: (args, opts) => gitRun(args, opts),
  copiesDir: agentReposRoot(),
  store: { read: async () => readJsonSync(AGENT_PUBLISH_PATH, null), write: (s) => writeJsonAtomic(AGENT_PUBLISH_PATH, JSON.stringify(s)) },
  sessionDirectory: (sid) => oc.getSessionDirectory(sid),
  projectDirectory: (sid) => delegateEngine.jobProjectDirectory(sid),
  machineBranch: (sid) => delegateEngine.jobMachineBranch(sid),
  jobAllowsPr: (sid) => delegateEngine.jobAllowsPr(sid),
  forge: { findOpenPullRequest: forgeFindOpenPullRequest, createPullRequest: forgeCreatePullRequest },
});
const knowledgeForge = createKnowledgeForgeAdapters({ forgeRepoAccess, resolveToken: forgeResolveToken });
const knowledgeTranscripts = createTranscriptIndex({
  provenance: internalSessionIds,
  isEnabled: async () => {
    const s = await knowledgeEngine.settings.get();
    return s.enabled && !s.observeOnly;
  },
});
const knowledgeRunner = createKnowledgeRunner({
  runEphemeral,
  oc: { runEphemeralSession: oc.runSynchronousSession },
  configGet: () => local.configGet(),
  backgroundBudget,
});
const knowledgePathsOnBox = knowledgePaths();
const knowledgeEngine = createKnowledgeEngine({
  isSandboxProject: (slug) => workers.setUpForSandboxes(slug), // what may leave the box for a task on a sandbox machine
  // Manta's own folders belong to no project (a folder outside any repository is otherwise a project of its own); `dir` is a real path
  isBoxFolder: (dir) => [homedir(), realpathSync(homedir())].some((h) => isInsideMantaFolders(dir, h)),
  // the knowledge briefing a task actually received (its size) goes to the context report of whichever task owns the session
  onBriefingApplied: ({ sessionID, bytes }) => {
    const part = { kind: "knowledge-briefing", bytes };
    void delegateEngine.noteContextPart(sessionID, part).then((hit) => (hit ? true : agentTrials.noteContextPart(sessionID, part)));
  },
  config: {
    get: () => local.configGet(),
    // Also pushed into syncState like every other config write: the knowledge settings write the shared
    // `backgroundWork` cap too (a legacy `dailyCapUsd` patch), and every client mirrors it.
    update: async (patch) => {
      const next = await local.configUpdate(patch);
      syncState.applyConfig(next);
      return next;
    },
  },
  backgroundBudget,
  runEphemeral: knowledgeRunner,
  resolveModelForClass,
  readShellCommands: createKnowledgeShellReader({ listMessages: forwardKnowledgeListMessages(oc) }),
  globalAgentsPath: knowledgePathsOnBox.globalAgentsPath,
  createParts: (foundation) =>
    createKnowledgeParts(foundation, {
      runEphemeral: knowledgeRunner,
      resolveModelForClass,
      configGet: () => local.configGet(),
      oc: { listMessages: forwardKnowledgeListMessages(oc), listMessagesSince: oc.listMessagesSince, createSession: oc.createSession, sendPrompt: oc.sendPrompt, abortSession: oc.abortSession, deleteSessionRaw: oc.deleteSessionRaw },
          runDbTask: knowledgeRunDbTask,
      isUserAuthored: createKnowledgeIsUserAuthored(promptOrigins),
      getSession: async (sessionID) => {
        const r = await oc.readSession(sessionID);
        return r.state === "found" ? r.session : null;
      },
      sessionState: async (sessionID) => (await oc.readSession(sessionID)).state,
      summariesFor: (sessionID) => handoffEngine.summariesFor(sessionID),
      forge: { findOpenPullRequest: forgeFindOpenPullRequest, createPullRequest: forgeCreatePullRequest, updatePullRequest: forgeUpdatePullRequest, repoAccess: forgeRepoAccess },
      resolveToken: forgeResolveToken,
      fireNotify: (args) => push.fireNotify({ ...args, source: "knowledge" }),
      skillsDir: knowledgePathsOnBox.skillsDir,
    }),
  getSession: async (sessionID) => {
    const r = await oc.readSession(sessionID);
    return r.state === "found" ? r.session : null;
  },
  // A child session of a Manta-owned background job carries its own directory: it never inherits its parent's project.
  isManagedSession: createKnowledgeIsManagedSession({ loadJobs: loadDelegateJobsShared, completionOwnerOf: delegateCompletionOwnerOf }),
  readMessages: createKnowledgeMessageReader({ listMessages: forwardKnowledgeListMessages(oc) }),
  readMessage: createKnowledgeSingleMessageReader({ getMessage: oc.getMessage }),
  searchTranscripts: knowledgeTranscripts.searchTranscripts,
  promptOrigins,
  isUserAuthoredRef: createKnowledgeIsUserAuthoredRef(promptOrigins, {
    // The role opencode stores for the message: an assistant message is never user-authored.
    readRole: async (sessionID, messageID) => {
      const m = await oc.getMessage(sessionID, messageID);
      return m ? (m.info?.role ?? null) : null;
    },
  }),
  getRepoAccess: knowledgeForge.getRepoAccess,
  hasForgeLogin: knowledgeForge.hasForgeLogin,
  skipRepoGc: backoffWhileOcQueued("knowledge-repo-gc"),
  bandOf: createKnowledgeBandOf(describeModel),
  getPrices: backgroundPrices.get,
  fireNotify: (args) => push.fireNotify({ ...args, source: "knowledge" }),
});
knowledgeLayerBuilt(knowledgeEngine);
// The project registry for a reader that needs nothing else: `ready()` also rebuilds the page index and every briefing, tens of seconds after a restart.
const openedRegistry = async () => { await knowledgeEngine.registryOpened(); return knowledgeEngine.registry; };
// The index file lives inside the store's folder: start indexing only once the store has written its .gitignore.
knowledgeEngine
  .start()
  .catch((e) => console.warn("[knowledge] start failed:", e?.message ?? e))
  .finally(() => knowledgeTranscripts.start());
// Orphaned `knowledge:` sessions (a crash between create and delete) are swept on their own poller.
const knowledgeReaper = createEphemeralReaper({
  oc: { listSessions: oc.listSessions, deleteSession: oc.deleteSessionRaw },
  prefix: KNOWLEDGE_TITLE_PREFIX,
});
const stopKnowledgeReaper = knowledgeReaper.start().stop;
void stopKnowledgeReaper;

// ---------------------------------------------------------------------------
// Optimizer P2.4 (BET-1346) — background compaction scheduler + constraint
// pinning wiring.
//
// `sessionLastActivityAt` maps opencode sessionID → last-activity epoch ms,
// stamped at the SAME firehose tap that feeds promptDelivery.observeEvent (in
// the pump below). It answers "has THIS conversation been quiet for 10
// minutes" — the per-session idle signal desktop presence cannot (a user with
// eight conversations open is "present" while seven are idle). Cleared when a
// session is deleted so the map cannot grow unbounded.
// ---------------------------------------------------------------------------
const sessionLastActivityAt = new Map();

// The constraints store: the standing instructions extracted from a session
// BEFORE it is compacted, keyed by the session being compacted. The optimizer
// plugin's `experimental.session.compacting` hook reads them (via
// GET /api/optimizer/constraints) and appends them to the compaction prompt.
const optimizerConstraints = createConstraintStore({
  load: () => readJsonSync(statePath("optimizer-constraints.json"), {}),
  save: (s) => writeJsonAtomic(statePath("optimizer-constraints.json"), JSON.stringify(s, null, 2)),
  now: Date.now,
});

// Extract the standing instructions from a session's history (before a
// compaction rewrites it, or when a handoff's facts are gathered) and store
// them. Writer = the Summary model, else the session's own last-used model;
// input = the condensed transcript; strict, so a failure keeps the previous
// constraints. See createConstraintExtractor.
const extractAndStoreConstraints = createConstraintExtractor({
  resolveWriter: (sid) => summaryModel.resolveCheapWriter(sid),
  listMessages: (sid) => oc.listMessages(sid),
  contextLimitFor,
  generate: ({ instruction, model }) => oc.generateTextStrict({ instruction, model }),
  store: optimizerConstraints,
});

// Cold-start candidate window: how far back the ledger fallback looks for
// sessions when tmux reported no chat windows.
const COMPACT_COLD_START_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

// Enumerate the compaction candidates: the sessions the box already knows
// about — the SAME source the pump uses (tmux projects' windows, each chat
// window stamped with `@manta-session-id` → opencodeSessionId). This is
// deliberately NOT "every opencode session on every tick" (no listSessions
// call) and NOT the model ledger, which would silently drop long-idle
// high-context sessions once their newest row aged out of a ledger window —
// those are the exact compaction targets. The ledger is used only for what the
// spec assigns it: per-session context tokens + the newest completedMs idle
// fallback for a cold start (the firehose-stamped lastActivityAt overrides it
// while live). contextLimit is the interpreter's cached model-context lookup;
// cacheTtlMs is the shared optimizer summary's effective TTL (never
// re-measured here).
// the newest ledger row of each candidate, remembered for a few minutes (see optimizer/ledgerLatestCache.mjs): the poller asks every minute
const compactLedgerLatest = createLedgerLatestCache({ fetchRows: (ids, db) => latestLedgerRowsBySession(db, ids) });
async function compactionCandidates() {
  const t = Date.now();
  let cacheTtlMs = COMPACT_CACHE_TTL_FALLBACK_MS;
  try {
    cacheTtlMs = optimizerCacheTtlMs((await optimizerSummary())?.ttl ?? null);
  } catch {
    /* keep the fallback */
  }

  // Candidate set = the box's own known sessions (pump source). A chat window
  // that is open but idle for weeks is STILL a candidate here — its context is
  // read from the ledger below at any age, so its high-context/cache-dead state
  // is not lost behind a ledger cutoff.
  let sessionIds = [];
  try {
    const projects = await tmux.listProjects();
    const seen = new Set();
    for (const p of projects ?? []) {
      for (const w of p?.windows ?? []) {
        const sid = w?.opencodeSessionId;
        if (typeof sid === "string" && sid && !seen.has(sid)) {
          seen.add(sid);
          sessionIds.push(sid);
        }
      }
    }
  } catch (e) {
    console.warn("[optimizer] compaction tmux listProjects failed:", e?.message ?? e);
  }
  // Cold-start fallback: if tmux reported no chat windows (the pump has not
  // established them yet right after a restart), fall back to the ledger's
  // session ids so a freshly-restarted box still compacts its sessions. The
  // model ledger is ONLY this fallback (for candidacy) + the context/idle
  // source below — never the primary candidate set.
  if (sessionIds.length === 0) {
    try {
      const db = await getDb();
      if (db) {
        // Bounded: sessions with ledger activity in the last few days, served
        // from the incremental cache — never a full-history scan.
        // (tasks on machines are not this box's to compact)
        const rows = await fetchLedgerRows(db, Date.now() - COMPACT_COLD_START_WINDOW_MS, { machines: false });
        const seen = new Set();
        for (const r of rows) {
          if (typeof r.sessionID !== "string" || !r.sessionID || seen.has(r.sessionID)) continue;
          seen.add(r.sessionID);
          sessionIds.push(r.sessionID);
        }
      }
    } catch (e) {
      console.warn("[optimizer] compaction ledger fallback failed:", e?.message ?? e);
    }
  }

  // Per-candidate context + cold-start idle fallback from the ledger, at ANY
  // age (no cutoff): the latest row per candidate session drives contextTokens /
  // contextLimit / the completedMs idle fallback. Only the box's own candidate
  // sessions are retained, so memory stays bounded by that small set during the
  // scan.
  const want = new Set(sessionIds);
  const latest = new Map(); // sessionID -> { tokens, completedMs, providerID, modelID }
  if (want.size > 0) {
    const db = await getDb();
    if (db) {
      try {
        // Latest row per candidate session at ANY age, from the incremental
        // cache (no full-history synchronous scan on the poller's hot path).
        const rows = await compactLedgerLatest.get([...want], db);
        for (const [sid, r] of rows) {
          latest.set(sid, {
            tokens: (r.input ?? 0) + (r.cacheRead ?? 0) + (r.cacheWrite ?? 0),
            completedMs: typeof r.completedMs === "number" ? r.completedMs : 0,
            providerID: r.providerID ?? null,
            modelID: r.modelID ?? null,
          });
        }
      } catch {
        /* ledger unavailable — contexts stay 0, as before */
      }
    }
  }
  const out = [];
  for (const sid of sessionIds) {
    const l = latest.get(sid);
    const contextTokens = l?.tokens ?? 0;
    const contextLimit = l && l.providerID && l.modelID ? (contextLimitFor(l.providerID, l.modelID) ?? 0) : 0;
    const lastActivityMs = sessionLastActivityAt.get(sid) ?? l?.completedMs ?? 0;
    out.push({ sessionID: sid, contextTokens, contextLimit, lastActivityMs, cacheTtlMs });
  }
  return out;
}

// The scheduler. `isBusy` is the SHARED promptDelivery busy gate — INJECTED
// here, never re-implemented (grep hygiene). `compact` runs constellation
// extraction BEFORE oc.compactSession (the already-wired, already-tested call
// — no second endpoint). `enabled` is read per tick from the optimizer switch
// so flipping it takes effect without a restart. Three idempotency guards live
// inside the scheduler (in-flight set, persisted cooldown, isBusy re-check).
const compactionScheduler = createCompactionScheduler({
  listCandidates: compactionCandidates,
  compact: async (sessionID) => {
    await extractAndStoreConstraints(sessionID);
    await oc.compactSession(sessionID);
    // BET-1356: surface the post-compaction context so the one-liner can show
    // "before → after". opencode's compact endpoint returns no token count, so
    // we measure the retained history's size from the session messages
    // post-compaction (null when unreadable → renderer uses the no-count
    // wording).
    return await oc.measureSessionContextTokens(sessionID);
  },
  isBusy: (sid) => promptDelivery.isBusy(sid),
  now: Date.now,
  load: () => readJsonSync(statePath("optimizer-compaction.json"), {}),
  save: (s) => writeJsonAtomic(statePath("optimizer-compaction.json"), JSON.stringify(s, null, 2)),
  // BET-1347: record each background compaction on the activity log — the
  // trust surface lists what the optimizer did, including compactions. Counts
  // only: context tokens, never conversation content.
  onCompacted: async ({ sessionID, contextTokens, afterTokens }) => {
    const before = typeof contextTokens === "number" && Number.isFinite(contextTokens) ? contextTokens : undefined;
    const after = typeof afterTokens === "number" && Number.isFinite(afterTokens) ? afterTokens : undefined;
    try {
      await optimizerActivity.append({
        kind: "compaction",
        subject: "background compaction",
        verdict: "applied",
        evidence: {
          background: 1,
          beforeTokens: before,
          afterTokens: after,
        },
      });
    } catch (e) {
      console.warn("[optimizer] compaction activity append failed:", e?.message ?? e);
    }
    // Notify the OPEN conversation that it was compacted in the background —
    // a pass-by transcript one-liner. Carried on the `stream` channel so the
    // renderer's scoped stream handler (useSseBus) routes it to the active
    // session. `away` is the box's presence verdict at compaction time
    // (server-side, not guessed) — the "while you were away" wording holds when
    // presence was away OR gone (BET-1356), never for a present user. before/
    // afterTokens are the context sizes when known (nulls → the renderer falls
    // back to the wording that needs no count).
    try {
      const presence = push.desktopState(push.getDesktopPresence(), Date.now());
      const away = presence === "away" || presence === "gone";
      bus.publish({
        kind: "stream",
        sub: "optimizer.compacted",
        sessionId: sessionID,
        payload: {
          beforeTokens: before ?? null,
          afterTokens: after ?? null,
          away,
          // WS02 (SF-2): the box writes the line, clients render it verbatim.
          text: describeBackgroundCompaction({ beforeTokens: before ?? null, afterTokens: after ?? null, away }),
        },
      });
    } catch (e) {
      console.warn("[optimizer] compaction notice publish failed:", e?.message ?? e);
    }
  },
  enabled: async () => (await local.configGet())?.optimizerEnabled === true,
  // §4.5: a session whose handoff mode is on (auto or suggest) is skipped —
  // the handoff covers it. The mode is per session; only `off` leaves it to compaction.
  eligible: async (sid) => (await handoffEngine.modeFor(sid)) === "off",
  // §6.2: one maintenance operation per session.
  acquire: (sid) => handoffEngine.acquireOperation(sid, "compaction"),
  release: (sid, token) => handoffEngine.releaseOperation(sid, token),
});

const stopCompactionScheduler = startPoller(() => compactionScheduler.tick(), {
  intervalMs: COMPACT_POLL_MS,
  label: "optimizer-compaction",
});
// eslint-disable-next-line no-unused-vars
void stopCompactionScheduler;

// The internal-session provenance list is bounded: 50 ids per 5 min are checked against opencode (each id about every 40 min), and an id is
// dropped only once its session is confirmed gone twice, at least 6 h apart (internalSessions.mjs), so more reads than that buy nothing.
// `readSession` answers found / missing / unknown.
// eslint-disable-next-line no-unused-vars
const stopInternalSessionPruner = startPoller(
  () => pruneInternalSessions({ exists: async (sid) => (await oc.readSession(sid)).state, batch: 50 }),
  { intervalMs: 5 * 60_000, label: "internal-sessions-prune", immediate: false, skip: backoffWhileOcQueued("internal-sessions-prune") },
);
void stopInternalSessionPruner;

// One `[mem]` journal line a minute (heap used / limit, native memory, contexts, event-loop delay): memory questions get numbers
// without a heap snapshot, which would freeze the server.
// eslint-disable-next-line no-unused-vars
const stopMemoryGauge = startMemoryGauge();
void stopMemoryGauge;

// Send-responsiveness spec, step 2 (see the box). `[latency] rpc|http|poller 60s | name n= p50= p95= max= sum= | ...` once a minute: how long each
// rpc channel, plain HTTP route and background sweep took (src/server/latencyStats.mjs). And an automatic CPU profile of any main-thread freeze
// over 2 s (src/server/blockProfiler.mjs): one `[cpu-profile]` line with the top 10 functions, the file in MANTA_PROFILE_DIR (else the config's
// trialDir, else ~/.manta), no budget on how often; only the disk bounds the files: 512 MiB in total, written only with 5 GiB free
// (docs/repo-notes/release-box-runtime.md). POST /api/diagnostics/cpu-profile takes a profile on demand (cpuProfileRoute.mjs).
// eslint-disable-next-line no-unused-vars
const stopLatencyReporter = startLatencyReporter();
// opencode's two pools in the same minute line (`[latency] gauge`): requests waiting for a socket and sockets in use, peak and latest; plus the
// requests held back by their own source's cap (`oc-source-waiting`, ocSource.mjs). Who asked for how many: `[latency] oc-req` (n= per source).
const stopPoolGauge = startGaugeSampler({
  sample: () => {
    const p = oc.ocPoolStats();
    return { "oc-main-queue": p.main.queued, "oc-main-busy": p.main.busy, "oc-interactive-queue": p.interactive.queued, "oc-interactive-busy": p.interactive.busy, "oc-source-waiting": ocSourceWaiting() };
  },
});
void stopPoolGauge;
void stopLatencyReporter;

// opencode keeps every folder it touched loaded for an hour and visits all of them on each event: unload the ones nothing uses (locationUnload.mjs).
const locationUnloader = createLocationUnloader({
  listLocations: () => oc.listLoadedLocations(),
  unload: (ref) => oc.unloadLocation(ref),
  defaultDirectory: () => oc.defaultLocationDirectory(),
  listActiveSessionIds: () => oc.listActiveSessionIds({ strict: true }),
  sessionFolder: async (sid) => {
    const read = await oc.readSession(sid);
    if (read.state === "unknown") throw new Error(`couldn't read session ${sid}`);
    return read.state === "found" ? read.session.directory : null;
  },
  hasRunning: (ref) => oc.hasRunningProcess(ref),
  hasPendingAsk: (ref) => oc.hasPendingAsk(ref),
  sessionDirectory: (sid) => oc.cachedSessionDirectory(sid),
  counts: latency,
});
// the unloader's own checks name the folders they read: those are not use
oc.setOcFolderUseObserver((request) => {
  if (currentOcSourceLabel() !== UNLOAD_SOURCE) return locationUnloader.noteRequest(request);
});
startPoller(() => locationUnloader.pass(), { intervalMs: PASS_MS, label: UNLOAD_SOURCE, immediate: false, skip: backoffWhileOcQueued(UNLOAD_SOURCE) });
const cpuProfileDir = resolveProfileDir(process.env, bootConfig);
const stopBlockProfiler = startBlockProfiler({ dir: cpuProfileDir }); // also the on-demand capture: POST /api/diagnostics/cpu-profile

// Out-of-memory forensics (src/server/heapSnapshots.mjs): sweep the snapshot directory (newest 1, 14 days), log the one a previous crash left,
// and ask V8 for ONE snapshot near the heap limit — only when the disk has heap limit x 1.5 + 1 GB free (else one line says why).
// The service starts node with --diagnostic-dir only. Private (0700), never uploaded. Never throws.
void handleHeapSnapshotsAtBoot();

// Agents, Phase 1 (src/server/agents.mjs): named agents you can @mention. Built-ins are installed and every valid agent
// is compiled into opencode.jsonc at boot; a failure is logged and never blocks startup (`agents:list` retries).
// Agents Phase 5A (src/server/research.mjs): the Architect's research tools. Every call is bound by the agents engine (the
// exact running tool part, the agent, the stamped running job), which is built just below — read at call time.
// Research library (docs/superpowers/specs/2026-11-24-research-library.md): the research tools are every specialist task's, and
// the shared, dated library sits on top of them; both bind through `bindResearcher`.
// Research layer (docs/superpowers/specs/2026-11-28-research-layer.md): ONE box-wide, ordered list of sources (Settings → Research sources,
// src/server/researchSources.mjs) feeds every agent's search and prompt. The Architect's own `sources:` are migrated into it once, at boot.
const researchSources = createResearchSources({
  readArchitectSources: () => agentsEngine.readArchitectSources(),
  stripArchitectSources: () => agentsEngine.stripArchitectSources(),
  loadSecrets: () => loadSecretsStrict(),
  runTest: (def, query) => researchEngine.testSource(def, query),
  // every compiled prompt carries the sources in its base block: recompile (a config reload at most, never a restart)
  onChange: () => agentsEngine.sync(),
  publish: () => bus.publish({ kind: "research.sources.updated", payload: {} }),
});
const researchEngine = createResearchEngine({
  bind: (b, tool) => agentsEngine.bindResearcher(b, tool),
  sourceList: () => researchSources.rows(),
  // the GitHub source's token: the box's one forge lookup (honours Disconnect), never the shared secrets directly
  githubToken: async () => (await forgeResolveToken("github.com"))?.token ?? null,
  // Settings → Test on the web row: OpenCode's own web-search route (never the tool, which the plugin guards)
  webSearch: (req) => oc.webSearch(req),
  // the folder of a task or chat, for the outside-query check: cache → opencode's own DB → HTTP only as the fallback
  // (src/server/research/sessionFolder.mjs), so it never waits on opencode's request queue; an unreadable session fails the check closed
  folderOf: createFolderOf({
    cached: (id) => oc.cachedSessionDirectory(id),
    remember: (id, dir) => oc.rememberSessionDirectory(id, dir),
    fromDb: (id) => lookupSessionDirectory(id),
    readSession: (id) => oc.readSession(id),
  }),
});
const researchLibrary = createResearchLibrary({
  seed: loadShippedResearch(),
  bind: (b, tool) => agentsEngine.bindResearcher(b, tool),
  getSource: (child, id) => researchEngine.getSource(child, id),
});
// Architect v2 Stage 1 (src/server/agentTrials.mjs): the Architect's trial runs of a drafted agent. Headless internal sessions
// in a throwaway copy of a project; the agents engine (built just below) plans each draft and checks the verdicts, read at call time.
const trialScanner = createSecretScanner();
const agentTrials = createAgentTrials({
  modelUnavailable: (model) => modelGone.unavailable(model),
  root: statePath("agents"),
  home: homedir(),
  // test copies go to MANTA_TRIAL_DIR, else config `trialDir`, else the OS temp folder (read once, at start)
  scratchRoot: trialScratchRoot({ env: process.env, config: bootConfig }),
  agents: () => agentsEngine,
  oc,
  local: { gitAddWorktree: (a) => local.gitAddWorktree(a), gitRemoveWorktree: (a) => local.gitRemoveWorktree(a) },
  gitRun: (args, opts) => gitRun(args, opts),
  editConfig: (edits) => editOpencodeConfig(edits),
  // the shared background budget is told what each case really cost, never asked: a trial is part of the task the user asked for,
  // so the background level (even "off") must not refuse it
  budget: { book: (a) => backgroundBudget.record(a) },
  policy: autonomyPolicy,
  // the folders a case may copy: the project's own registered checkout (the registry's record, the one `agent_projects` uses), never the
  // newest task worktree (a feature branch, often deleted soon); only a project with no registered folder that exists falls back to the
  // knowledge layer's most recently pinned directories that still exist
  projectDirectories: (slug) =>
    projectCheckoutCandidates(slug, {
      registered: (s) => agentsEngine.registeredFoldersOf(s),
      pinned: async (s) => {
        const db = knowledgeEngine.state?.db;
        if (!db) return [];
        const found = [];
        for (const r of db.prepare("SELECT directory FROM session_project WHERE slug = ? AND directory IS NOT NULL GROUP BY directory ORDER BY MAX(pinned_at) DESC LIMIT 10").all(s)) {
          try {
            if (statSync(r.directory).isDirectory()) found.push(r.directory);
          } catch {
            /* gone */
          }
        }
        return found;
      },
    }),
  // the project that owns a folder (the Architect task's own project, which a case may run in)
  projectOf: async (directory) => (await knowledgeEngine.registry?.identify?.(directory))?.slug ?? null,
  // a case's session gets its project's shared-knowledge briefing, like a real task of that agent there (context report: spec 2026-11-30-project-context-architecture)
  knowledge: { assign: (a) => knowledgeEngine.briefingAssign(a), forget: (a) => knowledgeEngine.briefingForget(a) },
  // the project's own "Actions in this project" commands, read like a specialist task's; unreadable → throws, the case fails
  projectPatterns: async (directory) => {
    const found = await projectActions.forTask({ directory });
    const patterns = buildProjectPatterns(Array.isArray(found?.entries) ? found.entries : []);
    if (patterns.error) throw new Error(patterns.error);
    return patterns;
  },
  scanSymlinks: scanTrialSymlinks,
  redact: (text) => trialScanner.redact(text),
  // the independent grader of every finished run (a strength from the router, another model than the Architect round's and the run's when there is one)
  grade: (a) => gradeRun({ run: oc.runSynchronousSession, resolveModel: resolveCheckModel, directory: homedir(), ...a }),
  // "Trial running · case 2 of 3" on the Architect's task card while a case runs; cleared when the trial ends
  progress: (jobId, label) => delegateEngine.setJobLabel(jobId, label, { clearPrefix: TRIAL_PROGRESS_PREFIX }),
});
// Fleet → Projects: the summary writer is built after the engine it reads (the engine only asks it for what is stored)
let projectSummariesWriter = null;
// Repeated work (src/server/handoffClusters.mjs): every accepted handoff to Dev is labelled with its kind of work by ONE cheap one-shot call
// (the Summary model, else the asking conversation's own: the same writer auto-rename uses) in the background. The clusters are only counted:
// the weekly team check-up reads them as facts (`agentsEngine.factSheet`); nothing is offered to the user. State lives in two files beside the agents.
const handoffClusters = createHandoffClusters({
  store: createClusterStore({ path: statePath("agents", ".suggestions.json") }),
  suppressStore: createClusterStore({ path: statePath("agents", ".suggestion-suppressions.json") }),
  generate: async ({ instruction, sessionId }) => {
    const writer = await summaryModel.resolveCheapWriter(sessionId);
    if (!writer) return "";
    return oc.generateText({ instruction, model: { providerID: writer.providerID, modelID: writer.modelID } });
  },
  // a label written by the model is screened by the same outside-query check every research request passes (secrets, paths, e-mails, hosts)
  screen: async (text, sessionId) => (await researchEngine.outsideCheck({ sessionID: sessionId, tool: "research_search", input: { query: text } }))?.ok === true,
});
// The weekly team check-up's view of how the user works (src/server/checkupSummaries.mjs): short summaries of the last week's conversations, each made
// once by ONE cheap call of the shared background budget (the learning class) over text the secret scanner has already cleaned, and kept in a small
// file of summaries only. The agents engine reads the section into the check-up's fact sheet; nothing here changes anything.
const checkupSummaries = createCheckupSummaries({
  listSessions: ({ since }) => oc.listSessionsSince(since), // the whole window: `oc.listSessions()` stops at the 500 newest, a few days on a busy box
  listMessages: (sid, opts) => oc.listMessages(sid, opts),
  isUserAuthored: createKnowledgeIsUserAuthored(promptOrigins),
  typedSessions: () => promptOrigins.userSessions(), // the conversations with a prompt typed in Manta: a session only a script or a background run drives is not the user's
  listJobs: () => delegateEngine.loadRecordsStrict(),
  successorOf: (sid) => handoffEngine.successorOf(sid),
  chainOf: (sid) => handoffEngine.chainOf(sid), // a task of an earlier part of a continued conversation is evidence of who had it
  homeOf: (directory) => agentsEngine.homeOwnerOf(directory),
  ask: askThroughRunner(knowledgeRunner),
  scanner: trialScanner,
  store: createClusterStore({ path: statePath("agents", ".checkup-summaries.json") }),
});
// The independent checks (script, routine change, learned rule) ask the router for a strength over the models ticked in Settings → Subagents
const resolveCheckModel = createCheckModelResolver({ resolveForClass: (taskClass, opts) => resolveModelForClass(taskClass, { configGet: () => local.configGet(), ...opts }) });
// the knowledge layer's own `## Briefing` of a project (what it is), "" when it has none: Fleet's summary writer and the team check-up read it
const readProjectBriefing = async (slug) => {
  const src = await knowledgeEngine.store?.read(`projects/${slug}/overview.md`);
  return src ? (getSection(src, "Briefing") ?? "") : "";
};
// topics lead (phase 3c): the topics engine (phase 3a) is assigned to it right after the engine is built (`topicsLeadRef.current = topicsEngine.live`);
// null before that, so the lead brief carries no topic rules and the four topic tools say so.
const topicsLeadRef = { current: null };
// a handoff or job that names the topic it continues: is it a topic of the calling chat? (the lead's own guard)
const topicInChat = (sessionId, topicId) => (topicsLeadRef.current ? topicsLeadRef.current.lead.topicInChat({ sessionId, topicId }) : { ok: false, error: "Topics exist only in a project's chat with Manta." });
// The open questions and permission requests, held from the event stream so Needs you asks opencode for none of them per load (src/server/pendingAsks.mjs).
// Each reconcile also reads the sessions of the agents' conversations and those with a turn running (opencode scopes its box-wide lists to one folder).
const pendingAsks = createPendingAsks({
  listQuestions: (sid, o) => oc.listQuestions(sid, o),
  listPermissions: (sid, o) => oc.listPermissions(sid, o),
  // Only sessions with a turn running (and those an ask is already held for): a pending question or approval holds its turn, so an idle one
  // has none to read, and reading it would load its folder again every minute (locationUnload.mjs).
  sessionIds: () => oc.listActiveSessionIds(),
  log: console,
});
const agentsEngine = createAgentsEngine({
  handoffClusters,
  chatOrigin: (sessionID, directory) => knowledgeEngine.chatOrigin(sessionID, directory), // a chat's project is the one it started in
  isUserAuthored: createKnowledgeIsUserAuthored(promptOrigins), // the tracker's "you" caller: this turn answers a message a person typed
  backgroundGate: backgroundBudget, // agent-only work the tracker starts waits when the background budget says no
  trackerHasItem: ({ item, project }) => !!trackerEngine.workSeam.itemNamed(project, item), // a launch that names an item must name one of its project (the engine is built further down)
  // the tracker's question to Manta (and the limit post) goes through the same admission as every message into a chat; a chat whose last turn ended badly is told by the supervisor
  postPrompt: async (args) => {
    const posted = await handoffEngine.admitPrompt(args);
    void chatSupervisor?.noteArrival(posted?.deliveredTo ?? args.sessionId, "post");
    return posted;
  },
  trackerFleetView: (opts) => trackerEngine.fleetView(opts), // Fleet and Needs you read what the tracker holds (the engine is built further down)
  trackerItemsOfJobs: (jobIds) => trackerEngine.itemsOfJobs(jobIds),
  trackerWaitAnswer: (input) => trackerEngine.answerWait(input), // Needs you: the user's inline answer to a question the tracker holds
  trackerWaitDismiss: (input) => trackerEngine.dismissWait(input),
  failureQuestions: FAILURE_RECOVERY
    ? { waits: async () => (await recoveryLater).waits(), answer: async (input) => (await recoveryLater).answer(input), dismiss: async (input) => (await recoveryLater).dismiss(input) }
    : null,
  trackerItemDetail: (itemId) => trackerEngine.itemDetail(itemId), // View item
  trackerAgentLine: (slug) => trackerEngine.agentLine(slug), // the agent page's one line
  trackerTakeNotes: (project, o) => trackerEngine.takeNotes(project, o), // the one-line notes Manta says in the project's next chat reply
  trackerHasNews: (project) => trackerEngine.hasNews(project),
  trackerStillWanted: (spec) => trackerEngine.stillWanted(spec), // after an approval: is the tracker launch still wanted
  trackerRoundOf: (sessionId) => trackerEngine.roundOfSession(sessionId), // the handler of a round, from the tracker's own launch row (outlives the task list's record)
  trackerMantaTurn: (messageId) => trackerEngine.mantaTurn(messageId), // a lead's turn that answers the tracker's own question to Manta
  checkupSummaries,
  asksOffered: (sid) => asks.offeredTo(sid), // the ask record is built further down; a lead brief is asked long after boot
  askLineRole: async (sid) => (sideChatsRef ? sideChatsRef.lineTool.roleOf(sid) : null),
  isAskWorkSession: (sid) => !!sideChatsRef?.work.sideChatOf(sid),
  topicsLead: {
    projectChatOf: async (sid) => (topicsLeadRef.current ? topicsLeadRef.current.projectChatOf(sid) : null),
    liveChatOf: async (slug) => (topicsLeadRef.current ? topicsLeadRef.current.liveChatOf(slug) : undefined), // routines and Conversation: the project's chat; undefined = not built yet
    topicInChat,
  }, // topics lead (phase 3c)
  projectOverview: readProjectBriefing,
  requestDelivery: requestDeliveryBridge,
  successorOf: (sid) => handoffEngine.successorOf(sid), // a conversation continued after a handoff is one entry in its agent's list
  chainOf: (sid) => handoffEngine.chainOf(sid), // … and deleting it deletes every part of the chain
  projectSummaries: {
    viewAll: async () => (projectSummariesWriter ? projectSummariesWriter.viewAll() : {}),
    refresh: async (slug) => (projectSummariesWriter ? projectSummariesWriter.refresh(slug) : { ok: false, error: "The summaries are still starting up — try again in a moment." }),
  },
  trials: agentTrials,
  research: researchEngine,
  researchSources, // the base block of every compiled prompt: the sources, the search-first rule, the library rules
  library: researchLibrary, // the Architect's fit check is checked against the entries it names
  editConfig: (edits) => editOpencodeConfig(edits),
  reload: () => reloadOpencodeConfig(),
  oc,
  resolveCheckModel, // the independent script / change checks run on a model the router picks from the user's approved ones
  delegate: delegateEngine,
  tmux,
  // the registry exists only once the knowledge layer has opened its store: read it at call time
  registry: {
    identify: async (directory) => (await knowledgeEngine.registry?.identify(directory)) ?? null,
    // the registry's projects, for a seat's project name and the "Add a seat" list
    list: async () => (await knowledgeEngine.registry?.list?.()) ?? [],
    // agent chat tasks: one project by id (its folders), and a READ-ONLY "which project is this folder?" that never registers anything
    get: async (slug) => (await knowledgeEngine.registry?.get?.(slug)) ?? null,
    lookup: async (directory) => (await knowledgeEngine.registry?.lookup?.(directory)) ?? null,
    // project_remove: takes one project out of the list (nothing else); throws when the registry isn't open yet, so the refusal is never "no such project"
    remove: async (slug) => {
      const r = knowledgeEngine.registry;
      if (!r) throw new Error("the project registry isn't open yet");
      return r.remove(slug);
    },
    // the removed projects' ids: the tracker stops sorting and launching for them (a registry that isn't open has removed none)
    removedSlugs: async () => (await knowledgeEngine.registry?.removedSlugs?.()) ?? [],
  },
  taskQuestions,
  onReviewed: (jobIds) => withQuestionContext((c) => c.settleReviews(jobIds)), // the user marked finished tasks Done: their decisions are answered (work modes W5b)
  routines: routinesEngine, // the monthly refresh routines (agent screens §5.4)
  // Fleet → Projects (§13.2): the enabled routines and scheduled tasks, each with its folder — a scheduled task's is its chat's (the cached session→directory lookup)
  scheduledWork: async () => {
    const work = await routinesEngine.scheduledWork();
    return { routines: work.routines, followups: work.followups.map((f) => ({ ...f, directory: oc.cachedSessionDirectory(f.sessionID) || f.directory })) };
  },
  // a seat's memory scope follows its project's sharing mode (read at call time; unknown → private)
  sharingOf: async (slug) => (await knowledgeEngine.settings?.effective?.(slug))?.sharing ?? "private",
  // knowledge pages of a project (a count only): one indexed query, no page text; the engine gives up after 500 ms
  countProjectPages: async (slug) => {
    const db = knowledgeEngine.state?.db;
    if (!db) return null;
    return Number(db.prepare("SELECT COUNT(*) AS n FROM page_meta WHERE area = 'project' AND slug = ?").get(slug)?.n ?? 0);
  },
  onFleetChanged: () => bus.publish({ kind: "agentFleet", payload: {} }),
  // Fleet rows are working sessions (spec 2026-11-28-fleet-redesign §5b): the box's session tree and each session's status ...
  fleetSessions: () => {
    const statuses = sessionStatus.windowStatusMap();
    return { projects: syncState.snapshot().projects ?? [], statusOf: (sid) => statuses[sid] ?? {} };
  },
  // ... and the one line each row shows: the session's latest progress report, else its in-progress to-do, else its last short assistant line
  sessionLines: createSessionLines({
    readReports: () => listProgress(),
    todosOf: (sid) => streamInterp.getState(sid)?.todos ?? null,
    // every row's last words in one read of opencode's database, never one request per row (#455); the request is only for a
    // session that database doesn't have (a task machine's) or when it can't be read
    readLastLines: async (ids) => (await knowledgeRunDbTask("sessionLastLines", { ids }, { timeoutMs: 5_000, lane: "user" })).lines,
    lastAssistantOf: async (sid, { signal }) => summarizeTranscript(await oc.listMessages(sid, { limit: 6, signal })).lastAssistant ?? "",
  }),
  delegateView,
  // Phase 2 (the lead): "is this chat led?" must never read an unreadable store as "no" — the reader THROWS instead.
  // A job's session is led only once the job has ended; a live job's is answered from the delegate's in-memory index
  jobSessionState: (sid, opts) => delegateEngine.jobSessionState(sid, opts),
  // the chat windows' session records, all in one read of opencode's own database (a worker thread, a 5 s budget) instead of one opencode request per window
  readSessionRecords: (ids, opts) => knowledgeRunDbTask("sessionsById", { ids, withTitle: opts?.title === true }, { timeoutMs: 5_000, lane: "user" }),
  // the agents' conversation lists: every agent home's sessions in one read of the same database (the HTTP listing, one per agent, is the fallback)
  readSessionsInDirectories: async (dirs, opts) => (await knowledgeRunDbTask("sessionsInDirectories", { dirs, topLevelOnly: opts?.topLevelOnly === true }, { timeoutMs: 5_000, lane: "user" })).sessions,
  // the open questions and permission requests, from the event stream (reconciled with opencode once a minute and at every (re)connect)
  pendingAsks,
  configGet: () => local.configGet(), // the box trust setting for a handoff is read here, never from the request
  // Phase 3: every autonomy decision reads the user's settings strictly from disk; an unreadable file throws and refuses
  autonomyPolicy,
  syncState,
  // Phase 4 (Manta creates and edits agents): a pinned model must be one the user approved for subagents (the check
  // delegate applies to an explicit model); an unreadable catalogue throws so the change is refused, never guessed
  listApprovedModels: async () => {
    let failed = null;
    const approved = await oc.listRoutableModels("sub", await local.configGet(), async () => {
      try {
        return await oc.listModels({}, { strict: true });
      } catch (e) {
        failed = e;
        throw e;
      }
    });
    if (failed) throw failed;
    return approved.map((m) => `${m.providerID}/${m.id}`);
  },
  pendingModel: (slug, key) => namedModels.forAgent(slug, key),
  listModelEfforts: async (key) => {
    const found = (await oc.listModels({}, { strict: true })).find((m) => `${m.providerID}/${m.id}` === key);
    return found ? (found.variants ?? []).map((v) => v.id) : null;
  },
  publish: (payload) => {
    bus.publish({ kind: "agentChange", payload });
    bus.publish({ kind: "agentFleet", payload: {} });
  },
});
// a queued launch (a chat's handoff that found the box full) gets its autonomy / ownership checks back from the agents engine when it starts
delegateEngine.setQueueRestorer(agentsEngine.restoreQueuedInput);
agentsEngineRef.current = agentsEngine;
// Routines that point at a folder no project owns (Manta's own folder, mostly) are listed once in the user's Manta conversation (src/server/routineFolderNotice.mjs).
const FOLDER_NOTICE_PATH = statePath("routines-folder-notice.json");
startFolderNotice(
  createFolderNotice({
    find: async () => {
      if (!knowledgeEngine.registry) throw new Error("the project registry isn't ready yet");
      return routinesEngine.routinesWithoutProjectFolder();
    },
    load: async () => readJsonSync(FOLDER_NOTICE_PATH, null),
    save: (state) => writeJsonAtomic(FOLDER_NOTICE_PATH, JSON.stringify(state)),
    post: async ({ text, messageId }) => {
      const conversation = await agentsEngine.leadConversation();
      if (!conversation?.sessionId) return { posted: false };
      await handoffEngine.admitPrompt({ sessionId: conversation.sessionId, text, messageID: messageId, delivery: "queue", origin: "routine" });
      return { posted: true };
    },
  }),
);
// The user's own Freestyle key (ownFreestyleKey.mjs): the secret `MANTA_FREESTYLE_KEY` turns task machines on, and Manta says in its
// own chat what became of it. No key: no file and no timer.
const WORKERS_FILE = statePath("workers.json");
const ownFreestyleKey = createOwnFreestyleKey({
  loadSecrets: loadSecretsStrict,
  keyFile: workers.keyCopy,
  stateFile: statePath("freestyle-notices.json"),
  machinesFile: statePath("coordinator-machines.json"),
  settings: workers.settings,
  publicUrl: machineAddress,
  checkKey,
  records: () => loadDelegateJobsShared(),
  limitsNote: `\n\nFor later, not for this reply: if the user asks to change the limits (5 machines at once, $5 a day), you may do it in ${WORKERS_FILE}. If that file exists, change only maxMachines or dailyUsd in it and never replace the file. If it doesn't, write it as ${JSON.stringify(OWN_ACCOUNT)} with that value changed. They can also set both in Settings → Servers.`,
  post: async (text, id) => {
    const sid = (await agentsEngine.leadConversation())?.sessionId;
    if (!sid) return false;
    const posted = await handoffEngine.admitSynthetic(sid, { id, text, description: "Freestyle", metadata: { source: "freestyle" }, delivery: "queue", resume: true });
    void chatSupervisor?.noteArrival(posted?.deliveredTo ?? sid, "result");
    return true;
  },
});
// at start and at every change of a secret; a message that can't be posted yet waits for the module's own next pass
void ownFreestyleKey.sync();
bus.subscribe((evt) => evt?.kind === "secrets.updated" && void ownFreestyleKey.sync());
// topics lead (phase 3c): Manta's four topic tools and the per-reply topic line (src/server/topics/leadRoutes.mjs)
const topicsLeadRoutes = createTopicsLeadRoutes({
  engine: () => topicsLeadRef.current,
  bind: (body, tool) => agentsEngine.bindTopicCall(body, tool),
  listMessages: (sid, opts) => oc.listMessages(sid, opts),
});
// then, once the built-ins are installed, the Architect's own research sources move into the box-wide list (idempotent, never fatal)
void agentsEngine
  .init()
  .catch((e) => console.error("[agents] boot install/sync failed:", e?.message ?? e))
  .then(() => researchSources.migrate());
// Fleet → Projects overview (docs/superpowers/specs/2026-11-29-fleet-projects-overview.md §13): one cheap model call per busy project (and per
// Quiet project with scheduled work) writes its title, short summary, More details and the phrases of its running tasks, at most every
// 15 minutes and only when something changed. The page never waits on it.
let agentNames = new Map();
let summarySessionLookup = null;
// The heavy agent reads (Needs-you, `agents:conversations` per `lines`, `agents:tasks`) are single-flight: ONE computation at a time and per 3 s window, shared by every
// caller; a hint marks the running read stale and costs at most one trailing read (src/server/work/needsMemo.mjs). Needs-you is shared by the RPC, the project
// summaries and the status reads' per-project counts; Home waits for it, so it is read in the people's lane to opencode (inPeopleLane).
const agentReads = createReadMemos();
const needsYouMemo = { get: () => agentReads.get("agents:needs-you", inPeopleLane(() => agentsEngine.needsYou())) };
bus.subscribe((evt) => agentReads.observe(evt));
projectSummariesWriter = createProjectSummaries({
  store: createSummaryStore({ path: join(statePath("agents"), ".project-summaries.json") }),
  readTasks: async () => {
    // the writer's code is synchronous about names: refresh them before every pass (read beside the tasks, not before them)
    const [tasks] = await Promise.all([
      agentsEngine.fleetTasks({ waitInFull: true }), // a summary is never written from rows with a missing project (#422)
      agentsEngine
        .scan()
        .then((scanned) => {
          agentNames = new Map(scanned.entries.map((e) => [e.slug, e.info?.name || e.slug]));
        })
        .catch((e) => console.warn("[project-summaries] couldn't read the team:", e?.message ?? e)),
    ]);
    return tasks;
  },
  readNeeds: async () => {
    const shared = await needsYouMemo.get();
    return shared.projectsMissing ? agentsEngine.needsYou({ waitInFull: true }) : shared; // as above
  },
  agentName: (slug) => agentNames.get(slug) || (slug === "manta" ? "Manta" : slug),
  recentEnded: (slug) => agentsEngine.projectRecentEnded(slug),
  recentEndedAll: () => agentsEngine.recentEndedAll(),
  // the enabled routines and scheduled tasks of every project, read once per pass (housekeeping routines never in it)
  readScheduled: () => agentsEngine.scheduledByProject(),
  checklistOf: (row) => (row.sessionId ? (normalizeChecklist(streamInterp.getState(row.sessionId)?.todos) ?? []) : []).map((c) => ({ text: c.text, done: c.status === "completed" })),
  // the knowledge layer's own `## Briefing` of the project, when it has opened its store
  readOverview: readProjectBriefing,
  resolveWriter: (sessionId, opts) => summaryModel.resolveCheapWriter(sessionId, opts),
  // strict: a refusal throws, so a failed write records the model's own reason (and can fall back to the session's model)
  generate: ({ instruction, model }) => oc.generateTextStrict({ instruction, model }),
  // what happened in every project over the last 14 days (relevance spec 2026-11-30): the tasks, routine runs, the owner's own messages and scheduled
  // prompts — one pass, from the box's own records; titles, times and ids only
  projectActivity: createProjectActivity({
    promptRows: (since) => promptOrigins.activitySince(since), // the 14-day window by time (events and stamps each bounded), not the newest N of the whole box
    jobEvents: (since) => agentsEngine.projectJobEvents(since),
    routineRuns: (since) => routinesEngine.recentRuns(since),
    sessionInfo: (sid) => {
      // one lookup table per second of reads: the tree walk is cheap but a pass asks about hundreds of sessions
      const t = Date.now();
      if (!summarySessionLookup || t - summarySessionLookup.at > 1000) summarySessionLookup = { at: t, find: buildSessionLookup(syncState.snapshot().projects ?? [], (id) => oc.cachedSessionDirectory(id) || "") };
      return summarySessionLookup.find(sid);
    },
    // READ-ONLY lookup: a chat in some folder never registers a project just because a summary was written
    projectOfDirectory: (dir) => agentsEngine.lookupProject(dir),
  }),
  // the owner's own message, read when a summary is written: first text part only, cleaned (≤ 140 characters, no pasted text, no secrets, no paths or
  // addresses); only for a message the box recorded as the owner's own. Never stored.
  userExcerpt: createUserExcerptReader({
    getMessage: (sessionId, messageId) => oc.getMessage(sessionId, messageId),
    isUserAuthored: createKnowledgeIsUserAuthored(promptOrigins),
    scan: (text) => trialScanner.scan(text),
  }),
  publish: () => bus.publish({ kind: "agentFleet", payload: {} }),
});
// the Fleet hint, a routine changing or finishing a run, a scheduled task changing: all one 30 s debounce (§13.4)
bus.subscribe((evt) => {
  if (shouldObserve(evt)) projectSummariesWriter.observe();
});
projectSummariesWriter.start();
architectJobEndedSink = async (job) => {
  // the round is over (finished, failed or stopped): its trial cases that are still queued or running are aborted and cleaned up
  await agentTrials.abortForJob(job.id).catch((e) => console.warn("[agent-trials] abort at the end of a round failed:", e?.message ?? e));
  await agentsEngine.reconcile(); // release first: the Outcome lines describe the records as released
  return { outcome: await agentsEngine.outcomeLinesForJob(job) };
};
architectJobPausedSink = async (job) => {
  await agentTrials.abortForJob(job.id).catch((e) => console.warn("[agent-trials] abort at the pause of a round failed:", e?.message ?? e));
};
// Architect v2 Stage 3 (src/server/agentLearning.mjs): what a finished agent task taught the agent. Each ended task is read 30 minutes later
// (the user's messages in it, their next message in the chat, their answers, what they undid, what they committed), by ONE cheap model call
// of the shared background budget; the facts are checked and every rule is a change record. Nothing here ever asks the user anything.
const agentLearning = createAgentLearning({
  agents: agentsEngine,
  canLearn: async (slug) => (await agentsEngine.scan()).entries.some((e) => e.slug === slug && !e.info.error && e.info.role !== "lead"),
  agentName: async (slug) => (await agentsEngine.scan()).entries.find((e) => e.slug === slug)?.info.name || slug,
  listJobs: () => delegateEngine.loadRecordsStrict(),
  listMessages: (sid, opts) => oc.listMessages(sid, opts),
  isUserAuthored: createKnowledgeIsUserAuthored(promptOrigins),
  questionsOf: (root) => agentsEngine.questionsForRoot(root),
  changesOf: (root) => agentsEngine.changesForRoot(root),
  userCommits: createUserCommitReader({ gitRun: (args) => gitRun(args) }),
  // the same lookup the engine uses to give a task its project's rules (security review L3)
  projectOf: (directory) => agentsEngine.learnedProjectOf(directory),
  ask: async (prompt) => {
    const r = await knowledgeRunner({ taskClass: "agent-learning", context: [{ priority: 10, text: prompt }], directory: "~" });
    const model = typeof r?.model === "string" ? r.model : r?.model?.providerID && r?.model?.modelID ? `${r.model.providerID}/${r.model.modelID}` : null;
    return r && r.ok !== false ? { ok: true, text: String(r.text ?? ""), model } : { ok: false, code: String(r?.code ?? "run-failed") };
  },
  // every rule is checked by another model, with no tools, against the user's words alone; anything but "clean" stores nothing
  checkRule: ({ quote, rule, learnerModel }) => checkLearnedRule({ run: oc.runSynchronousSession, resolveModel: resolveCheckModel, directory: homedir(), learnerModel, quote, rule }),
  redact: async (text) => {
    const r = await trialScanner.redact(String(text ?? ""));
    return r.unavailable ? null : r.text;
  },
  store: createLearningStore({ path: statePath("agent-learning.json") }),
});
agentLearningSink = (job) => agentLearning.noteEnded(job);
startPoller(() => agentLearning.runDue(), { intervalMs: 60_000, label: "agent-learning", immediate: false });
// leftovers of a crashed trial (a session, a copy of a project, a block) are cleaned at boot; results are kept 30 days
void agentTrials.recover().catch((e) => console.error("[agent-trials] boot cleanup failed:", e?.message ?? e));
startPoller(() => agentTrials.sweep(), { intervalMs: 60 * 60_000, label: "agent-trials-sweep", immediate: false });
// agents' scratch folder (/tmp/opencode): top-level entries with nothing touched inside for 24 h are deleted; first pass an hour after boot
const scratchRetention = createScratchRetention();
startPoller(() => scratchRetention.sweep(), { intervalMs: 60 * 60_000, label: "agent-scratch-retention", immediate: false });
// held proposals whose round ended while nobody was looking (a stop, a crash, a restart) are released every minute; the
// research store drops what is older than 30 days or over its cap every five
startPoller(() => agentsEngine.reconcile(), { intervalMs: 60_000, label: "agents-reconcile", immediate: false });
startPoller(() => researchEngine.sweep(), { intervalMs: 5 * 60_000, label: "research-sweep", immediate: false, skip: backoffWhileOcQueued("research-sweep") });
// what each task relied on (the side panel's list) is kept 30 days
startPoller(() => researchLibrary.sweepUsed(), { intervalMs: 5 * 60_000, label: "research-used-sweep", immediate: false, skip: backoffWhileOcQueued("research-used-sweep") });

// Issue #1684: the live Claude Code version claim — manta-claude-max re-reads
// this file per request, so a CLI update never needs an opencode restart.
const claudeCliVersionSync = createClaudeCliVersionSync();
// The box keeps Claude Code current by itself; its update row only shows after repeated failures.
const cliDetector = createCliDetector({
  onDetect: (targets) => void claudeCliVersionSync.record(targets.find((t) => t.id === "claude")?.current),
});
const claudeAutoUpdate = createClaudeAutoUpdate({ detector: cliDetector, record: claudeCliVersionSync.record });
startPoller(() => claudeAutoUpdate.tick(), { intervalMs: CLAUDE_AUTO_UPDATE_TICK_MS, label: "claude-auto-update", immediate: false });
const requestHint = () => fleetHint.observe({ kind: "progress.updated" });
requestsEngine = createRequestsEngine({
  store: createRequestStore({ onCommit: requestHint }), oc, origins: promptOrigins,
  // Every ordinary conversation is tracked from its first human message; its project is the registered project of the
  // session's own folder, read here on the box.
  resolveScope: createScopeResolver({
    conversationKind: (sid) => agentsEngine.conversationKind(sid),
    readSession: (sid) => oc.readSession(sid),
    identify: async (directory) => {
      await openedRegistry();
      return knowledgeEngine.registry?.identify(directory) ?? null;
    },
  }),
  classifySession: (sid) => agentsEngine.classifySession(sid),
  resolveWriter: (sid) => summaryModel.resolveCheapWriter(sid),
  generate: ({ instruction, model, signal }) => oc.generateTextStrict({ instruction, model: { providerID: model.providerID, modelID: model.modelID }, signal }),
  // The projects an ask may concern, labelled by the same per-message attribution call (slug, name, the Fleet summary's title).
  listProjects: async () => {
    const registry = await openedRegistry();
    const [projects, summaries] = await Promise.all([registry?.list?.() ?? [], projectSummariesWriter?.viewAll().catch(() => ({})) ?? {}]);
    return (projects ?? []).map((p) => ({ slug: p.slug, name: p.displayName || p.name || p.slug, brief: summaries?.[p.slug]?.title ?? "" }));
  },
  hint: requestHint,
});
oc.setRequestObserver(requestsEngine);
questionContext = createQuestionContext({ handle: requestsEngine.store.trackerHandle() }); // the context text's raise and settle sites of tasks', chats' and finished tasks' questions (work modes W5b)
for (const apply of earlyContext.splice(0)) apply(questionContext);
requestDeliveryRegistration = registerRequestDelivery({
  core: requestsEngine, oc, delegate: delegateEngine, agents: agentsEngine, configGet: () => local.configGet(),
  repositoryOf: (directory) => knowledgeEngine.registry.lookup(directory), hint: requestHint,
  topicInChat,
  requireModel: (input) => modelChoice.requireModel(input),
});
// Once at boot (later passes run with the reconcile poller).
void requestDeliveryRegistration.maintain();
const requestsRoute = createRequestsRoute({ service: requestsEngine, readJsonBody: (req) => readJsonBody(req), respondJson });
// One record per thing the user asks for (src/server/asks), off unless `asks.trialProjects` names a project.
const asks = createAsksEngine({
  handle: requestsEngine.store.trackerHandle(), configGet: () => local.configGet(),
  facts: createSessionFacts({ classifySession: (sid) => agentsEngine.classifySession(sid), projectScope: (sid) => agentsEngine.projectScope(sid) }),
  listMessages: (sid, opts) => oc.listMessages(sid, opts), timeline: (sid, opts) => oc.listRawTimeline(sid, opts),
  userStarted: createUserStarted({ promptOrigins, correlator: commandCorrelator }), commandOf: (id) => commandCorrelator.originOf(id),
  thread: (sid) => handoffEngine.thread(sid), runs: () => delegateEngine.loadRecordsStrict(), card: (id) => taskQuestions.get(id),
});
asksRef = asks;
void asks.start().catch((e) => console.warn("[asks] couldn't note when the trial projects were turned on:", e?.message ?? e));
const asksRoute = createAsksRoute({ engine: asks, lineNote: (sid) => sideChatsRef?.lineTool.noteFor(sid), readJsonBody: (req) => readJsonBody(req), respondJson });
// Side chats (src/server/asks), off unless `asks.lineProjects` names a project.
const conversationWork = createConversationWork({
  listRunningShells: (a) => oc.listRunningShells(a), readSession: (sid) => oc.readSession(sid), readLastTurnEnd: (sid) => oc.readLastTurnEnd(sid),
  chainOf: (sid) => handoffEngine.chainOf(sid), subagentRunning: (ids, active) => sessionStatus.subagentRunning(ids, active),
});
const sideChats = createSideChats({
  conversationWork,
  handle: requestsEngine.store.trackerHandle(), asks, oc, handoff: handoffEngine, delegate: delegateEngine, agents: agentsEngine,
  // read strictly: an unreadable question store must fail the list, not look like "no question"
  promptOrigins, correlator: commandCorrelator, card: strictCard(taskQuestions), answerRecommended: (id, messageID) => taskQuestions.answerRecommended(id, messageID), itemWaits: () => trackerEngine.fleetView({ only: "waits" }).waits, runningSessions: () => sessionStatus.runningSessionIds(),
  publish: BUS_PUBLISH_DEPS.publish, subscribe: (listener) => bus.subscribe(listener), readJsonBody: (req) => readJsonBody(req), respondJson,
  openCards: () => taskQuestions.listOpen({ strict: true }), hidden: (sid) => !!trackerEngine.projectOfTrackerSession(sid),
  landed: agentsEngine.trackerHost.landed, rules: (project) => checkerRulesFor(project), // (built below; asked long after boot)
});
sideChatsRef = sideChats;
oc.setAskReader(sideChats.reader);
void sideChats.reader.start(); // (catches and logs its own failures)
startPoller(() => sideChats.work.sweep().then(() => sideChats.checker.tick()), { intervalMs: 60_000, label: "asks-sweep", skip: backoffWhileOcQueued("asks-sweep") });
// Consolidated work, phase 2: the topic planner. It reads (tmux, the stores, the history database in the db worker) and PLANS: it applies nothing,
// posts nothing and writes only its own store (`topics/state.sqlite`) and report. First plan two minutes after boot; the 60 s sweep carries an
// unfinished run on. The migration is applied ONCE: after that the planner starts no run (no daily re-plan, no model spend).
// A registered folder that holds other registered projects (`/home/dev/projects`) is a workspace root, not a project: the planner and the first-send rule share this one answer.
const topicContainers = createContainerCheck({ list: async () => (await (await openedRegistry())?.list?.()) ?? [] });
const topicsEngine = createTopicsEngine({
  containers: () => topicContainers.slugs(),
  projects: () => syncState.snapshot().projects ?? [],
  loadJobs: async () => (await delegateEngine.loadRecordsStrict()) ?? [],
  openDecision: async () => (agentsEngineRef.current ? agentsEngineRef.current.openDecisionTest() : (job) => isOpenDecision(job, new Set())),
  runSessionIds: () => routinesEngine.runSessionIds(),
  loadScheduleJobs: () => loadScheduleJobs(),
  registry: { lookup: async (directory) => (await openedRegistry())?.lookup(directory) ?? null },
  promptOrigins,
  commandOf: (id) => commandCorrelator.originOf(id),
  handoff: { chainOf: (sid) => handoffEngine.chainOf(sid), successorOf: (sid) => handoffEngine.successorOf(sid) },
  agentHomes: async () => (agentsEngineRef.current ? agentsEngineRef.current.agentHomeRoots() : null),
  windowStatus: () => sessionStatus.windowStatusMap(),
  runDbTask: knowledgeRunDbTask,
  summaryModel,
  oc,
  backgroundBudget,
  // topics (phase 3a): the live engine's own readers and writers
  projectOfSession: (sid) =>
    projectChatCandidate(sid, {
      roots: () => (syncState.snapshot().projects ?? []).flatMap((p) => p.tree ?? []),
      isRoutineRun: (id) => routinesEngine.isRunSession(id),
      projectOfTrackerSession: (id) => trackerEngine.projectOfTrackerSession(id),
      agentHomes: async () => (agentsEngineRef.current ? agentsEngineRef.current.agentHomeRoots() : null),
      directoryOf: async (id) => {
        const read = await oc.readSession(id);
        return read.state === "found" ? (read.session?.directory ?? null) : null;
      },
      projectOfFolder: async (directory) => (await openedRegistry())?.lookup(directory) ?? null,
      check: topicContainers,
    }),
  // a side chat (a line's working conversation) is never a project's chat
  lineOf: (sid) => sideChats.work.sideChatOf(sid),
  projectOfMain: async (sid) => {
    const read = await oc.readSession(sid);
    if (read.state !== "found") return read.state === "missing" ? null : undefined;
    const registry = await openedRegistry();
    if (!registry) return undefined;
    return (await registry.lookup(read.session?.directory))?.slug ?? null;
  },
  // the sidebar's and the Conversation tab's facts are read again now rather than at their next minute
  onMainChanged: async () => {
    await sessionStatus.refreshRoleFacts();
    await syncState.refreshNow();
  },
  projectName: async (slug) => {
    const p = await (await openedRegistry())?.get?.(slug);
    return p?.displayName || p?.name || null;
  },
  sessionTitle: (sid) => {
    for (const p of syncState.snapshot().projects ?? []) for (const n of p.tree ?? []) if (n.sessionId === sid) return n.title || null;
    return null;
  },
  isUserMessage: async (sid, mid) => {
    const m = await oc.getMessage(sid, mid);
    return m ? m.info?.role === "user" : true; // a message that can't be read is not refused here: the move only writes a membership row
  },
  // an outcome card goes through the handoff admission seam like a task's result: a replaced or fenced conversation is resolved, never written to raw
  postSynthetic: (sid, body) => handoffEngine.admitSynthetic(sid, body),
  forgePulls: createForgePulls({ resolveRepoTarget: forgeResolveRepoTarget, remoteOf: (cwd) => local.gitRemoteOrigin(cwd) }),
  sourceMessageOfChild: (childSessionId) => topicSourceMessageOfChild(childSessionId),
  requestTitleOfChild: (childSessionId) => topicRequestTitleOfChild(childSessionId),
  requestTitleOfMessage: (messageId) => topicRequestTitleOfMessage(messageId),
  jobsOnItem: (ref) => trackerEngine.jobsOnItem(ref), // the tracker engine is built further down; the floor asks long after boot
  publish: (evt) => bus.publish(evt),
});
// topics (phase 3a): `topicsEngine.live` is the engine the contract names (`lead`, `projectChatOf`, `topicOfMessage`, `topicBrief`, `ensureTopicForWork`, `addHold`, …):
// it is assigned to `topicsLeadRef.current` on the next line (phase 3c), phase 4a takes its optional deps from it.
topicsEngineRef.current = topicsEngine;
topicsLeadRef.current = topicsEngine.live; // topics lead (phase 3c): Manta's four topic tools and the per-reply topic line read and write through the real engine
void topicsEngine.live.repairMainChats(); // a box whose project chat moved to a side chat: put back now; the sweep tries again (it catches and logs)
// (both start at once: the topic hook takes the order the person sent in before anything is awaited)
oc.setTopicSendHook((fact) => Promise.all([
  topicsEngine.live.beforeSend(fact),
  asks.cardAnswer(fact).catch((e) => console.warn("[asks] couldn't record a card answer:", e?.message ?? e)),
]));
bus.subscribe((evt) => topicsEngine.live.noteLiveChange(evt));
topicsEngine.start();
startPoller(() => topicsEngine.sweep(), { intervalMs: 60_000, label: "topics-sweep", immediate: false });
process.once("exit", () => topicsEngine.stop());

// The work-item tracker (src/server/tracker; spec 2026-12-07-work-item-tracker): items, labels and the launch queue live in the request store's file.
// The agents engine says who is calling and launches a handler; the sorter and chaser are one budgeted model call per project each.
const trackerHost = agentsEngine.trackerHost;
const trackerAsk = makeTrackerAsk(knowledgeRunner);
// the project's written rules for agents, as the settle check reads them (spec 2026-12-15 §5.3 line 6): see projectRules.mjs
const rulesSources = {
  folderOf: (project) => trackerHost.folderOf(project), // throws when the project's folder can't be established: its rules are then unknown, not absent
  readBrief: async (project) => {
    if (!knowledgeEngine.store) throw new Error("the knowledge store isn't available, so Manta's brief for the project can't be read"); // (a missing page is "no brief"; no store is unknown)
    return readProjectBriefing(project);
  },
};
const projectRulesFor = createProjectRules(rulesSources);
// the line checker reads further in: a delivery rule often sits past the settle check's cut
const checkerRulesFor = createProjectRules({ ...rulesSources, max: CHECKER_RULES_MAX });
// the per-project version of the work-modes reads: every writer names the projects it touched; `work.changed {projects, version}` goes out coalesced (src/server/work/versions.mjs)
const workVersions = createWorkVersions({ publish: BUS_PUBLISH_DEPS.publish });
const trackerEngine = createTrackerEngine({
  linkAsk,
  requestStore: requestsEngine.store,
  setup: createSetupReader(), // the box's tracker setup (~/.manta/agents/.tracker.json): what the labels the agents declare may be followed by, and the link rules
  hasSeat: trackerHost.hasSeat,
  capabilities: trackerHost.capabilities,
  instructionsFor: trackerHost.instructionsFor,
  launch: trackerHost.launch,
  slotFree: () => delegateEngine.trackerSlotFree(),
  // one hidden, internal conversation per project: the parent of every task the dispatcher starts (never led, never tracked as a request)
  ensureTrackerSession: async (project, existing) => {
    if (existing) {
      const rs = await oc.readSession(existing);
      if (rs?.state === "found") return existing;
      if (rs?.state !== "missing") throw new Error("couldn't read the tracker conversation");
    }
    const created = await oc.createSession({ directory: await trackerHost.folderOf(project), title: "Tracker", metadata: withInternalMarker({ manta: { tracker: project } }) });
    if (!created?.id) throw new Error("opencode created no tracker conversation");
    return created.id;
  },
  jobById: async (id) => ((await delegateEngine.loadRecordsStrict()) ?? []).find((j) => j.id === id) ?? null,
  // the tasks live now (running, or queued for a slot): a queued launch of an item a chat handed to one of them does not start beside it
  runningJobs: async () => liveJobIds(await delegateEngine.loadRecordsStrict()),
  ask: (prompt, opts) => trackerAsk(prompt, opts),
  // (with recovery on, the recovery engine answers: the tracker's retry is a fresh session, behind the same guard as its own)
  mayRepeat: async (a) => (await recoveryLater)?.mayRepeat(a) ?? (await repeatGateLater).mayRepeat(a),
  recoveryOwnsFailures: FAILURE_RECOVERY,
  // (with recovery on, a refused task is not the tracker's to retry: its retry must first choose the account)
  isInfrastructureEnd: (job) => !(FAILURE_RECOVERY && job.failure?.type === "provider.content-filter") && (retryableEnd(job) || cutOffEnd(job)), // a failed end a retry may help (tracker/engine.mjs), plus a run the box cut off
  // a plan at its limit with a known reset time is waited for, never launched into (and the project's lead chat is told once); no model is ever swapped
  limitOfJob: (job) => providerLimits.limitOfJob(job),
  limitForHandler: async (slug, { provider } = {}) => {
    const model = await trackerHost.modelOf(slug);
    const limit = model ? providerLimits.limitOfModel(model) : provider ? providerLimits.limitOf(provider) : { limited: false };
    return limit.limited ? limit : Number.isFinite(limit.roomAt) ? { limited: false, roomAt: limit.roomAt } : null;
  },
  // the check Fleet uses for a task's branch (squash merges included); the user's own setting for merging decides what work only Manta handles does
  landed: trackerHost.landed,
  openQuestions: () => taskQuestions.openCardRefs(), // a task's item stays open while a question card about it does
  mantaDecision: trackerHost.mantaDecision,
  autonomyPolicy: trackerHost.autonomyPolicy, // the sorter and chaser are told what the user lets agents do; the settle check applies it
  settleChecks: true, // a question about to reach the user is first looked at by the settle check
  rulesFor: projectRulesFor, // the settle check reads the project's own written rules (an agent never releases, …) before settling an action outside the tracker
  seedSeats: trackerHost.seedSeats, // a project's first item seats the setup's default handlers there (never one the user removed)
  postToManta: trackerHost.postToManta, // a label only Manta handles, when the user's settings let it act: asked in the project's own chat
  hasFolder: trackerHost.hasFolder,
  folderOf: trackerHost.folderOf, // an inline answer to a step only Manta handles needs a folder to post in
  projectChoices: trackerHost.projectChoices, // the projects a "which project?" question offers
  removedProjects: trackerHost.removedProjects, // projects taken off the list: nothing is sorted, chased or launched for them
  // a handler isn't finished while its session works; one that ends idle without naming what comes next is asked once; the hold carries its last message
  sessionWorking: trackerHost.sessionWorking,
  nudge: trackerHost.nudge,
  nudgeState: trackerHost.nudgeState,
  lastReport: trackerHost.lastReport,
  // an agent-only task's real usage is booked on the background budget (work a person is behind follows ordinary admission and is not)
  chargeBackground: (job) => backgroundBudget.record({ workType: "tracker-task", model: job.launch?.model ?? null, usage: job.jobProgress?.usage?.tokens, ...(typeof job.jobProgress?.usage?.costUsd === "number" ? { usd: job.jobProgress.usage.costUsd } : {}), inLedger: true }),
  onChange: (info) => { requestHint(); agentReads.invalidate(); decisionWatch?.poke(); void taskQuestions.clearObsolete().catch((e) => console.warn("[task-questions] clearing obsolete cards failed:", e?.message ?? e)); if (info?.unknown) workVersions.touch([]); else if (info?.projects?.length) workVersions.touch(info.projects); }, // (a write of a table no work read shows moves no version)
  log: console,
});
// a question a session asked with the `question` tool (a chat's, a job's, a subagent's) is looked at right after it is captured; one the settings already answer is settled
settleCapturedRef.current = createCapturedSettler({
  policy: autonomyPolicy,
  rulesFor: projectRulesFor,
  askModel: (prompt) => trackerAsk(prompt, { kind: "settle" }),
  settle: (id, decision) => taskQuestions.settle(id, decision),
  noteKind: taskQuestions.noteKind,
  get: (id) => taskQuestions.get(id),
});
trackerJobEndedSink = (job) => trackerEngine.jobEnded(job);
// The check for what already went out, and the gate every automatic repeat asks (src/server/work/recovery).
repeatGateBuilt(createRepeatGate({
  loadJobs: () => delegateEngine.loadRecordsStrict(),
  readHistory: (sid) => oc.listRawTimeline(sid, { type: "assistant" }),
  listChildSessions: (sid) => oc.listChildSessions(sid),
  check: createOutsideCheck({
    redact: async (text) => {
      const r = await trialScanner.redact(text);
      return r.unavailable ? null : r.text;
    },
    ask: createCheckAsk(knowledgeRunner),
  }),
}));
// Merges go through Manta (agentMerge.mjs, the `git_merge` tool): the user's merge setting and the repository's required checks are
// applied by the box. What waits (for checks, or for the user's yes) is kept in one small file and finished here, also after a restart.
const AGENT_MERGES_PATH = statePath("agent-merges.json");
const agentMerger = createAgentMerger({
  store: {
    // a file that is there and can't be read throws (nothing is saved over it); only a missing one is empty
    read: async () => {
      try {
        return JSON.parse(await readFile(AGENT_MERGES_PATH, "utf-8"));
      } catch (e) {
        if (e?.code === "ENOENT") return null;
        throw e;
      }
    },
    write: (s) => writeJsonAtomic(AGENT_MERGES_PATH, JSON.stringify(s)),
  },
  reach: (sid) => agentsEngine.mergeReach(sid),
  projectFolder: (project) => agentsEngine.mergeProjectFolder(project),
  projectRepositories: () => agentsEngine.mergeProjectRepositories(),
  repository: (directory) => agentPublisher.repositoryAt(directory),
  policy: autonomyPolicy,
  forge: { gate: forgeMergeGate, merge: forgeMergeAt, reachable: forgeReachable, signedIn: forgeSignedIn },
  questions: { raise: (card) => taskQuestions.raise(card), withdraw: (id, why) => taskQuestions.withdraw(id, why) },
  onMerged: (merge) => sideChats.onMerged(merge),
  resultOf: (project, sha) => runItemSink?.resultOf(project, sha) ?? null,
  post: async (sid, text, id) => {
    const posted = await handoffEngine.admitSynthetic(sid, { id, text, description: "Merge", metadata: { source: "merge" }, delivery: "queue", resume: true });
    void chatSupervisor?.noteArrival(posted?.deliveredTo ?? sid, "result");
  },
});
taskQuestions.onBoxAnswer("merge", (question, reply) => agentMerger.answered(question, reply));
startPoller(() => agentMerger.tick(), { intervalMs: 30_000, label: "agent-merges" });
// Ask and Never hold in chats Manta leads (chatCommandRules.mjs), asked by the plugin before a command runs.
const chatCommandRules = createChatCommandRules({
  reach: (sid) => agentsEngine.mergeReach(sid),
  policy: autonomyPolicy,
  // the page only: this is asked before every shell command, so no project file is read and no scan starts
  projectPatterns: async (directory) => buildProjectPatterns(await projectActions.listed({ directory })),
  timeline: (sid) => oc.listRawTimeline(sid, { maxPages: 5 }),
  userStarted: createUserStarted({ promptOrigins, correlator: commandCorrelator }),
});
// `research_source` / `secret_share` (chatSettings.mjs): a change Manta makes to one research source, or a secret it shares, in a chat it
// leads; on Ask the card holds the change, and the user's yes makes it.
const chatSettings = createChatSettings({
  bind: (b, tool, opts) => agentsEngine.bindSettingsTool(b, tool, opts),
  policy: autonomyPolicy,
  sources: researchSources,
  outsideCheck: (req) => researchEngine.outsideCheck(req),
  secrets: { load: () => loadSecretsStrict(), find: (list, a) => secretAccess.find(list, a), share: (id, a) => shareSecret(id, a, BUS_PUBLISH_DEPS) },
  questions: { raise: (card) => taskQuestions.raise(card) },
  post: async (sid, text, id) => {
    // The change is already made and this is never said again, so it is kept through a switch.
    const posted = await handoffEngine.admitOwnedSynthetic(sid, { id, text, description: "Settings", metadata: { source: "settings" }, delivery: "queue", resume: true });
    void chatSupervisor?.noteArrival(posted?.deliveredTo ?? sid, "result");
  },
});
taskQuestions.onBoxAnswer("settings", (question, reply) => chatSettings.answered(question, reply));
runItemSink = createRunBinder({
  seam: trackerEngine.workSeam,
  identify: async (directory) => (await knowledgeEngine.registry?.identify?.(directory)) ?? null,
  branchOf: (directory) => currentBranch(directory),
  isDefaultBranch: (directory, branch) => isDefaultBranch(directory, branch),
  log: console,
});
// once: a row for every run the tracker already linked (a store that can't be read is tried again at the next boot)
void (async () => {
  try {
    const out = runItemSink.backfill((await delegateEngine.loadRecordsStrict()) ?? []);
    if (!out.already) console.log(`[work] backfilled ${out.rows} runs`);
  } catch (e) {
    console.warn("[work] the run backfill couldn't run; it will at the next boot:", e?.message ?? e);
  }
})();
// every failed task is recorded with its confirmed cause (src/server/work/recovery); nothing acts on the record yet
recoverySink = createRecoveryLedger({
  handle: requestsEngine.store.trackerHandle(),
  loadJobs: () => delegateEngine.loadRecordsStrict(),
  folderState: async (path) => ({ exists: existsSync(path), mounted: !(await volumeInDoubt(path, {})) }),
  usableAccounts: async (providerID) => {
    const states = await accountsService.seatStates(adapterForProviderID(providerID));
    return states?.seats.length ? states.seats.filter((s) => s.usable).length : null; // no connected seat: an API key, or not ours to tell
  },
  planLimit: (job) => planLimitOfEnd(providerLimits, job),
  processStartedAt: async () => {
    const uptime = await readServeUptimeMs({ supervisor: opencodeService.supervisor });
    return uptime === null ? null : Date.now() - uptime;
  },
});
// (with recovery on, its own pass sweeps the ledger first)
if (!FAILURE_RECOVERY) startPoller(() => recoverySink.sweep(), { intervalMs: 60_000, label: "recovery-sweep", immediate: false });
refusalsSink = createRefusals({
  handle: requestsEngine.store.trackerHandle(),
  loadJobs: () => delegateEngine.loadRecordsStrict(),
  seats: seatAssigner,
  accountChoices: () => handleAccountsRoute.keepsTaskAccounts(),
  otherModels: (job, allowed) => delegateEngine.pickOtherModel(job, (m) => allowed(m) && !providerLimits.limitOfModel(`${m.providerID}/${m.modelID}`).limited),
});
startPoller(() => refusalsSink.sweep(), { intervalMs: 60_000, label: "refusals-sweep", immediate: false });
const trackerRoute = createTrackerRoute({ engine: trackerEngine, notes: (sessionID) => trackerHost.notesFor(sessionID), bind: (op, body) => trackerHost.caller(op, body), readJsonBody: (req) => readJsonBody(req), respondJson });
// boot: settle what a restart left (a launch whose outcome is unknown, a task that ended meanwhile), arm the timer; the sweep is the backstop
void trackerEngine.start().catch((e) => console.error("[tracker] boot pass failed:", e?.message ?? e));
startPoller(() => trackerEngine.sweep(), { intervalMs: 60_000, label: "tracker-sweep", immediate: false, skip: backoffWhileOcQueued("tracker-sweep", { threshold: PRIORITY_QUEUE_THRESHOLD }) }); // (it launches the work the people are waiting for: like the delegate settle pass, it waits for a real queue)
// a project's display name (a ping's title names the project in the person's words); null when the registry doesn't know it
const projectDisplayName = async (slug) => {
  const p = await (await openedRegistry())?.get?.(slug);
  return p?.displayName || p?.name || null;
};
// the artifact record (work modes W2): written after send_file / serve_page succeed, read through the artifacts:* channels
const artifactWork = createArtifactWork({
  store: requestsEngine.store,
  getMessage: (sessionID, messageID) => oc.getMessage(sessionID, messageID),
  listMessages: (sessionID, opts) => oc.listMessages(sessionID, opts),
  isUserAuthored: createKnowledgeIsUserAuthored(promptOrigins),
  readSession: (sessionID, opts) => oc.readSession(sessionID, opts),
  ready: () => openedRegistry(),
  identify: async (directory) => {
    if (!knowledgeEngine.registry) throw new Error("the project registry isn't ready yet"); // not "no project": the backfill must ask again
    return knowledgeEngine.registry.identify(directory);
  },
  publish: BUS_PUBLISH_DEPS.publish,
  baseUrl: () => publicBaseUrl(), // a page's frame address (work/pageStore.mjs)
  // PR artifacts: the forge question for a run's branch, the user's `merge` setting (whether an open PR waits on them) and the catch-up read of recent runs.
  findOpenPull: openPullFinder(createForgePulls({ resolveRepoTarget: forgeResolveRepoTarget, remoteOf: (cwd) => local.gitRemoteOrigin(cwd) })),
  findPull: pullFinder(createForgePulls({ resolveRepoTarget: forgeResolveRepoTarget, remoteOf: (cwd) => local.gitRemoteOrigin(cwd) })), // a PR in any state: a Ready PR artifact whose PR was merged or closed leaves Ready
  mergeLevel: async () => decide("merge", await autonomyPolicy()),
  endedRuns: async (a) => runItemSink.endedRuns(a), // the run table (one indexed read), not the job store
  onArtifactChange: (project) => workVersions.touch([project]), // Ready counts are part of the status reads
  // opening a routine run's report artifact reads that run (work modes P8: the Schedules page and the run's unread mark agree)
  onArtifactSeen: readRunOnSeen((ids) => routinesEngine.markRead(ids)),
  // a page a routine run delivers is part of that run's report: it is not a second Ready item (work/deliver.mjs)
  isRoutineRun: (sessionID) => routinesEngine.isRunSession(sessionID),
  // a report or page from a task that saved a research-library entry is marked as research and shows the entry in its panel (HTML artifacts step 3, work/researchLink.mjs)
  researchOf: async ({ sessionID }) => {
    const job = newestDelegateRecordFor((await delegateEngine.loadRecordsStrict()) ?? [], sessionID);
    return job ? researchLibrary.latestSaved(delegateRootJobOf(job)) : null;
  },
  researchEntry: (a) => researchLibrary.byId(a),
  researchUsers: (a) => agentsEngine.entryUsers(a),
  contextOf: (id) => contextWork.text.read(artifactKey(id), { settled: true }), // the panel's context text: what was written, never a model call
  // an artifact newly recorded for the person that no chat hears of is news for the project's chat (it notifies nobody by itself)
  onArtifactRecorded: (recorded) => {
    const made = artifactNewsOf(recorded);
    if (!made) return;
    void news.artifactMade({ jobId: recorded.row.jobId ?? null, sessionId: recorded.sessionId ?? null }, made).then((queued) => queued && news.pass()).catch((e) => console.warn("[news] couldn't keep a file for the project's chat:", e?.message ?? e));
  },
  listFiles: () => listOutbox(),
  loadPages: () => loadPages(),
  pageUrl: (subdomain) => { const base = publicBaseUrl(); return base ? pageUrl(base, subdomain) : null; },
});
// the project status reads (work modes W3): `work:counts`, `work:home`, `work:looked`. One snapshot of the box, kept until a write moves its version; the
// Needs-you counts come from the read the sidebar already pays for (at most one per 15 s, pushed on its own hints), never from a new scan
const workStatusProjects = async () => {
  return ((await (await openedRegistry())?.list?.()) ?? []).filter((p) => p && typeof p.slug === "string").map((p) => ({ slug: p.slug, name: p.displayName || p.name || p.slug }));
};
// the projects the rail, Home and the counts show: the registry's, minus the junk (a folder that is gone, a worktree of another project, nothing alive in it)
const workRealProjects = createRealProjects({
  list: async () => {
    return ((await (await openedRegistry())?.list?.()) ?? []).filter((p) => p && typeof p.slug === "string").map((p) => ({ slug: p.slug, name: p.displayName || p.name || p.slug, paths: p.paths ?? [] }));
  },
  handle: requestsEngine.store.trackerHandle(),
  workspaceFolders: async () => workspaceFoldersOf(await tmux.listProjects(), { agentsSession: AGENTS_TMUX_SESSION }),
  slugOfFolder: async (directory) => (await knowledgeEngine.registry?.lookup?.(directory))?.slug ?? null,
});
// Writing files stays in the chat's project (projectLock.mjs): the file tools ask before each write.
const projectLock = createProjectLock({
  scope: (sid) => agentsEngine.projectScope(sid),
  realProjects: workRealProjects,
  projects: async () => {
    const registry = await openedRegistry();
    if (!registry) throw new Error("the project registry isn't ready yet");
    return registry.list();
  },
  rootCommitOf: async (folder) => (await openedRegistry()).rootCommitOf(folder),
  sessionDirectory: async (sid) => {
    const found = await oc.readSession(sid);
    return found?.state === "found" ? found.session.directory : "";
  },
  home: homedir(),
});
const needsCounts = createNeedsCounts({ read: () => needsYouMemo.get(), onChange: (projects) => workVersions.touch(projects) });
bus.subscribe((evt) => needsCounts.hint(evt?.kind));
try { seedProjectMarks({ handle: requestsEngine.store.trackerHandle(), topicsPath: statePath("topics", "state.sqlite") }); } catch (e) { console.warn("[work] couldn't carry the topics' last-seen times over; it will try again at the next boot:", e?.message ?? e); }
const workStatusReads = createStatusReads({ recovery: recoveryView, handle: requestsEngine.store.trackerHandle(), versions: workVersions, needs: needsCounts, readyCounts: () => artifactWork.book.readyCounts(), projects: workRealProjects });
// the lock screen overview (`work:overview`) and the iPhone's live card (activityPush.mjs): Home's own reads, read again only while a card is registered
const workOverview = createOverview({ reads: workStatusReads, readNeeds: () => needsYouMemo.get(), readReady: () => artifactWork.book.ready().rows });
const workStatus = { reads: workStatusReads, handle: requestsEngine.store.trackerHandle(), versions: workVersions, projects: workStatusProjects, overview: workOverview };
const activityPush = createActivityPush({ overview: () => workOverview.read() });
bus.subscribe((evt) => activityPush.observe(evt)); // (after the Needs-you memo's and counts' own subscriptions: they have dropped what the event made old)
activityPush.start();
// the one-time 7-day backfill runs off the request path and asks again each minute until the box knows its public address and every session is placed
const artifactPageView = createPageView({
  store: artifactWork.pageStore,
  isAuthorized: (req) => authEngine.authorize({ method: "GET", path: new URL(req.url, "http://box").pathname, authorization: req.headers["authorization"] }).ok,
});
startPoller(() => artifactWork.backfill(), { intervalMs: 60_000, label: "artifact-backfill" });
startPoller(() => artifactWork.prune(), { intervalMs: 60 * 60_000, label: "artifact-prune", immediate: false });
pullArtifactsSink = (job) => artifactWork.pulls.onRunEnded(job);
routineReportSink = (a) => artifactWork.routineReports.deliver(a);
routineReadSink = (runs) => artifactWork.routineReports.seeReports(runs);
routinePagesSink = (a) => artifactWork.book.pagesOfRun(a);
routineFailuresSink = createRoutineFailures({ handle: requestsEngine.store.trackerHandle() });
// The routines poller starts here, not beside its engine: its first tick reads the engines and sinks built since, and the project
// registry, which the knowledge layer is still opening.
const { stop: stopRoutinesPoller } = startRoutinesPoller(routinesEngine, { ready: () => knowledgeEngine.ready() });
// after an update, a sign-in or a new model list: what still names no model gets one; retried while there is no list yet
function nameSavedModels(attempt = 0) {
  namedModels.run().catch((e) => {
    console.warn("[named-models] not done yet:", e?.message ?? e);
    if (attempt < 5) setTimeout(() => nameSavedModels(attempt + 1), 30_000).unref();
  });
}
nameSavedModels();
onProviderOauthLanded(() => nameSavedModels());
onModelCatalogRefreshed(() => nameSavedModels());
startPoller(() => artifactWork.pulls.catchUp(), { intervalMs: CATCH_UP_EVERY_MS, label: "pull-artifacts", immediate: false });
startPoller(() => artifactWork.pulls.settleReady(), { intervalMs: CATCH_UP_EVERY_MS, label: "pull-artifacts-settle" });
// Notifications by judgment (spec 2026-12-26): the `notify` tool's route, and the news for a project's chat about what no chat hears.
const notifyLedger = createNotifyLedger(requestsEngine.store.trackerHandle());
push.setSendRecorder(() => notifyLedger.noteSend());
// the Needs-you entries open now, read afresh (a question asked a moment ago must be there), each placed in its project
const openCards = async () => {
  const entries = decisionEntries(await agentsEngine.needsYou({ waitInFull: true }));
  return Promise.all(entries.map(async (e) => ({ ...e, project: e.project ?? (e.sessionId ? await artifactWork.projectOfSession(e.sessionId) : null) })));
};
const news = createNews({
  handle: requestsEngine.store.trackerHandle(),
  lastPostAt: (project) => trackerEngine.lastLimitPostAt(project),
  hasChat: async (project) => !!(await trackerHost.newsChat(project)),
  post: (a) => trackerHost.postToManta({ ...a, news: true }),
  openCards,
  loadJobs: () => delegateEngine.loadRecordsStrict(),
  isArtifactReady: (id) => artifactWork.book.isReady(id),
  wasNotified: (card) => notifyLedger.wasNotified(card),
  boxSend: async ({ entry }) => push.pingDecision({ id: entry.id, project: entry.project, projectName: entry.project ? ((await projectDisplayName(entry.project)) ?? entry.project) : null, text: entry.text, sessionId: entry.sessionId, cardKey: entry.cardKey, extras: { ...(entry.extras ?? {}), source: "no-chat" }, isWanted: () => !notifyLedger.wasNotified(entry.id) }),
  boxSendMessage: ({ message, title, urgent, sessionId, tag, routineRunId }) => push.fireNotify({ message, title, urgent, sessionID: sessionId, tag, routineRunId, source: "no-chat" }),
  boxRelease: (card) => push.pingRelease(card),
});
startPoller(() => news.pass(), { intervalMs: 60_000, label: "news", immediate: false });
routineNewsSink = (a) => { news.failedRun(a); void news.pass().catch((e) => console.warn("[news] pass failed:", e?.message ?? e)); };
const notifyByTool = createNotify({
  conversationKind: (sid) => agentsEngine.conversationKind(sid),
  projectOfSession: async (sid) => (await artifactWork.projectOfSession(sid)) ?? (await delegateEngine.loadRecordsStrict())?.find((j) => j.childSessionID === sid)?.project?.slug ?? null,
  reachOf: async (sid) => (await agentsEngine.projectScope(sid)).kind,
  projectName: projectDisplayName,
  openCards,
  isViewing: (project) => push.isViewingProject(project),
  send: (a) => push.fireNotify(a),
  sendCard: (a) => push.fireCard(a),
  news,
  ledger: notifyLedger,
});
// What waits in Needs you (read on the hints that say it moved, and every 5 minutes as a backstop): the news for a project's chat, the phone's icon number, and
// what the box's own decision ping holds (notify by judgment §3.6: routing in push.mjs, rules in work/pings.mjs)
{
  const pingHandle = requestsEngine.store.trackerHandle();
  push.setPingSources({
    projectOfSession: async (sessionID) => { const slug = await artifactWork.projectOfSession(sessionID); return slug ? { slug, name: (await projectDisplayName(slug)) ?? slug } : null; },
    // a question the box sent itself is told and notified only now that its ping went out
    pinged: (items) => {
      for (const i of items) {
        if (i.extras?.source !== "no-chat") continue;
        notifyLedger.noteCard(i.id);
        news.withdraw(i.id);
      }
    },
    badge: async () => needsCountsOf(await needsYouMemo.get()).total, // the phone's icon number: the desktop's Needs you
    badgeStore: badgeStore(pingHandle),
    asked: () => agentReads.invalidate(), // the alert reads the count next
    answered: () => { agentReads.invalidate(); decisionWatch?.poke(); },
  });
  decisionWatch = createDecisionWatch({
    read: () => needsYouMemo.get(),
    decision: (entry) => {
      void news.needsEntry(entry).then((queued) => queued && news.pass()).catch((e) => console.warn("[news] couldn't keep a question for the project's chat:", e?.message ?? e));
    },
    withdraw: (id) => {
      push.pingWithdraw(id);
      push.cancelDeferredMobileForTag(`question-${id}`);
      news.drop(id);
    },
    stillOpen: (ids) => {
      push.pingReopen(ids);
      news.restore(ids);
    },
    placeSession: (sessionID) => artifactWork.projectOfSession(sessionID),
    badge: (count) => void push.syncBadge(count),
    store: seenStore(pingHandle), // what was seen is kept, so a restart (or a read a failed source left short) can't announce the old ones again
  });
  bus.subscribe((evt) => { if (evt?.kind === "taskQuestion" || evt?.kind === "agentChange") decisionWatch.poke(); });
  // a task marked reviewed says so only with the Fleet hint, which is frequent: looked at once per 10 s, and only while the icon shows a number
  let fleetLook = null;
  bus.subscribe((evt) => {
    if (evt?.kind !== "agentFleet" || fleetLook || !push.badgeShowing()) return;
    fleetLook = setTimeout(() => { fleetLook = null; decisionWatch.poke(); }, 10_000);
    fleetLook.unref?.();
  });
  startPoller(() => decisionWatch.check(), { intervalMs: 5 * 60_000, label: "decision-pings" }); // (the first read only records what already waits)
}
// the context text of artifacts and decisions (work modes W5a): rows are raised by their callers (W5b), written here, one pass a minute
const contextWork = createContextWork({ store: requestsEngine.store, runner: knowledgeRunner, scanner: createSecretScanner(), publish: BUS_PUBLISH_DEPS.publish });
// what the writer reads for each kind of key: the request store's rows, the job's record and the stored questions through their own engines (work modes W5b)
registerContextReaders(contextWork.gatherers, {
  handle: requestsEngine.store.trackerHandle(),
  jobOf: async (jobId) => ((await delegateEngine.loadRecordsStrict()) ?? []).find((j) => j.id === jobId) ?? null, // the job's own record (its report and its decision); null once it is pruned
  questionOf: (id) => taskQuestions.get(id),
  bodyOf: async (id) => { try { return (await readFile(artifactBodyPath(id), "utf-8")).slice(0, 2000); } catch (e) { if (e?.code === "ENOENT") return null; throw e; } },
});
startPoller(() => contextWork.text.pass(), { intervalMs: 60_000, label: "context-text", immediate: false });
startPoller(() => contextWork.text.prune(), { intervalMs: 60 * 60_000, label: "context-text-prune", immediate: false });
// the project feed (work modes W4): Earlier / Now / Next, the activity page and the task panel, read from the request store's indexes; the activity line,
// the routines' next runs and the agents' configured models come from memory (cached a minute), never from the job store or routines.json per request
try { const settled = backfillEventProjects(requestsEngine.store.trackerHandle()); if (settled) console.log(`[work] gave ${settled} recent item events their project`); } catch (e) { console.warn("[work] couldn't settle the recent item events' projects; the feed may miss some until the next boot:", e?.message ?? e); }
// what can be done about a failed task a conversation handed over (no tracker launch row): resume its job, or start its hand-off again (work modes; the feed offers, `work:resume` / `work:run-again` act)
const handedActions = createBoxHandedActions({
  handle: requestsEngine.store.trackerHandle(),
  delegate: delegateEngine,
  readSession: (sessionId) => oc.readSession(sessionId),
  pathExists: (path) => existsSync(path),
  samePath: (a, b) => { try { return realpathSync(a) === realpathSync(b); } catch { return a === b; } },
  branchOf: (directory) => currentBranch(directory),
  delivery: requestDeliveryRegistration,
  touch: (projects) => workVersions.touch(projects),
});
handedActionsBuilt(handedActions);
// the verdicts Resume is offered on are made here, off every screen read (the feed never reads the job store, opencode or the disk: spec work-modes-backend A9.3)
startPoller(() => handedActions.refresh(), { intervalMs: 30_000, label: "handed-actions" });
// The recovery engine (brief 6): built only when it is on. It runs the box's own existing ways to start, stop and ask; each is named here.
if (FAILURE_RECOVERY) {
  const userIn = (project) => ({ kind: "you", id: "user", project });
  const must = (res, what) => {
    if (res?.ok === false) throw new Error(`${what}: ${res.error ?? res.code ?? "refused"}`);
    return res;
  };
  const recoveryEngine = createRecoveryEngine({
    handle: requestsEngine.store.trackerHandle(),
    ledger: recoverySink,
    loadJobs: () => delegateEngine.loadRecordsStrict(),
    gate: await repeatGateLater,
    refusals: refusalsSink,
    facts: createRecoveryFacts({
      accounts: accountsService, limits: providerLimits, trackerHost, seats: seatAssigner, readSession: (id) => oc.readSession(id), routines: routinesEngine,
      liveSession: (sid) => handoffEngine.resolveAdmissionTarget(sid).target, listActiveIds: () => oc.listActiveSessionIds(), conversationWork,
    }),
    actions: {
      resume: async (job, { prompt, model } = {}) =>
        must(await delegateEngine.continueJob(job.id, { prompt: prompt ?? resumePrompt(job), sessionID: job.parentSessionID, requestedBy: "manta", queueIfFull: true, stayOnBox: true, ...(model ? { model } : {}) }), "the box wouldn't continue it"),
      handOffAgain: (a) => handedActions.rerun({ jobId: a.jobId, item: a.itemId }),
      rerunTracked: ({ itemId, project }) => trackerEngine.rerun(userIn(project), { item: itemId, project }),
      runRoutine: (routineId) => routinesEngine.runNow(routineId),
      routineRanSince: (routineId, at) => routinesEngine.ranSince(routineId, at),
      pauseRoutine: (routineId) => routinesEngine.update(routineId, { enabled: false }),
      sayFailed: (runId) => routinesEngine.notifyGivenUp(runId),
      dropItem: ({ itemId, project }) => trackerEngine.set(userIn(project), { item: itemId, state: "dropped", reason: "Dropped after a failed run" }),
      chooseAccount: async (sessionId, choice) => (handleAccountsRoute.keepsTaskAccounts() ? seatAssigner.chooseForTask(sessionId, choice) : { ok: false, error: "the account plugin needs a restart" }),
      tellLead: async ({ project, messageId, text }) => must(await trackerHost.postToManta({ project, messageId, text, createChat: true }), "couldn't tell the project's lead"),
    },
    onChange: () => { agentReads.invalidate(); workVersions.touch([]); bus.publish({ kind: "agentFleet", payload: {} }); decisionWatch?.poke(); },
  });
  recoveryBuilt(recoveryEngine);
  startPoller(() => recoveryEngine.tick(), { intervalMs: 15_000, label: "recovery", immediate: false });
}
const workFeed = createBoxWorkFeed({
  recovery: recoveryView,
  handed: handedActions,
  store: requestsEngine.store,
  versions: workVersions,
  statusReads: workStatusReads,
  artifacts: artifactWork.book,
  liveLine: (jobId) => delegateEngine.liveLine(jobId),
  scheduledWork: () => routinesEngine.scheduledWork(),
  projectOfDirectory: async (directory) => (await knowledgeEngine.registry?.lookup?.(directory)) ?? null,
  listAgents: () => agentsEngine.list(),
});
const requestArtifacts = registerRequestArtifacts({
  recorder: artifactWork.recorder, deliver: artifactWork.deliver, fileOf: (req) => workers.fileOf(req), pageOwners: (req) => workers.pageOwners(req),
  service: requestsEngine, oc, authEngine, getBaseUrl: publicBaseUrl,
  onCaptured: (receipt) => linkAsk({ kind: "delivery", ref: receipt.id, fromSession: receipt.producer.sessionId }),
  getProject: async (slug) => (await knowledgeEngine.registry?.get?.(slug)) ?? null,
  readJsonBody: (req) => readJsonBody(req), respondJson, publish: BUS_PUBLISH_DEPS.publish,
});
startPoller(() => requestArtifacts.sweep(), { intervalMs: 5 * 60_000, label: "request-artifacts-sweep" });
process.once("exit", () => requestArtifacts.dispose());
startPoller(() => requestsEngine.reconnect(), { intervalMs: 60_000, label: "requests-reconcile", immediate: false, skip: backoffWhileOcQueued("requests-reconcile") });
// the "+" screen's two questions (which of your projects a folder is, and where its new conversation opens): reads only
const projectStart = createProjectStart({
  registry: openedRegistry,
  sidebarProjects: async () => (await workStatusReads.snapshot()).home.projects,
  sessions: () => tmux.listProjects(),
  projectFolders: (slug) => agentsEngine.registeredFoldersOf(slug),
  chatWorkspace: (slug) => agentsEngine.projectChatWorkspace(slug),
  agentsSession: AGENTS_TMUX_SESSION,
});
// whose words a `user` row holds, for both reads of conversations a voice question makes
const voiceHisWords = senderRule({
  originRecords: (ids) => promptOrigins.getRecords(ids),
  coverageStart: () => promptOrigins.userSessions().since,
  commandOf: (id) => commandCorrelator.originOf(id),
  deliveredPreamble: (sid) => handoffEngine.summariesFor(sid).asSuccessor,
});
const voiceOwnSessions = patientIds(() => internalSessionIds());
const voiceWriter = answerWriter({ writer: (sid) => summaryModel.resolveCheapWriter(sid), listModels: () => oc.listModels({}, { strict: true }) });
// Voice mode: a call runs the same handlers as the buttons, so it is given them late (they are built just below).
const voice = createVoice({
  configGet: () => local.configGet(),
  rpc: (channel, arg) => dispatch(rpcHandlers, channel, arg === undefined ? [] : [arg]),
  summaryOf: async (slug) => (await projectSummariesWriter?.viewAll())?.[slug]?.short ?? null,
  foldersOf: (slug) => agentsEngine.registeredFoldersOf(slug),
  // an answer given in a call goes through the engines themselves, which lock it (voice mode §6)
  answers: { question: (input) => agentsEngine.questionAnswer(input), itemWait: (input) => agentsEngine.itemWaitAnswer(input) },
  classify: (id) => settleCapturedRef.current.classifyQuestion(id),
  // what a question about a project is answered from (voice/lookup.mjs): reads only, nothing that sends or wakes a conversation
  readers: {
    workProject: (slug) => workFeed.project({ project: slug }),
    needsYou: () => needsYouMemo.get(),
    trackerItems: (slug, cursor) => trackerEngine.read({ kind: "you", id: "user", project: slug }, { project: slug, state: ["open", "active", "done", "dropped"], cursor }),
    readItem: (slug, id) => trackerEngine.read({ kind: "you", id: "user", project: slug }, { project: slug, item: id }),
    taskResult: (slug, id) => workFeed.taskResult({ project: slug, item: id }),
    summary: async (slug) => (await projectSummariesWriter?.viewAll())?.[slug] ?? null,
    searchConversations: (slug, query) => knowledgeTranscripts.searchTranscripts({ query, directories: knowledgeEngine.sessionMap.directoriesFor([slug]), anyTerms: true, limit: 50, withText: true }),
    projectWindow: projectWindowOf({
      sessionsFor: (slug) => knowledgeEngine.sessionMap.sessionsFor(slug),
      internalSessions: voiceOwnSessions,
      runDbTask: knowledgeRunDbTask,
      hisWords: voiceHisWords,
    }),
    hisWords: voiceHisWords,
    trackerEvents: (slug, range) => trackerEngine.eventsBetween({ kind: "you", id: "user", project: slug }, { project: slug, ...range }),
    sessionProject: (sid) => knowledgeEngine.sessionMap.get(sid)?.slug ?? null,
    internalSessions: voiceOwnSessions,
    redactor: () => trialScanner.snapshot(),
    // he is waiting for the answer: these never queue behind the box's background requests to OpenCode
    writer: (sid) => runInteractive(() => voiceWriter(sid)),
    generate: (a) => runInteractive(() => oc.generateTextStrict(a)),
  },
});
voice.keepLog();
// a notification about to go out during a call is said instead (voice/news.mjs)
push.setNewsOffer(voice.offer);
// before the drain closes the sockets: the window is told the call ended
for (const signal of ["SIGTERM", "SIGINT"]) process.prependListener(signal, () => void voice.close());
// Which project's secrets a conversation gets (the card's RPC channels, the agent's /api/secrets tools and secret_share).
const secretAccess = createSecretAccess({
  projectScope: (sid) => agentsEngine.projectScope(sid),
  taskScope: (task) => agentsEngine.taskScope(task),
  listWorkspaces: () => tmux.listProjects(),
  configGet: () => local.configGet(),
  registry: {
    lookup: async (directory) => (await openedRegistry()).lookup(directory),
    list: async () => (await openedRegistry()).list(),
    removed: async () => (await openedRegistry()).removed(),
  },
  readSession: (sid) => oc.readSession(sid),
  isJob: async (sid) =>
    routinesEngine.isRunSession(sid) || ((await delegateEngine.loadRecordsStrict()) ?? []).some((j) => j.childSessionID === sid),
  publish: BUS_PUBLISH_DEPS.publish,
  taskOfSession: async (sid) => ((await delegateEngine.loadRecordsStrict()) ?? []).findLast((j) => j.childSessionID === sid) ?? null,
  taskOfRun: async (runKey) => ((await delegateEngine.loadRecordsStrict()) ?? []).findLast((j) => j.status === "running" && machineRunKey(j) === runKey) ?? null,
  taskProject: (job) => agentsEngine.taskProject(job),
});
const secretFiles = createSecretFiles({ access: secretAccess, hidden: hiddenRoot() });
// A task's copies of its project's secrets go once it no longer runs.
const sweepTaskSecrets = () =>
  secretAccess
    .sweepTaskCopies(async (sid) => ((await delegateEngine.loadRecordsStrict()) ?? []).some((j) => j.childSessionID === sid && j.status === "running"))
    .catch((e) => console.warn(`[secrets] couldn't remove the secret files of ended tasks: ${e?.message ?? e}`));
void sweepTaskSecrets();
setInterval(sweepTaskSecrets, 3600_000).unref();
// Secrets filed under Manta's shared workspace no longer reach projects: nor may the copies already written (secretAccess.mjs).
secretAccess.removeSharedWorkspaceFiles().catch((e) => console.warn(`[secrets] couldn't remove the old shared-workspace files: ${e?.message ?? e}`));

rpcHandlers = buildHandlers({
  modelUnavailable: (model, surface) => modelGone.unavailable(model, surface),
  secretAccess,
  projectStart,
  voice,
  servers: serversApi,
  // the user's Stop is recorded before the interrupt is sent: the end that follows is theirs, never woken (chatSupervisor.mjs)
  noteUserStop: async (sid) => {
    const live = handoffEngine.resolveAdmissionTarget(sid).target;
    await Promise.all([chatSupervisor?.noteUserStop(sid), live !== sid ? chatSupervisor?.noteUserStop(live) : null]); // durable before the interrupt goes out
  },
  usageCalibration,
  agents: agentsEngine,
  requests: requestsEngine,
  artifactBook: artifactWork.book,
  artifactProjectNames: createProjectNames(workStatusProjects),
  pageShare: createPageShare({ book: artifactWork.book, store: artifactWork.pageStore, baseUrl: () => publicBaseUrl(), publish: BUS_PUBLISH_DEPS.publish }),
  projectOfSession: (sid) => artifactWork.projectOfSession(sid),
  contextText: contextWork.text,
  failureContext: FAILURE_RECOVERY ? { context: async (waitId) => (await recoveryLater).context(waitId) } : null,
  workFeed,
  workActions: { engine: trackerEngine, handle: requestsEngine.store.trackerHandle(), handed: handedActions },
  workStatus,
  activityCards: activityPush,
  readNeedsYou: () => needsYouMemo.get(),
  spokenNotes: createSpokenNotes({ readMessage: (sessionId, messageId) => oc.readMessageStrict(sessionId, messageId) }),
  agentReads,
  topics: topicsEngine,
  asksRead: sideChats.asksRead,
  noteCleared: sideChats.work.noteCleared,
  researchSources,
  routines: routinesEngine,
  knowledge: knowledgeEngine,
  backgroundBudget,
  runDbTask: knowledgeRunDbTask,
  tmux,
  oc,
  pty,
  bus,
  streamInterp,
  questionsDecorator,
  terminalRunning: (session, index) => terminalRunning.get(`${session}:${index}`) === true,
  contextModels,
  accountsManager,
  local,
  syncState,
  authPair: () => authEngine.pair(),
  push,
  serverVersion: SERVER_VERSION,
  opencodeVersion: OPENCODE_VERSION,
  // (the user's own Stop of a task also clears the questions it was waiting on)
  delegate: { ...delegateEngine, stopJob: (id) => taskQuestions.userStop(id, () => delegateEngine.stopJob(id)) },
  handoff: handoffEngine,
  summaryModel,
  providerOrder,
  onModelsChanged: () => ensureDefaultModel(),
  delegateView,
  sessionStatus,
  // BET-1252: routing-services readers shared with delegate (the routing:choose
  // channel). Same degradation contract:
  // absent readers ⇒ absent services ⇒ the router returns the incumbent.
  routingCatalogIndex,
  routingProviderHealthState: (providerID) => providerHealth.state(providerID),
  // W4/BET-1536: the endpoint register's resolved routing snapshot for the
  // routing:choose channel — the renderer-facing preview MUST agree with the
  // real routing paths (defaultResolveModel, delegate startJob), which already
  // receive the same register. Absent → the register silently reads empty on
  // this channel and the preview disagrees with production.
  routingEndpointHealthSnapshot: () => providerHealth.engine.endpointSnapshot(),
  routingEndpointSummary,
  // Optimizer P2.3 (BET-1345): the pacing state for the routing:choose round
  // trip — the router's cost stage reads services.pressure from it when the
  // optimizer switch is on. Absent → pressure absent → route exactly as today.
  routingPacing: optimizerPacing,
  // BET-1244: the provider-health engine itself, for the Accounts "Try again"
  // action (accounts:retry delegates to providerHealth.retry).
  providerHealth,
  // BET-1335: the observe-mode counterfactual store for the optimizer:summary
  // read model.
  counterfactualStore: optimizerCounterfactual,
  // BET-1343: the single shared memoized `optimizer:summary` read model, built
  // above so the RPC channel and the GET /api/optimizer/policy route share one
  // 10 min memo + in-flight guard (no second DB query).
  optimizerSummary,
  // BET-1369: the single shared windowed `optimizer:series` read model, built
  // above — per-range 60s memo, shared by the RPC channel (the card's selector).
  optimizerSeries,
  // Sticky-trims C1: the single shared price reader (see above).
  optimizerPrices,
  // BET-1336: quota-window forecast-at-reset read sources for the
  // optimizer:summary `windows` slice — the live polled snapshots + the
  // persisted observation history.
  usageSnapshots: listSnapshots,
  usageHistory: getUsageHistory,
  // BET-790: renderer read channel for a session's progress record (the
  // server store from src/server/progress.mjs). The write side is the AI's
  // progress_report tool → POST /api/progress.
  progress: { getRecord: (sessionID) => readProgressRecord(sessionID) },
  // BET-366 reviewer return: production wiring for the
  // `server:update-apply` IPC channel. The handler in rpc.mjs calls this
  // with SELF_UPDATE_SCRIPT (resolved at module load from `import.meta.url`).
  // The unit test in rpc.test.mjs passes a stub instead so the channel
  // routing can be exercised without actually spawning a child. The bound
  // `publish` lets the updater tail its log and republish progress markers
  // (`serverUpdateProgress` bus events) so the renderer can render a
  // determinate progress bar.
  runServerSelfUpdate: (scriptPath) =>
    runServerSelfUpdate(scriptPath, undefined, { publish: (e) => bus.publish(e) }),
  // On-demand form of the update-poller's tick, behind the
  // `server:update-check` channel. Wrapped in a thunk rather than passed by
  // value because the poller is started BELOW this call (it has to be, so it
  // can capture SERVER_VERSION) — the arrow resolves `checkServerUpdate` when
  // an RPC actually arrives, long after module init, so there is no TDZ.
  // Still guarded: if a future reorder ever left it unset, a check should
  // report "no update" rather than throw at the renderer.
  checkServerUpdate: () =>
    typeof checkServerUpdate === "function"
      ? checkServerUpdate()
      : Promise.resolve({ available: false }),
  // BET-1096 stage 2: the box-side CLI detector rides the existing
  // `server:update-check` call, so the response gains the CLI targets (behind
  // a timeout + try/catch in the handler — a CLI probe can never break the
  // box-update check). 5-minute cached, in-flight-joining probe; no second
  // poller, no new channel, no second bus event kind.
  cliDetector: {
    detect: async () => claudeAutoUpdate.present(await cliDetector.detect()),
    invalidate: cliDetector.invalidate,
  },
  // BET-1162: per-row single-CLI upgrade (the `server:cli-update` channel). A press on the Claude Code row
  // goes through the background updater, so two upgrades never run at once.
  upgradeCli: (cliId) => (cliId === "claude" ? claudeAutoUpdate.update() : upgradeCli(cliId)),
  // BET-834: voice-note metadata over /rpc (audio goes over REST). Oldest
  // first, filtered by session, no audio bytes.
  voiceNotes: {
    list: ({ sessionId } = {}) => {
      const notes = loadNotes();
      const sid = typeof sessionId === "string" && sessionId ? sessionId : null;
      return notes
        .filter((n) => (sid ? n.sessionId === sid : true))
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        .map(({ id, sessionId: s, transcript, mime, durationMs, peaks, createdAt, expiresAt, audioAvailable }) => ({
          id,
          sessionId: s,
          transcript,
          mime,
          durationMs,
          peaks,
          createdAt,
          expiresAt,
          audioAvailable: audioAvailable !== false,
        }));
    },
  },
  contextLimitFor,
});

// Server-update checker: polls https://mantaui.com/updates/server.json every
// 6h, publishes a `serverUpdateAvailable` bus event on a newer release (the
// stage-3 renderer banner consumes this). It sends no notification.
// Dedup is per-version. See src/server/serverUpdate.mjs +
// docs/manta-update-system.md (BET-225 stage 2). Wired here — AFTER
// SERVER_VERSION is read — so the poller can capture the box's running
// version (reviewer caught a TDZ when this was placed next to the other
// pollers above, before `SERVER_VERSION` was initialised).
// `check` is the on-demand form of the same tick, reached over the
// `server:update-check` RPC by Settings → About's "Check for updates" button
// and by the desktop's check-on-connect. Sharing the poller's own tick is the
// point: a second fetch+compare could report something different from the
// banner, and "the button says up to date while a banner says otherwise" is
// worse than no button.
// eslint-disable-next-line no-unused-vars
const { stop: stopServerUpdatePoller, check: checkServerUpdate } =
  startServerUpdatePoller({
    bus,
    currentVersion: SERVER_VERSION,
    isUnfinished: lastUpdateUnfinished,
  });

// Boot sync + hourly re-check of the box's `claude --version` into
// ~/.manta/claude-cli-version (notices Claude's own auto-update). Never fatal.
// eslint-disable-next-line no-unused-vars
const { stop: stopClaudeCliVersionSync } = startClaudeCliVersionSync({ sync: claudeCliVersionSync });

// Cleanup sweep for expired pages (runs every 5 min).
// eslint-disable-next-line no-unused-vars
const { stop: stopServePageCleanup } = startCleanupPoller();

// Cleanup sweep for expired widgets (runs every 5 min). Same startPoller
// shape as servePage's — immediate first tick, inFlight guard, timer.unref().
// eslint-disable-next-line no-unused-vars
const { stop: stopWidgetCleanup } = startWidgetCleanupPoller();

// Best-effort install of the MantaUI-owned `manta-plan` primary agent (BET-984).
// Reads ~/.config/opencode/opencode.jsonc; writes the manta-plan agent block
// (mode "primary", plan_enter/plan_exit allow) via the existing writer and
// restarts opencode only when the config changed. Idempotent + fire-and-forget
// so a failure here never blocks or fails server startup.
void ensureMantaPlanAgent().catch((e) => console.error("[manta-plan] ensure failed:", e));
// The retired CTO feature's agent blocks leave opencode.jsonc (a no-op once they are gone: no write, no reload).
void removeLegacyCtoAgents();

// box_read: the read-only "history & usage" gateway every agent session uses (cross-session reads, plan usage,
// context state, box facts, git). Built lazily once, wired to the box's real engines — all read-only. Its `dispatch`
// seam is what the `/api/box-read` route consumes.
let boxReadInstance = null;
function getBoxRead() {
  boxReadInstance ??= createBoxRead({
    listProjects: () => tmux.listProjects(),
    listSessions: (dir) => oc.listSessions(dir),
    listMessages: (sid, opts) => oc.listMessages(sid, opts),
    listModels: () => oc.listModels(),
    getSessionAgent: (sid) => oc.getSessionAgent(sid),
    listSnapshots,
    usableModels: ({ candidates } = {}) => usableModelsNow({ candidates, configGet: () => local.configGet() }),
    listStopped,
    searchMessages,
    configGet: () => local.configGet(),
  });
  return boxReadInstance;
}

// Endpoint-health upkeep, on its own timer: §4.3 (BET-1534) records past
// deadlineAt+60s with no terminal close as `abandoned` — a killed server's skeleton is an outcome, not a deletion —
// and W8 (BET-1536) the health registers' admission probes (jittered ladder ≥ 5m, bounded per tick) plus a periodic
// refresh of the read-models.
const ENDPOINT_HEALTH_UPKEEP_INTERVAL_MS = 5 * 60 * 1000;
const { stop: stopEndpointHealthUpkeep } = startPoller(async () => {
  await endpointAttempts.sweepAbandoned();
  await providerHealth.engine.tick();
}, { intervalMs: ENDPOINT_HEALTH_UPKEEP_INTERVAL_MS, label: "endpoint-health-upkeep" });
void stopEndpointHealthUpkeep;

// Sweep expired artifact-mailbox files (TTL past) every 5 min — non-destructive
// otherwise: downloads do not delete, the sweep is what reclaims disk.
// eslint-disable-next-line no-unused-vars
const artifactSweep = createArtifactSweep();
artifactSweep.start();

// Inline-media orphan poller (BET-1147): in-memory pending placeholders for
// `media_begin`. A `begin` with no matching `show` after 10 minutes publishes
// `action:"fail"` and is dropped. Same sweep shape as createArtifactSweep
// (inFlight guard + timer.unref()). See src/server/media.mjs.
const mediaPending = createPendingMediaStore();
const mediaSweep = createMediaSweep({
  pending: mediaPending,
  publish: (payload) => bus.publish({ kind: "media", payload }),
});
mediaSweep.start();

// Voice-note audio TTL sweep (BET-834): deletes EXPIRED audio files every 5
// min but KEEPS the records (transcript + waveform outlive the clip), flipping
// each note's audioAvailable to false so a client renders a disabled play
// button without probing. Same cadence as the servePage/outbox/schedule
// pollers. See src/server/voiceNotes.mjs.
// eslint-disable-next-line no-unused-vars
const { stop: stopVoiceSweep } = startVoiceSweep();

// Proactive pre-expiry Claude credential refresh (BET-281): clocks
// ~/.claude/.credentials.json every 10 min and refreshes ~30 min ahead of
// expiry. Reactive recovery (BET-280) becomes a backup. See
// src/server/opencode.mjs (startCredentialRefreshPoller) — same shape as
// the other timer pollers above.
// eslint-disable-next-line no-unused-vars
const { stop: stopCredentialRefreshPoller } = oc.startCredentialRefreshPoller({ seats: accountsService, liveCodex: liveCodexRefresher });

// Forward every opencode SSE event into the bus so mobile clients
// subscribed to /events receive live chat updates.
// subscribeEvents reconnects silently on failure (opencode may not be up
// yet at server start — that's fine, it retries with 1.5s backoff).
//
// Trust mode (mirrors src/main/index.ts opencodeBusLoop):
// When a permission.asked event arrives and chatAutoAllow is true, we
// auto-reply "always" and suppress the event (no permission card reaches
// the client). Config is read live per event so toggling Trust takes
// effect immediately. On any error in the auto-allow path we fall back
// to publishing the event normally so the user can approve manually.
//
// subscribeEvents calls onEvent() synchronously (no await), so we wrap
// the async trust-mode logic in an immediately-invoked async function
// with .catch() to avoid unhandled rejection warnings if the async work
// rejects — the pump loop itself is unaffected.
// Forward opencode's own `installation.update-available` onto the shared
// serverUpdateAvailable banner. Dedup state is held in the forwarder closure.
const forwardOpencodeUpdate = createOpencodeUpdateForwarder();

// Trust-mode asks already being auto-answered (see permissionAskPump.mjs).
const autoAnsweredAsks = createAutoAnswerLedger();
// Nobody may be asked here: a trial run's session, or a background job's (its own or one below it).
const claimUnattendedSession = async (sid) => agentTrials.ownsSession(sid) || (await delegateEngine.claimSession(sid));
function interpretEvent(evt) {
  try {
    streamInterp.interpret(evt);
  } catch (e) {
    console.warn("[stream-interp] interpret failed:", e?.message ?? e);
  }
}
// V2 event pump. ONE global stream carries every session. The stream
// interpreter reads the RAW V2 events; every other observer below (prompt
// delivery, delegate, push, seat-retry, usage-resume, …) reads
// the small lifecycle vocabulary `createLifecycleAdapter` derives from them
// (busy / idle / error / retry, a tool finished, an ask raised or answered, a
// session created) — see src/shared/opencodeV2.mjs.
const lifecycleAdapter = createLifecycleAdapter();

// One lifecycle event → every observer that tracks session state.
function observeLifecycleEvent(evt, raw) {
  // Preserve the provider HTTP status on a failed turn (BET-1230). The V2 error
  // already carries `status`; the transport-level refusal (a 429 on the prompt
  // POST itself) carries the provider's Retry-After and is bridged here so the
  // enrichment hands a real retryAfterMs to providerHealth instead of clamping
  // every rate-limit to the 2-min floor (BET-1270 6c). Purely additive: `error`
  // is replaced by an enriched copy whose `name` / `data.message` are
  // byte-identical, so every existing consumer keeps working unchanged.
  if (evt.type === "session.error" && evt.properties?.error) {
    const refusal = oc.getAndClearSessionRefusal(evt.properties?.sessionID);
    const status = evt.properties.error?.data?.statusCode;
    const enriched = enrichProviderError(evt.properties.error, refusal?.retryAfterMs);
    evt.properties.error = typeof status === "number" && enriched.httpStatus == null ? { ...enriched, httpStatus: status } : enriched;
  }
  // Ordinary sessions' account-level refusals (429 usage limit / 402 out of
  // credit) feed the health registers too, so the router and the
  // usable-model check stop choosing a plan that is refusing turns.
  if (evt.type === "message.updated") {
    const observed = attemptFromAssistantError(evt.properties?.info);
    if (observed) void endpointAttempts.recordProviderAttempt(observed).catch(() => {});
  }
  // Track per-session busy state for the defer-until-idle queue shared by all
  // prompt senders (schedule, capability, peer, webhook). Cheap, runs for
  // every event; never throws into the pump.
  try {
    promptDelivery.observeEvent(evt);
  } catch (e) {
    console.warn("[promptDelivery] observeEvent failed:", e?.message ?? e);
  }
  // Optimizer P2.4 (BET-1346): per-session idle tracking for the background
  // compaction scheduler — stamped at the SAME tap that feeds
  // promptDelivery.observeEvent. Any firehose event carrying a sessionID is
  // activity; the entry is deleted when its session is deleted so the map
  // cannot grow unbounded. Never throws into the pump.
  try {
    const asid = evt?.properties?.sessionID;
    if (typeof asid === "string" && asid) sessionLastActivityAt.set(asid, Date.now());
    if (evt?.type === "session.deleted") {
      const dsid = evt?.properties?.sessionID;
      if (typeof dsid === "string") sessionLastActivityAt.delete(dsid);
    }
  } catch (e) {
    console.warn("[optimizer] lastActivity stamp failed:", e?.message ?? e);
  }
  try {
    webhookEngine.observeEvent(evt);
  } catch (e) {
    console.warn("[webhook] observeEvent failed:", e?.message ?? e);
  }
  // Auto-handoff triggers (§4.2): a turn that ended successfully over its budget.
  try {
    handoffEngine.observeEvent(evt);
  } catch (e) {
    console.warn("[handoff] observeEvent failed:", e?.message ?? e);
  }
  try {
    delegateEngine.observeEvent(evt);
  } catch (e) {
    console.warn("[delegate] observeEvent failed:", e?.message ?? e);
  }
  // Routines: session.error / session.deleted of a routine run's session.
  routinesEngine.observeLifecycle(evt).catch((e) => console.warn("[routines] observeLifecycle failed:", e?.message ?? e));
  try {
    usageStopEngine.observeEvent(evt);
  } catch (e) {
    console.warn("[usage-stop] observeEvent failed:", e?.message ?? e);
  }
  // Level 1 of the chat supervision tree: how each turn ended (after the usage-stop engine, which notes a plan limit's reset time).
  chatSupervisor?.observeEvent(evt);
  try {
    void seatRetryWatch.observeEvent(evt);
  } catch (e) {
    console.warn("[seat-retry] observeEvent failed:", e?.message ?? e);
  }
  // Resume engine outcome watching: a refused "Keep going" re-queues (or is
  // flagged at the cap); an idle/step without a refusal clears the record.
  try {
    resumeEngine.observeEvent(evt);
  } catch (e) {
    console.warn("[usage-resume] observeEvent failed:", e?.message ?? e);
  }
  // Auto-recover expired Claude credentials (server-side; works with no client attached).
  // Only when the live login is what serves the failing session (or the box has no seats) — seat 401s are not its business.
  oc.maybeRecoverCredentials(evt, { isLiveServed: (sid) => seatAssigner.isLiveServed("claude", sid) }).catch(() => {});
  if (evt.type === "permission.asked") {
    // Trust mode answers the ask itself; the stream interpreter (and the raw
    // publish) see it only when the user really has to act — the same event.
    handlePermissionAsk({
      evt,
      getConfig: () => local.configGet(),
      reply: (a) => oc.replyPermission(a),
      // A background job cannot wait on a person: an ask in one of its sessions is rejected before trust mode sees it.
      // (a trial run of a drafted agent has no user either: the ask is rejected and the refusal shows in its record)
      ownsSession: claimUnattendedSession,
      onRejectFailed: (a) => delegateEngine.queueRejection(a),
      interpret: () => interpretEvent(raw),
      publish: () => bus.publish({ kind: "opencode", payload: raw }),
      push: (e) => push.firePush(e),
      ledger: autoAnsweredAsks,
      warn: (...a) => console.warn(...a),
    }).catch((e) => {
      console.warn("[opencode-pump] unexpected error:", e?.message ?? e);
    });
    return;
  }
  // Notify on question/error/done (and track busy→idle). firePush decides
  // what (if anything) to send; permission.asked is handled in the branch
  // above so it isn't double-fired here.
  push.firePush(evt);
}

// Running / waiting state is compared with opencode's own reads on every (re)connect and every 45 s, and a session's
// asks are re-read when its turn ends, so a missed event is corrected within about a minute (statusReconcile.mjs).
const statusReconciler = createStatusReconciler({
  listActiveSessionIds: () => oc.listActiveSessionIds(),
  listPermissions: (sid, o) => oc.listPermissions(sid, o),
  listQuestions: (sid, o) => oc.listQuestions(sid, o),
  interp: streamInterp,
  autoAllow: async () => !!(await local.configGet())?.chatAutoAllow,
  ownsSession: claimUnattendedSession,
  isAutoAnswered: (id) => autoAnsweredAsks.has(id),
  log: (...a) => console.log(...a),
  warn: (...a) => console.warn(...a),
  skip: backoffWhileOcQueued("status-reconcile"),
});
const TURN_END_EVENTS = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

// V2 has no event replay: after a reconnect, every session the interpreter
// knows is re-read (running? pending asks?) and its clients told to refetch.
async function resyncAfterReconnect(sessionIds = streamInterp.knownSessionIds()) {
  let active = null;
  try {
    active = new Set(await oc.listActiveSessionIds());
  } catch { /* unknown: leave running flags alone, still ask clients to refetch */ }
  for (const sid of sessionIds) {
    const [permissions, questions] = await Promise.all([
      oc.listPermissions(sid).catch(() => undefined),
      oc.listQuestions(sid).catch(() => undefined),
    ]);
    streamInterp.resync(sid, {
      running: active ? active.has(sid) : undefined,
      permissions,
      questions,
    });
    // The pending-message list is only known by re-reading it (K3).
    await streamInterp.resyncInbox(sid);
  }
}

// One journal line per opencode model-request retry and one outcome line (src/server/modelRetryLog.mjs). It only logs: opencode owns the retrying.
const modelRetryLog = createModelRetryLog({
  kindOf: async (sid) => {
    if (delegateEngine.ownsSession(sid)) return "job";
    const r = await oc.readSession(sid);
    if (r.state !== "found") return "other";
    if (r.session?.metadata?.manta?.routineId) return "routine";
    return r.session?.parentID ? "subagent" : "chat";
  },
});

const isHiddenEvent = createHiddenEventFilter(); // no client gets the events of an `ask` call

/** Everything the pump does with an event once the background jobs', trials' and captured chat questions' own handling is out of the way. */
function pumpRest(raw) {
  if (raw?.type !== "permission.asked") interpretEvent(raw);
  // The turn ended: an ask the box still holds for it that opencode no longer reports is stale.
  if (TURN_END_EVENTS.has(raw?.type)) void statusReconciler.afterTurnEnd(raw.data?.sessionID).catch(() => {});
  // A background result opencode posts to a RETIRED (handed-off) session is relayed to the live end.
  handoffEngine.observeRaw(raw);
  // Delegate engine: raw child creation + execution outcomes (V2 jobs complete
  // from these, not from the adapted lifecycle below).
  delegateEngine.observeRaw(raw).catch((e) => console.warn("[delegate] observeRaw failed:", e?.message ?? e));
  // Routines: forms / permissions / execution outcomes of a routine run's session.
  routinesEngine.observeRaw(raw).catch((e) => console.warn("[routines] observeRaw failed:", e?.message ?? e));
  // Shared knowledge: pins a session to its project at its first prompt; a subagent child inherits its parent's.
  knowledgeEngine.observeRaw(raw);
  // Architect trials: how a test run's session ended
  agentTrials.observeRaw(raw);
  void modelRetryLog.observeRaw(raw); // logs only; never rejects
  for (const evt of lifecycleAdapter.adapt(raw)) {
    // "Idle" proves every earlier submission has been enqueued (command correlation).
    if (evt.type === "session.idle" && evt.properties?.sessionID) {
      commandCorrelator.noteIdle(evt.properties.sessionID);
      boxTimeZone.poke(); // a timezone restart may be owed; this is the moment to re-check
    }
    if (evt.type === "session.deleted" && evt.properties?.sessionID) commandCorrelator.forgetSession(evt.properties.sessionID);
    // A deleted session's provenance tombstone starts its (long) retirement clock: the pruner asks opencode about it next.
    if (evt.type === "session.deleted") noteInternalSessionDeleted(evt.properties?.sessionID);
    // An agent's recorded conversation was deleted: its chat record moves to the newest one left (or goes). Not a user action: logged, never thrown.
    if (evt.type === "session.deleted") agentsEngine.conversationDeleted(evt.properties?.sessionID).catch((e) => console.warn("[agents] couldn't move the chat record off a deleted conversation:", e?.message ?? e));
    // Shared knowledge: a deleted session's capture tracking is dropped (the adapted lifecycle event is the reliable signal).
    if (evt.type === "session.deleted") knowledgeEngine.observeRaw(evt);
    // The chat snippets (widgets) of a deleted conversation go with it: they are kept as long as the conversation exists. Logged, never thrown.
    if (evt.type === "session.deleted") forgetWidgetsOfSession(evt.properties?.sessionID).catch((e) => console.warn("[widgets] couldn't remove the snippets of a deleted conversation:", e?.message ?? e));
    // Its kept attached files too, unless a fork of it names them. What stays or fails here still expires after 30 days (uploads.mjs).
    if (evt.type === "session.deleted") forgetKeptFiles(evt.properties?.sessionID).catch((e) => console.warn("[uploads] couldn't remove the files of a deleted conversation:", e?.message ?? e));
    try {
      observeLifecycleEvent(evt, raw);
    } catch (e) {
      console.warn("[opencode-pump] observer failed:", e?.message ?? e);
    }
  }
  if (raw?.type !== "permission.asked" && !isHiddenEvent(raw)) bus.publish({ kind: "opencode", payload: raw });
}

// A question raised in a session no job and no trial owns (a chat, an agent's conversation, a subagent): stored and answered at once (src/server/chatQuestionCapture.mjs)
const captureChatQuestion = createChatQuestionCapture({
  questions: { captureSession: (form, ctx) => taskQuestions.captureSession(form, ctx) },
  readSession: (id) => oc.readSession(id),
  homeOwnerOf: (directory) => agentsEngine.homeOwnerOf(directory),
  projectOf: questionProjectOf,
});

// A question the box could not capture stays a pending form; if its turn dies with it, the question is still the user's (spec 2026-12-17 §4.D3).
const abortedQuestions = createAbortedQuestionKeeper({ keep: (form) => captureChatQuestion.keepAborted(form) });
// The running-sessions list of the two backstop sweeps (missed questions, foreign resume): a slow read gets 25 s (they have nobody waiting), and one that
// still fails does not blind the tick (src/server/activeSessionsList.mjs).
const backstopActiveSessions = createActiveSessionsList({
  read: () => oc.listActiveSessionIds({ timeoutMs: 25_000 }),
  alsoRunning: () => sessionStatus.runningSessionIds(),
});
// A pending question form the box never captured (a dropped `form.created`, an event stream that was down) is captured within ~2 minutes (spec 2026-12-17 §4.D2).
const missedQuestions = createMissedQuestionSweep({
  listSessionIds: backstopActiveSessions,
  listForms: (sid) => oc.listQuestionForms(sid, { strict: true }),
  isOwned: (sid) => delegateEngine.ownsSession(sid) || agentTrials.ownsSession(sid),
  isCaptured: (formID) => taskQuestions.hasForm(formID),
  capture: async (form) => {
    const captured = await captureChatQuestion(form);
    if (!captured) abortedQuestions.noteUncaptured(form);
    return captured;
  },
  log: console,
});
startPoller(() => pendingAsks.reconcile(), { intervalMs: 60_000, label: "pending-asks-reconcile", immediate: false, skip: backoffWhileOcQueued("pending-asks-reconcile") });
startPoller(() => missedQuestions.run(), { intervalMs: 30_000, label: "missed-question-sweep", immediate: false, skip: backoffWhileOcQueued("missed-question-sweep", { threshold: PRIORITY_QUEUE_THRESHOLD }) });
// Level 1 of the chat supervision tree (spec 2026-12-17 §4.C, src/server/chatSupervisor.mjs): a lead chat whose last turn ended abnormally and that still
// has work in flight is woken (1, 5, 30 min; at its own plan's reset) or reported once to the user's Manta conversation. Reads only what the box holds;
// never calls a model, never picks one.
{
  const loadSupervisorJobs = async () => (await delegateEngine.loadRecordsStrict()) ?? [];
  const mantaItemChats = async () => {
    const projects = trackerEngine.fleetView().projects ?? {};
    const slugs = Object.entries(projects).filter(([, p]) => (p.work?.manta ?? []).some((m) => m.count > 0)).map(([slug]) => slug);
    return slugs.length ? agentsEngine.ledChatsByProject(slugs) : {};
  };
  const supervisorCandidates = createCandidates({
    loadJobs: loadSupervisorJobs,
    listSchedules: () => listJobs(undefined),
    completionOwnerOf: delegateCompletionOwnerOf,
    mantaConversation: async () => (await agentsEngine.leadConversation())?.sessionId ?? null,
    mantaItemChats,
    liveEnd: (sid) => handoffEngine.resolveAdmissionTarget(sid).target,
  });
  chatSupervisor = createChatSupervisor({
    isSupervised: createIsSupervised({ isSupervised: async (sid) => (await agentsEngine.supervisedChat(sid)) ?? (await sideChats.supervisedChat(sid)), loadJobs: loadSupervisorJobs, isRunSession: (sid) => routinesEngine.isRunSession(sid) }),
    readLastEnd: (sid) => oc.readLastTurnEnd(sid),
    pendingWork: createPendingWork({
      loadJobs: loadSupervisorJobs,
      listSchedules: (ids) => listJobs(ids),
      chainOf: (sid) => handoffEngine.chainOf(sid),
      completionOwnerOf: delegateCompletionOwnerOf,
      titleOf: jobDisplayTitle,
      openLine: (sid) => sideChats.openLine(sid),
      // the tracker items waiting on a step only Manta handles, for the project's own lead chat (the chat the tracker posts those steps into)
      trackerItems: async (project, sid) => {
        try {
          if ((await agentsEngine.ledChatsByProject([project]))[project] !== sid) return 0;
          return (trackerEngine.fleetView().projects?.[project]?.work?.manta ?? []).reduce((n, m) => n + m.count, 0);
        } catch (e) {
          console.warn("[supervise] couldn't read the tracker items of", project, e?.message ?? e);
          return 0;
        }
      },
    }),
    deliver: (args) => promptDelivery.deliver(args),
    limitFor: createLimitFor({
      modelOfSession: (sid) => usageStopEngine.modelOfSession(sid),
      seatOf: (sid) => seatAssigner.sessionAssignment(sid)?.assignment?.seatId ?? null,
      classifyLimit: classifyLimitSignal,
      limitOf: (adapterId, seatId, modelID) => providerLimits.limitOf(adapterId, seatId, modelID),
    }),
    // a handed-off chat is never revived (the failed turn its plugin guard leaves behind is not an incident), and one whose handoff is in flight is left alone until it commits or fails
    handoffOf: (sid) => (handoffEngine.successorOf(sid) ? "replaced" : handoffEngine.handoffInFlight(sid) ? "in-flight" : null),
    // a chat the user armed in the usage-stopped list is woken by the usage-resume engine at the reset
    isResumeArmed: (sid) => loadStoppedState().records.some((r) => r?.conversation === sid && r.armed === true),
    mantaConversation: async () => (await agentsEngine.leadConversation())?.sessionId ?? null,
    notify: (a) => void push.fireNotify({ title: a.title, message: a.message, source: "supervisor" }),
    abortSession: (sid) => oc.abortSession(sid),
    boxAbortedAt: (sid) => oc.boxAbortedAt(sid),
    isRunningNow: async (sid) => (await oc.getSessionStatus(sid)) !== "idle",
    isDelivering: (sid) => promptDelivery.isBusy(sid) || promptDelivery.queuedSessions().includes(sid),
    store: createSupervisorStore(), // the user's Stops and each chat's budgets and escalated end survive a restart
    // (side chats too: an end the event stream missed is found)
    candidates: async () => [...(await supervisorCandidates()), ...(await sideChats.workSessions())],
    skipTick: backoffWhileOcQueued("chat-supervisor"),
  });
  chatSupervisor.start();
  // After a restart of OpenCode's process, idle sessions that were waiting on a background command are told it was killed (killedCommandNotices.mjs).
  killedCommandNotices = createKilledCommandNotices({
    opencodeProcess: () => readServeProcess({ supervisor: opencodeService.supervisor }),
    store: createNoticesStore(),
    // the chats with work in flight, and each project's lead chat: one that only waits on a command has no other work
    chats: async () => {
      const slugs = ((await (await openedRegistry())?.list?.()) ?? []).map((p) => p.slug);
      const led = Object.values(await agentsEngine.ledChatsByProject(slugs)).map((sid) => handoffEngine.resolveAdmissionTarget(sid).target);
      return [...new Set([...(await supervisorCandidates()), ...led, ...(await sideChats.workSessions())])];
    },
    jobs: loadSupervisorJobs,
    readCut: (sid, ran) => readCutCommands(sid, { listRawTimeline: (s, o) => oc.listRawTimeline(s, o), listInbox: (s, o) => oc.listInbox(s, o), redactText: redactCommandText }, ran),
    listRunning: () => oc.listActiveSessionIds(),
    sessionDirectory: async (sid) => {
      const r = await oc.readSession(sid);
      if (r.state === "unknown") throw new Error("the session couldn't be read");
      return r.state === "found" ? (r.session?.directory ?? null) : null;
    },
    folderExists: existsSync,
    chatTurn: (sid, send) => chatSupervisor.tell(sid, send),
    userStopped: (sid) => chatSupervisor.userStopped(sid),
    send: (prompt) => handoffEngine.admitPrompt(prompt), // through the handoff admission seam, like every writer
  });
  startPoller(() => killedCommandNotices.check(), { intervalMs: 60_000, label: "killed-commands", immediate: false, skip: backoffWhileOcQueued("killed-commands") });
}
// A "restart" notice in a session while opencode-serve did not restart: another process took it over. Read by a 30 s sweep of the sessions the
// serve is running (the foreign process's notice never reaches the event stream); logged only (src/server/foreignResume.mjs).
const foreignResume = createForeignResumeWatch({
  serveUptimeMs: () => readServeUptimeMs({ supervisor: opencodeService.supervisor }),
  listRunning: backstopActiveSessions,
  readSynthetics: (sid) => oc.listRawTimeline(sid, { type: "synthetic", maxPages: 1, limit: 20 }),
  onForeignResume: (sid) => chatSupervisor?.noteForeignResume(sid), // a wake event and an incident for the chat supervisor
  skipTick: backoffWhileOcQueued("foreign-resume"),
});
foreignResume.start();

// eslint-disable-next-line no-unused-vars
// (every opencode request an event causes is counted under "event-pump" in `[latency] oc-req`, ocSource.mjs)
let onOpencodeEvent; // named: a question from a machine takes the same path (workers.mjs)
const stopOpencodePump = oc.subscribeEvents((onOpencodeEvent = (raw) => runAsOcSource("event-pump", () => {
  // the archive's own comings and goings are not a conversation being deleted or created
  if (historyArchive.swallows(raw)) return;
  pendingAsks.observe(raw);
  // any sign-in ends here once opencode lists the new models, including one made outside Manta
  if (raw?.type === "model.updated") {
    ensureDefaultModel();
    void namedModels.run().catch((e) => console.warn("[named-models] not done yet:", e?.message ?? e));
  }
  locationUnloader.noteEvent(raw);
  abortedQuestions.observe(raw);
  requestsEngine.observeRaw(raw).catch((e) => console.warn("[requests] event bookkeeping failed:", e?.code ?? "unavailable"));
  // (installation.update-available no longer exists on V2; the forwarder stays
  // inert and dedup-gated, so it is a no-op for every event.)
  const forwardedUpdate = forwardOpencodeUpdate(raw);
  if (forwardedUpdate) bus.publish(forwardedUpdate);
  // Box-side stream interpretation (BET-551 / §17): derive interpreted events
  // from the raw opencode stream and publish them on the SAME bus (no second
  // stream/endpoint). Consumers demux by `kind:"stream"`. `permission.asked`
  // is the one exception: it is interpreted inside the trust-mode branch of
  // observeLifecycleEvent, only when the user actually has to act on it.
  // Command correlation reads the RAW enqueue, before the interpreter (§3).
  if (raw?.type === "session.inbox.enqueued") {
    try {
      commandCorrelator.observeEnqueued(raw.data?.sessionID, raw.data?.inboxID, raw.data?.item?.type);
    } catch (e) {
      console.warn("[command-origins] observeEnqueued failed:", e?.message ?? e);
    }
  }
  // A background job cannot wait on a person (spec 2026-11-14 A5): a question form raised in one of its sessions is
  // never interpreted, published or pushed. A specialist's task asking in its own session has it captured as the decision
  // (the task ends "needs a decision", spec 2026-11-24-ask-user-tool.md); any other is rejected. (The model learns why from its opening prompt.)
  // A trial run of a drafted agent has no user: its question is recorded and answered by the server, never shown or pushed.
  if (raw?.type === "form.created" && isQuestionForm(raw.data?.form) && agentTrials.ownsSession(raw.data.form.sessionID)) {
    void agentTrials.handleQuestion(raw.data.form).catch((e) => console.warn("[agent-trials] handling a test run's question failed:", e?.message ?? e));
    return;
  }
  // Any other question does not stop its session either (spec 2026-12-15): a job's (its own session or one below it) is the job's; any other is
  // stored, its form answered at once with a note, and the user's answer arrives later as a message. A capture that fails takes the old path: the
  // form stays pending and is shown as before.
  if (raw?.type === "form.created" && isQuestionForm(raw.data?.form)) {
    const form = raw.data.form;
    const captureAsChat = () =>
      captureChatQuestion(form)
        .catch((e) => {
          console.warn("[task-questions] capturing a chat's question failed (it stays pending):", e?.message ?? e);
          return false;
        })
        .then((captured) => {
          if (!captured) {
            abortedQuestions.noteUncaptured(form); // if its turn dies with it unanswered, the question is stored then
            pumpRest(raw); // the old path: shown as a pending question, exactly as before
          }
        });
    void delegateEngine
      .takeQuestion(form)
      .then((taken) => (taken ? undefined : captureAsChat()))
      .catch((e) => console.warn("[delegate] handling a background job's question failed:", e?.message ?? e));
    return;
  }
  pumpRest(raw);
})), {
  // Enqueues may have been missed: open command windows can no longer prove
  // anything, and an in-flight inbox hydration is stale.
  onDisconnect: () => {
    pendingAsks.invalidate(); // events may have been missed: Needs you reads opencode until the reconnect has reconciled
    foreignResume.onDisconnect();
    commandCorrelator.noteDisconnect();
    streamInterp.inboxDisconnected();
  },
  // A (re)connect starts several re-reads at once (resync, requests, supervisor, reconcile, hydrate, delegate, routines): together they get a
  // few requests in flight, not one burst of everything the box knows (ocSource.mjs).
  onConnect: ({ reconnect }) => runAsOcSource("opencode-reconnect", () => {
    pendingAsks.connected(); // before the reconcile: a pass that started while the stream was down can't vouch for the index
    void pendingAsks.reconcile(); // never rejects
    foreignResume.onConnect();
    conversationWork.reset();
    // a turn OpenCode cut while it restarted says no idle: what waits behind it (a wake included) is released now, not in ten minutes
    if (reconnect) void promptDelivery.sweepStale({ all: true });
    void killedCommandNotices?.check(); // a reconnect may be a new OpenCode process: what it killed is told (never rejects)
    // Shell results posted while nothing was listening, to a chat since handed off, have no other way to the chat that continues it.
    handoffEngine.relayMissedShellResults().catch((e) => console.warn("[handoff] missed shell results failed:", e?.message ?? e));
    void chatSupervisor?.noteReconnect(); // the first connect and every reconnect: look at the chats the box has work for (it never saw them end)
    requestsEngine.reconnect().catch((e) => console.warn("[requests] reconnect failed:", e?.code ?? "unavailable"));
    // Every connect (the first too) then reconciles with opencode: after a restart the box knows no sessions yet, so
    // this is what finds the running turns and pending asks it would otherwise never hear about.
    const resynced = reconnect
      ? resyncAfterReconnect().catch((e) => console.warn("[opencode-pump] resync failed:", e?.message ?? e))
      : Promise.resolve();
    void resynced.then(() => statusReconciler.run({ reason: reconnect ? "reconnect" : "connect" }));
    // Events may have been missed: every job's live picture (tools, descendants) is rebuilt from reads by the next sweep.
    if (reconnect) void delegateEngine.onStreamReconnect().catch((e) => console.warn("[delegate] liveness reset failed:", e?.message ?? e));
    // The running set and the parent edges are rebuilt from opencode's own reads (no replay on V2).
    void sessionStatus.hydrate().catch((e) => console.warn("[session-status] hydration failed:", e?.message ?? e));
    // Events may have been missed while disconnected (or before the first
    // connect): re-check every unfinished V2 job from authoritative reads.
    delegateEngine.reconcileV2().catch((e) => console.warn("[delegate] reconnect reconciliation failed:", e?.message ?? e));
    // Same for routine runs (their execution outcome may have been missed).
    routinesEngine.onReconnect().catch((e) => console.warn("[routines] reconnect reconciliation failed:", e?.message ?? e));
  }, { cap: DEFAULT_POLLER_CAP }),
});

statusReconciler.start();

const PORT = Number(process.env.MANTA_MOBILE_PORT ?? 8787);
const HOST = process.env.MANTA_MOBILE_HOST ?? "0.0.0.0";
const TAILNET_HOST = process.env.MANTA_TAILNET_HOST ?? "";

// ---------- static file serving ----------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".m4v": "video/x-m4v",
  ".webmanifest": "application/manifest+json",
};

async function serveFile(res, filePath, fallbackStatus = 404) {
  try {
    const s = await stat(filePath);
    if (!s.isFile()) throw new Error("not a file");
    const data = await readFile(filePath);
    const ext = extname(filePath);
    // HTML entry point + manifest are unhashed and must NEVER be cached, or an
    // installed iOS PWA keeps booting a stale bundle that references old asset
    // hashes — features land server-side but the phone never sees them.
    // `no-cache` only forces revalidation, and with no ETag/Last-Modified the
    // WKWebView sometimes serves its snapshot anyway; `no-store` is the
    // belt-and-suspenders that guarantees a fresh fetch on every launch.
    // sw.js is also unhashed AND its updates must propagate immediately —
    // Cloudflare otherwise edge-caches .js for hours, delaying SW updates.
    // Vite's JS/CSS are content-hashed (immutable), so they stay cacheable.
    const base = filePath.split("/").pop() ?? "";
    const noStore =
      ext === ".html" || ext === ".webmanifest" || base === "sw.js";
    res.writeHead(200, {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": noStore
        ? "no-store, must-revalidate"
        : "no-cache",
      "content-length": data.length,
    });
    res.end(data);
  } catch {
    res.writeHead(fallbackStatus, { "content-type": "text/plain" });
    res.end(fallbackStatus === 404 ? "not found" : "error");
  }
}

function safeJoin(root, sub) {
  const target = normalize(join(root, sub));
  if (!target.startsWith(root)) return null; // path traversal guard
  return target;
}

// Drain a request body into a single Buffer, capped at `limit` bytes. Shared
// by every body reader below (single source of truth for the read-up-to-N /
// reject + destroy on overflow loop). On overflow it rejects with "body too
// large" and destroys the request so the excess bytes aren't buffered and the
// connection is freed.
function readBodyChunks(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Read a request body, capped at 64KB (push subscriptions are ~1KB; the cap
// guards against a runaway/hostile body).
//   parse=true  → JSON.parse the bytes (the common path for /api/* POSTs).
//   parse=false → return the EXACT UTF-8 string (webhook delivery needs the
//                 raw bytes to recompute the HMAC; parsing + re-serializing
//                 would change whitespace).
function readBody(req, { parse = true, limit = 64 * 1024 } = {}) {
  return readBodyChunks(req, limit).then((buf) => {
    const raw = buf.toString("utf-8");
    if (!parse) return raw;
    const trimmed = raw.trim();
    if (!trimmed) return {};
    return JSON.parse(trimmed);
  });
}

// JSON-parse variant. Thin shim kept for the /api/* call sites so each one
// reads as `await readJsonBody(req)` instead of `await readBody(req, { parse: true })`.
const readJsonBody = (req, limit) => readBody(req, { parse: true, limit });
// Raw-bytes variant for webhook HMAC. Thin shim — see `readBody` for why we
// need exact bytes (parsing + re-serializing would change whitespace).
const readRawBody = (req, limit) => readBody(req, { parse: false, limit });

// Raw BINARY body for octet-stream uploads (voice audio). Returns the exact
// Buffer via readBodyChunks. Unlike readBody its parse:false path coerces to a
// UTF-8 string, which would mangle audio bytes — so it keeps its own Buffer
// contract. Capped so a hostile/runaway body can't OOM the box; 16 MB
// comfortably covers a 5-minute opus/webm clip.
function readRawBuffer(req, limit = 16 * 1024 * 1024) {
  return readBodyChunks(req, limit);
}

// ---------- tiny HTTP helpers ----------
//
// respondJson — write a JSON response (the most common response shape in this
// file). Pulling it out eliminates verbatim writeHead+end boilerplate that
// the duplication-gate flagged across JSON-shaped handlers — every
// JSON-shaped handler in this file now goes through here. Status code +
// body shape stay identical to the inline versions they replace.
//
// requireLoopback — gate a handler on the loopback-direct check (currently
// used by /auth/pair). Returns true (proceed) when the request is
// loopback-direct; on a non-loopback caller it writes the standard 403 and
// returns false, so the caller MUST `return` immediately. The error message
// is passed in so each endpoint can phrase the rejection for its own
// surface. The check itself is unchanged (isLocalDirectRequest in auth.mjs)
// — this is a pure refactor, the loopback gate's semantics are preserved
// bit-for-bit.
function respondJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

// /api/peek + /api/download handlers with the real route logic in
// src/server/peek.mjs (tested directly in peek.test.mjs — no mock). Both read
// through the shared file-access policy (filePath.mjs), injected
// here with the real fs/homedir.
const { openPath } = createFilePath({ homedir });
const peekHandler = createPeekHandler({ openPath, pipeline, MIME });
const handleDownload = createDownloadHandler({ openPath, pipeline });

// /api/projects handler with the real route logic in src/server/projectsRoute.mjs
// (tested directly in projectsRoute.test.mjs — BET-1458, the BET-1454
// safe-error contract). Injected with the live tmux listing.
const projectsHandler = createProjectsHandler({ listProjects: tmux.listProjects });

function requireLoopback(req, res, errorMessage) {
  if (
    isLocalDirectRequest({
      remoteAddress: req.socket?.remoteAddress,
      headers: req.headers,
    })
  ) {
    return true;
  }
  respondJson(res, 403, { error: errorMessage });
  return false;
}

// ---------- uploads ----------
//
// Layout: ~/.manta-uploads/<session>/<ts>/<file>. A server-side poller
// (`startUploadCleanupPoller` above, src/server/uploads.mjs) sweeps this dir
// hourly, deleting batch dirs older than `uploadCleanupHours` (box config,
// default 24, 0 disables) and pruning empty session dirs. Client sends one
// request per file with raw bytes; filename + batch id come in headers. No
// multipart parser.

const UPLOAD_ROOT = uploadRoot();
// POST /api/upload handler — the real route logic lives in src/server/uploadRoute.mjs
// (extracted BET-1460 on the projectsRoute.mjs pattern; tested in uploadRoute.test.mjs).
// Injected with the box's upload root (~/.manta-uploads).
const uploadHandler = createUploadHandler({ uploadRoot: UPLOAD_ROOT });
// OS-kill diagnostics the iOS app forwards from MetricKit (stored on the box; retention swept on write and hourly).
const iosDiagnostics = createIosDiagnosticsHandler();
const cpuProfileRoute = createCpuProfileRoute({ capture: (r) => stopBlockProfiler.capture(r), list: () => listProfiles(cpuProfileDir), dir: cpuProfileDir, readJsonBody: (req) => readJsonBody(req), respondJson });
startPoller(() => iosDiagnostics.sweep(), { intervalMs: 60 * 60 * 1000, label: "ios-diagnostics", immediate: false });
const handoffHandler = createHandoffHandler({ engine: handoffEngine, readJson: (req) => readJsonBody(req) });

// ---------- voice notes (BET-834) ----------
//
// POST /api/voice?session=<opencodeSessionId>
//   Raw audio bytes (application/octet-stream) + headers x-mime, x-duration-ms,
//   x-peaks (base64). Server writes the file then transcribes in one round
//   trip — the client must not upload and transcribe separately. Then stores
//   the note and replies { id, transcript, durationMs, expiresAt }.
//   Optional x-note-id (32 hex): sending the same recording again stores one note.
//
// GET /api/voice/<id>
//   Streams the audio with the record's mime + Cache-Control: private.
//   404 when unknown / expired / file gone (file-gone prunes the record).
//
// POST /api/voice/<id>/retry
//   Re-runs transcription for a record whose transcript is empty.
//   404 unknown/expired, 409 if the retry fails again.
async function handleVoiceUpload(req, res, url) {
  const sessionId = url.searchParams.get("session");
  let bytes;
  try {
    bytes = await readRawBuffer(req);
  } catch {
    return respondJson(res, 413, { error: "audio body too large" });
  }
  const cfg = await local.configGet();
  const mime = typeof req.headers["x-mime"] === "string" ? req.headers["x-mime"] : "audio/webm";
  const durationMs = Number(req.headers["x-duration-ms"] ?? 0) || 0;
  const peaks = typeof req.headers["x-peaks"] === "string" ? req.headers["x-peaks"] : "";
  const noteId = typeof req.headers["x-note-id"] === "string" ? req.headers["x-note-id"] : undefined;
  const result = await uploadVoiceNote(
    {
      sessionId,
      mime,
      durationMs,
      peaks,
      bytes,
      noteId,
      ttlHours: cfg.voiceNoteTtlHours ?? undefined,
      apiKey: cfg.groqApiKey,
      model: cfg.voiceTranscriptionModel,
    },
  );
  if (!result.ok) {
    const body = result.status === 409 ? { error: result.error, id: result.record?.id } : { error: result.error };
    return respondJson(res, result.status, body);
  }
  const { record } = result;
  return respondJson(res, 200, {
    id: record.id,
    transcript: record.transcript,
    durationMs: record.durationMs,
    expiresAt: record.expiresAt,
  });
}

async function handleVoicePlayback(req, res, id) {
  const playback = await resolvePlayback(id);
  if (!playback.ok) return respondJson(res, playback.status, { error: "not found" });
  res.writeHead(200, {
    "content-type": playback.note.mime || "audio/webm",
    "content-length": String(playback.bytes.length),
    "cache-control": "private, max-age=3600",
  });
  res.end(playback.bytes);
}

async function handleVoiceRetry(req, res, id) {
  const cfg = await local.configGet();
  const result = await retryTranscript(id, {
    apiKey: cfg.groqApiKey,
    model: cfg.voiceTranscriptionModel,
  });
  if (!result.ok) {
    return respondJson(res, result.status, { error: result.error });
  }
  return respondJson(res, 200, { id, transcript: result.transcript });
}

// ---------- HTTP ----------

const handleRequest = async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const path = url.pathname;
  trackHttpLatency(req, res, path);

  // The Capacitor shell loads from http://localhost and calls this server
  // cross-origin. Allow any origin (the server is the user's own box) and
  // answer CORS preflight so the mobile WebView's fetch() isn't blocked.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  // `*` covers every custom header a client sends (x-filename on uploads;
  // x-mime / x-duration-ms / x-peaks on voice notes) so this can never drift
  // behind a new route again. `Authorization` is NOT covered by the wildcard
  // per the Fetch spec and must stay listed by name. The wildcard is only
  // honoured for non-credentialed requests — every client here sends the box
  // token in an Authorization header, never a cookie.
  res.setHeader("Access-Control-Allow-Headers", "*, Authorization");
  res.setHeader("Access-Control-Max-Age", "600");
  // Exact private ticket GETs and ticket preflights run before generic CORS,
  // bearer and upgrade gates; the handler removes inherited grants/cookies.
  if (await requestArtifacts.beforeAuth(req, res, url)) return;
  // Minting a pairing code is never a cross-origin request: no CORS grant on this route, so a page can't pass the preflight
  // that its custom header would need (and the response is never readable by a page).
  if (path === "/auth/pair") {
    for (const h of ["Access-Control-Allow-Origin", "Access-Control-Allow-Methods", "Access-Control-Allow-Headers", "Access-Control-Max-Age"]) res.removeHeader(h);
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  // ---------- Auth pairing handshake (UNAUTHENTICATED, rate-limited) ----------
  // POST   /auth/pair            → {pairing_code, box_id, expiresAt}   (header `X-Manta-Pair: 1`, `Authorization: Bearer <box token>`, no Origin; GET → 405, no/wrong token → 401)
  //                                Mint a one-time, ~5-min code. The desktop
  //                                shows it (and encodes box_id+code in a QR
  //                                for mobile).
  // POST   /auth/claim {pairing_code, device_id?, name?} → {box_token, box_id, device_id}
  //                                Exchange a valid code for a device credential.
  //                                One-time; 403 on wrong/expired/reused code.
  //                                A claim carrying `device_id` OR `name`
  //                                provisions/resumes a DISTINCT device; a bare
  //                                claim → legacy primary token. A stray
  //                                `verify` field is ignored (unread).
  // POST   /auth/check {pairing_code} → {box_id}
  //                                NON-consuming validation for the /pair web
  //                                page; the code stays claimable (BET-699).
  // DELETE /auth/revoke           → 200 on success; 400/401 on bad token.
  //                                "Remove this box from the device that holds
  //                                the current box_token" (BET-357 §2). Mints
  //                                a fresh identity and clears the pairing
  //                                cache so the next device must pair again.
  // These are the ONLY pre-token surface, so they're the brute-force target and
  // are throttled by a shared token-bucket limiter (per client IP). See auth.mjs.
  if (
    path === "/auth/pair" ||
    path === "/auth/claim" ||
    path === "/auth/check" ||
    path === "/auth/revoke"
  ) {
    const ip =
      (typeof req.headers["x-forwarded-for"] === "string" &&
        req.headers["x-forwarded-for"].split(",")[0].trim()) ||
      req.socket?.remoteAddress ||
      "unknown";
    if (!authRateLimit(ip)) {
      respondJson(res, 429, { error: "rate limited" });
      return;
    }
    try {
      if (path === "/auth/pair") {
        const refusal = pairMintRefusal({ method: req.method, headers: req.headers, boxToken: boxAuth.box_token });
        if (refusal) {
          if (refusal.allow) res.setHeader("Allow", refusal.allow);
          respondJson(res, refusal.status, { error: refusal.error });
          return;
        }
        // Minting a code is LOCAL-ONLY and needs the box token (the `manta pair` CLI, run on the box;
        // `ssh <box> '~/.local/bin/manta pair'` from elsewhere). Remote-reachable minting would let anyone claim the box_token in two
        // requests. Loopback alone is insufficient — cloudflared proxies public
        // traffic from 127.0.0.1 — so also reject proxy-injected forwarding
        // headers. See isLocalDirectRequest in auth.mjs (reused via
        // requireLoopback below).
        if (
          !requireLoopback(
            req,
            res,
            "pairing codes can only be minted from the server itself (run `manta pair` locally)",
          )
        ) {
          return;
        }
        const result = authEngine.pair();
        respondJson(res, 200, {
          pairing_code: result.pairing_code,
          box_id: result.box_id,
          expiresAt: result.expiresAt,
        });
        return;
      }
      if (req.method === "POST" && path === "/auth/claim") {
        const body = await readJsonBody(req);
        // Accept both `pairing_code` and the shorter `code` spelling emitted
        // by the mobile QR / deep-link payload — coalesce so both work.
        const pairing_code = body?.pairing_code ?? body?.code;
        // Optional per-device identity (BET-490): a client that already holds
        // a device_id resumes its entry (same distinct token) instead of
        // minting a new device. A claim with no device_id returns the shared
        // primary box_token exactly as before (back-compat).
        const device_id = body?.device_id ?? body?.deviceId ?? null;
        const name = body?.name ?? null;
        // A stray `verify` field (old clients) is intentionally not read — the
        // claim keys on device_id/name instead (see authEngine.claim).
        const result = authEngine.claim({ pairing_code, device_id, name });
        if (!result.ok) {
          respondJson(res, result.status ?? 400, { error: result.error });
          return;
        }
        respondJson(res, 200, {
          box_token: result.box_token,
          box_id: result.box_id,
          device_id: result.device_id ?? null,
        });
        return;
      }
      if (req.method === "POST" && path === "/auth/check") {
        const body = await readJsonBody(req);
        const pairing_code = body?.pairing_code ?? body?.code;
        const result = authEngine.check({ pairing_code });
        if (!result.ok) {
          respondJson(res, result.status ?? 400, { error: result.error });
          return;
        }
        respondJson(res, 200, { box_id: result.box_id });
        return;
      }
      if (req.method === "DELETE" && path === "/auth/revoke") {
        await handleAuthRevoke({ req, url, res, authEngine, respondJson, parseBearer });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): desktop main classifies outcomes to fixed copy (unpair.mjs) — raw is a debug aid.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // GET /pair* — box-served onboarding page (auth-exempt like /auth/claim:
  // it IS the pairing entry point, and the code travels in the URL fragment
  // which never reaches the server). See pairPage.mjs.
  if (req.method === "GET" && path === "/pair") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(readPairAsset("pair.html"));
    return;
  }
  if (req.method === "GET" && path === "/pair/logo.png") {
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=86400",
    });
    res.end(readPairAsset("pair-logo.png"));
    return;
  }
  if (req.method === "GET" && path === "/pair/qr.png") {
    const query = Object.fromEntries(url.searchParams);
    const v = validatePairQrQuery(query);
    if (!v.ok) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: v.error }));
      return;
    }
    const png = await renderPairQr(v.payload);
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
    });
    res.end(png);
    return;
  }

  // ---------- Hosted pages (PUBLIC, sandboxed) ----------
  // GET /pages/<sub>  or  GET /pages/<sub>/   — one index.html per page.
  // Pages share an origin with the SPA, so the response headers (sandbox CSP
  // without allow-same-origin) put the document in an opaque origin: its
  // scripts can't read localStorage or send credentialed same-origin requests
  // and therefore can't reach the box_token. The route is auth-exempt (see
  // isExemptPath) — a visitor by definition holds no token. See
  // src/server/servePage.mjs.
  if (req.method === "GET" && path.startsWith("/pages/")) {
    const sub = path.slice("/pages/".length).replace(/\/+$/, "");
    if (!sub || sub.includes("/") || !isValidSubdomain(sub)) {
      respondJson(res, 404, { error: "not found" });
      return;
    }
    const result = await readPage(sub);
    if (!result.ok) {
      respondJson(res, 404, { error: `page "${sub}" not found` });
      return;
    }
    res.writeHead(200, pageResponseHeaders());
    res.end(result.html);
    return;
  }

  // ---------- Inline widgets (PUBLIC, sandboxed) ----------
  // GET /widgets/<id>  or  GET /widgets/<id>/  — one index.html per widget.
  // The widget's CSP (WIDGET_CSP) sandboxes the document into an opaque
  // origin with no network (`connect-src 'none'`) and no same-origin, so a
  // malicious widget cannot read the box_token nor exfiltrate anything. The
  // route is auth-EXEMPT (see isExemptPath): an iframe/webview cannot send an
  // `Authorization` header, and the id is 256 bits of unguessable entropy, so
  // a visitor by definition holds no token and cannot guess one. NEVER put the
  // box token in the widget URL — a widget's own scripts can read
  // `document.location`, which would hand the model's HTML the user's box
  // credentials. See src/server/widgets.mjs.
  if (req.method === "GET" && path.startsWith("/widgets/")) {
    await widgetView(res, path);
    return;
  }

  // ---------- Pages delivered to the app (frame requests, or an authenticated client) ----------
  // GET /artifact-pages/<id>: a page artifact's document, with the widget CSP. Like /widgets/<id> the 256-bit id is the secret (the frame of the app sends no Authorization header, and the box token is never in the
  // URL), and `Sec-Fetch-Dest` is defence in depth: a request that says it is not for a frame is a 403 unless it carries a valid token; one that says nothing (a browser omits it on a non-trustworthy http origin: a
  // Tailscale box) is served.
  // See src/server/work/pageStore.mjs.
  if (req.method === "GET" && path.startsWith(PAGE_ROUTE_PREFIX)) {
    await artifactPageView(req, res, path);
    return;
  }

  // The user's own servers: a one-time code or the server's own credential on every route (ownServers.mjs).
  if (ownServers.handle(req, res, path)) return;

  // A machine's worker: passed through unread; the coordinator's own token check decides (workers.mjs).
  if (workers.pipeHttp(req, res, path)) return;

  // ---------- Auth gate ----------
  // Every route below this line requires a valid box_token, EXCEPT the public
  // webhook delivery leg (/hook/<token>, self-authenticated via its own
  // token+HMAC). /auth/* handled above; OPTIONS handled above. When the gate is
  // disabled (MANTA_AUTH_DISABLED=1) authorize() allows everything.
  {
    // The HTTP /events route can also be consumed as an EventSource (SSE) by a
    // non-WS client, which likewise can't set an Authorization header — so honor
    // the ?token= fallback here too, scoped to /events ONLY. Every other
    // route ignores ?token= and still requires a real Bearer header.
    const gate = authEngine.authorize({
      method: req.method,
      path,
      authorization: authorizationForRequest(
        path,
        req.headers["authorization"],
        url.searchParams.get("token"),
      ),
    });
    if (!gate.ok && !workers.authorizes(req)) {
      res.writeHead(gate.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: gate.error }));
      return;
    }
  }

  // ---------- Upgrade mode + upgrade API (K3) ----------
  // While the V1 → V2 upgrade runs, every route except auth, version, the upgrade API, the event
  // stream and push answers 503; GET /api/upgrade + POST …/retry|rollback live here too.
  if (await upgradeRoutes.handle(req, res, path)) return;

  // ---------- Auth status (AUTHENTICATED) ----------
  // GET /auth/status → {authenticated:true, box_id, enforced}
  // Reaching here means the gate already passed, so the caller is authenticated
  // (or the gate is disabled). Lets a paired client confirm its token still works.
  if (req.method === "GET" && path === "/auth/status") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        authenticated: true,
        box_id: authEngine.box_id,
        enforced: authEngine.enforce,
      }),
    );
    return;
  }

  // ---------- Linked-device list (AUTHENTICATED) ----------
  // GET /auth/devices → { box_id, devices: [{device_id, name, last_seen, created_at, primary, current}] }
  // `current` is true on the one row matching the caller's own bearer.
  // Reaching here means the gate passed, so the caller holds a live device
  // token. Serves §6.3's linked-device list (with last_seen) so the desktop
  // (Stage 5) and any paired device can render the alert + revoke one-tap.
  // NEVER exposes tokens — only per-device public metadata.
  if (req.method === "GET" && path === "/auth/devices") {
    respondJson(res, 200, {
      box_id: authEngine.box_id,
      // WS11 D3 (X6): sorted (this device first, then most recently active) with `revocable`.
      devices: devicesView(authEngine.listDevices({ currentToken: parseBearer(req.headers["authorization"]) })),
    });
    return;
  }

  // ---------- Server version (AUTHENTICATED) ----------
  // GET /api/version → { version }
  //
  // Returns the repo's package.json version (read once at startup above, held
  // in `SERVER_VERSION` so per-request IO never happens). The renderer hits
  // the SAME value via the `server:version` RPC channel (in-process, no HTTP
  // round-trip); this REST surface exists for curl / integration tests +
  // future non-renderer clients. Display-only foundation — the BET-181
  // gating / banner / force-update logic lives behind this once skew is
  // visible.
  if (req.method === "GET" && path === "/api/version") {
    writeVersionResponse(res, { version: SERVER_VERSION, opencodeVersion: OPENCODE_VERSION });
    return;
  }

  if (req.method === "GET" && path === "/events") {
    return handleEventsRequest(legacyQuestions.busFor(req.headers["user-agent"]), req, res);
  }
  if (req.method === "POST" && path.startsWith("/rpc/")) {
    const channel = decodeURIComponent(path.slice("/rpc/".length));
    if (await requestArtifacts.proxyRpc(req, res, channel, rpcHandlers)) return;
    return handleRpcRequest(legacyQuestions.handlersFor(rpcHandlers, channel, req.headers["user-agent"]), channel, req, res);
  }

  if (req.method === "GET" && path === "/api/projects") {
    return projectsHandler(req, res);
  }
  if (await requestsRoute(req, res, url)) return;
  if (await asksRoute(req, res, url)) return;
  if (await sideChats.lineRoute(req, res, url)) return;
  if (await trackerRoute(req, res, url)) return;
  if (await requestArtifacts.tools(req, res, url)) return;

  if (req.method === "POST" && path === "/api/upload") {
    return uploadHandler(req, res, url);
  }

  if (req.method === "POST" && path === "/api/diagnostics/ios") {
    return iosDiagnostics.handle(req, res);
  }
  if (await cpuProfileRoute(req, res, url)) return;

  // Auto-handoff REST routes (§11); the rpc channels twin them (rpc.mjs).
  if (await handoffHandler(req, res, url)) return;

  if (req.method === "GET" && path === "/api/download") {
    return handleDownload(req, res, url);
  }

  // ---------- Voice notes (BET-834) ----------
  // POST /api/voice?session=<sid>       — raw audio bytes → store + transcribe
  // GET  /api/voice/<id>                — stream the audio back
  // POST /api/voice/<id>/retry          — re-run transcription
  // The id segment is validated against /^[a-f0-9]{32}$/ by the regex BEFORE
  // touching the filesystem — that regex is the path-traversal guard.
  const voiceRoute = path.match(
    /^\/api\/voice(?:\/([a-f0-9]{32}))?(?:\/(retry))?$/,
  );
  if (voiceRoute) {
    const [, vId, vAction] = voiceRoute;
    if (req.method === "POST" && !vId) return handleVoiceUpload(req, res, url);
    if (!vId) return respondJson(res, 404, { error: "not found" });
    if (req.method === "GET" && !vAction) return handleVoicePlayback(req, res, vId);
    if (req.method === "POST" && vAction === "retry") return handleVoiceRetry(req, res, vId);
    return respondJson(res, 404, { error: "not found" });
  }

  // ---------- File peek (HTTP-mode desktop) ----------
  // GET /api/peek?path=<url-encoded-absolute-path>
  // Streams the file bytes back to the caller. The desktop main process
  // fetches this, writes to a temp file, and opens with shell.openPath.
  // Path is resolved against the caller's home dir (~ expansion) and
  // constrained to stay inside it (path-traversal guard). Content-Type is
  // inferred from the file extension; falls back to application/octet-stream.
  // Supports single byte ranges (206/416, `accept-ranges: bytes`); absent,
  // unparseable, or multi-range headers serve the whole file (200). The logic
  // lives in src/server/peek.mjs so it is tested directly, not via a mock.
  if ((req.method === "GET" || req.method === "HEAD") && path === "/api/peek") {
    await peekHandler(req, res, url);
    return;
  }

  // ---------- Scheduled prompts ----------
  // POST   /api/schedule        body {cron, prompt, recurring, label, sessionID,
  //                             directory} → {id, cron, recurring} (400 bad cron)
  // GET    /api/schedule?sessionID=  → {jobs:[...]} (filtered when sessionID set)
  // DELETE /api/schedule?id=     → {deleted:bool}
  // Created by the remote AI's global opencode `schedule` tool; listed/deleted
  // by the ScheduledTasksCard UI (via schedule:* window.api channels → rpc.mjs).
  // Store mutations publish a `schedule.updated` bus event so the card
  // refetches live.
  if (path === "/api/schedule") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await createJob(
          {
            cron: body?.cron,
            prompt: body?.prompt,
            recurring: body?.recurring,
            label: body?.label,
            sessionID: body?.sessionID,
            directory: body?.directory,
          },
          BUS_PUBLISH_DEPS,
        );
        if (!result.ok) {
          respondJson(res, 400, { error: result.error });
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: result.job.id,
            cron: result.job.cron,
            recurring: result.job.recurring,
          }),
        );
        return;
      }
      if (req.method === "GET") {
        const sessionID = url.searchParams.get("sessionID") || undefined;
        // Include the jobs of the session's auto-handoff chain (they fire into this session).
        const jobs = await listJobs(sessionID ? handoffEngine.chainOf(sessionID) : undefined);
        respondJson(res, 200, { jobs });
        return;
      }
      if (req.method === "DELETE") {
        await handleApiDelete(req, url, res, deleteJob);
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): schedule opencode tool — relays the message to the model (the card UI reads via /rpc).
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Shared knowledge (AI tools: knowledge_note / knowledge_search / knowledge_read + the briefing hook) ----------
  // POST /api/knowledge/notes | GET /api/knowledge/search | GET /api/knowledge/page |
  // GET /api/knowledge/briefing | POST /api/knowledge/briefing/ack | POST /api/knowledge/briefing/reset.
  // Consumer is the model (class-2 errors); the desktop card uses the `knowledge:*` rpc channels. Spec §11.2.
  if (path.startsWith("/api/knowledge/")) {
    await handleKnowledgeRoute({ engine: knowledgeEngine, req, res, path, url, readJsonBody, respondJson, offBox: workers.authorizes(req) });
    return;
  }

  // ---------- Routines (AI tools: docs/opencode-plugins-v2/manta/tools/routines.ts) ----------
  // POST   /api/routines/report   body {sessionID, outcome, title, summary, body?, memory?, items?, escalate?, needsBox?} → {ok, rerun?}; also open to a task's machine
  // POST   /api/routines          body RoutineInput (kind: "digest"|"watch") + {sessionID, directory?} → {routine}
  // GET    /api/routines          → {routines:[{id,name,cron,enabled,kind,nextRunAt,lastRun}]}
  // PATCH  /api/routines/:id      body partial RoutineInput                       → {routine}
  // DELETE /api/routines/:id      → {deleted}
  // POST   /api/routines/:id/run  → {run, alreadyQueued}
  // Consumer is the model (class-2 errors: raw 400/500 bodies); the desktop UI uses the
  // `routines:*` rpc channels instead. Engine: src/server/routines.mjs.
  // Every write carries the calling `sessionID`: a project's chat changes its own project's routines only (403 {error}).
  if (path === "/api/routines" || path.startsWith("/api/routines/")) {
    try {
      const idMatch = path.match(/^\/api\/routines\/([0-9a-f]{8})(\/run)?$/);
      if (path === "/api/routines/report" && req.method === "POST") {
        const body = await readJsonBody(req);
        respondJson(res, 200, await routinesEngine.report(body ?? {}));
        return;
      }
      // true when the call was refused (and answered)
      const outside = async (call) => {
        const error = await routineToolRefusal({ routines: routinesEngine, refusalOf: agentsEngine.routineScopeRefusal, ...call });
        if (error) respondJson(res, 403, { error });
        return !!error;
      };
      if (path === "/api/routines" && req.method === "POST") {
        const body = (await readJsonBody(req)) ?? {};
        if (await outside({ sessionID: body.sessionID, directory: body.directory, done: "scheduled" })) return;
        const routine = await routinesEngine.create(body, { runtimeSessionID: typeof body.sessionID === "string" ? body.sessionID : undefined, tool: true });
        respondJson(res, 200, { routine });
        return;
      }
      if (path === "/api/routines" && req.method === "GET") {
        respondJson(res, 200, { routines: await routinesEngine.list() });
        return;
      }
      if (idMatch && !idMatch[2] && req.method === "PATCH") {
        const { sessionID, ...patch } = (await readJsonBody(req)) ?? {};
        if (await outside({ sessionID, id: idMatch[1], directory: patch.directory, done: "changed" })) return;
        respondJson(res, 200, { routine: await routinesEngine.update(idMatch[1], patch, { tool: true }) });
        return;
      }
      if (idMatch && !idMatch[2] && req.method === "DELETE") {
        if (await outside({ sessionID: (await readJsonBody(req))?.sessionID, id: idMatch[1], done: "removed" })) return;
        respondJson(res, 200, await routinesEngine.remove(idMatch[1]));
        return;
      }
      if (idMatch && idMatch[2] && req.method === "POST") {
        if (await outside({ sessionID: (await readJsonBody(req))?.sessionID, id: idMatch[1], done: "started" })) return;
        respondJson(res, 200, await routinesEngine.runNow(idMatch[1], { trigger: "ai" }));
        return;
      }
      respondJson(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof RoutineError) {
        respondJson(res, e.status, { error: e.message });
        return;
      }
      // class-2 (BET-1460): routine_* opencode tools — relays the message to the model (the UI reads via /rpc).
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Agents, Phase 2 (the lead) ----------
  // GET  /api/agents/lead-brief?sessionID=  → {text} (empty when the chat is not led / there is no lead; {text:"", cache:false} when
  //                                           it is not led yet but can become so — a routine run's chat: the plugin caches nothing); 503 {error}
  //                                           when the chat can't be classified right now (the plugin retries, caches nothing)
  // GET  /api/agents/running-work?sessionID= → {text} the work already going in the chat's project (empty when the chat isn't led or nothing is
  //                                           going); 503 {error} when a fact couldn't be read (the plugin asks again at its next reply)
  // POST /api/agents/handoff  body {sessionID, messageID, callID?, agent, title, brief, continueJob?, model?, project?}
  //                                         → {ok:true, jobId, agentName} | {ok:false, error} (a refusal is HTTP 200: the tool relays the sentence)
  // Consumer is the `manta` plugin (class-2 errors: raw bodies). Engine: src/server/agents.mjs.
  // POST /api/agents/change   body {sessionID, messageID, callID, action, agent?, draft}  (Phase 4: `agent_change`)
  //                                         → {ok:true, change} | {ok:false, error, change?} (a refusal is HTTP 200, like a handoff)
  if (path === "/api/agents/lead-brief" || path === "/api/agents/running-work" || path === "/api/agents/handoff" || path === "/api/agents/change") {
    try {
      if (path === "/api/agents/running-work") {
        if (req.method !== "GET") {
          respondJson(res, 405, { error: "method not allowed" });
          return;
        }
        const r = await agentsEngine.runningWork(url.searchParams.get("sessionID") || "");
        if (r.status === "unknown") respondJson(res, 503, { error: "couldn't read the running work right now" });
        else respondJson(res, 200, { text: r.text });
        return;
      }
      if (path === "/api/agents/lead-brief") {
        if (req.method !== "GET") {
          respondJson(res, 405, { error: "method not allowed" });
          return;
        }
        const r = await agentsEngine.leadBrief(url.searchParams.get("sessionID") || "");
        if (r.status === "unknown") {
          // `autonomy`: the chat is led but the user's settings couldn't be read — the plugin then holds Manta back for the turn
          respondJson(res, 503, r.reason === "autonomy" ? { error: "couldn't read the autonomy settings right now", autonomy: "unreadable" } : { error: "couldn't classify this chat right now" });
          return;
        }
        // `cache: false` (only ever with an empty text): not led NOW but it can change (a routine run's chat) — an older plugin ignores the field
        respondJson(res, 200, r.cache === false ? { text: r.text, cache: false } : { text: r.text });
        return;
      }
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const body = (await readJsonBody(req)) ?? {};
      const inLine = path === "/api/agents/handoff" ? await sideChats.launchRefusal(body) : null;
      if (inLine) {
        respondJson(res, 200, { ok: false, error: inLine });
        return;
      }
      respondJson(res, 200, await (path === "/api/agents/change" ? agentsEngine.change(body) : agentsEngine.handoff(body)));
    } catch (e) {
      // class-2 (BET-1460): the manta plugin (lead brief hook, agent_handoff / agent_change tools) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Topics lead (phase 3c) ----------
  // POST /api/topics/lead/{start,suggest,done,title}  body {sessionID, messageID, callID, ...the tool's arguments}
  //                                         → {ok:true, ...} | {ok:false, error} (a refusal is HTTP 200: the tool relays the sentence)
  // GET  /api/topics/lead/turn-context?sessionID= → {text} ("" outside a project chat); 503 {error} when the engine couldn't answer
  // Consumer is the `manta` plugin (topic_* tools, lib/lead.ts). Engine: src/server/topics (phase 3a); routes: topics/leadRoutes.mjs.
  if (path.startsWith("/api/topics/lead/")) {
    try {
      const op = path.slice("/api/topics/lead/".length);
      if (op === "turn-context") {
        if (req.method !== "GET") {
          respondJson(res, 405, { error: "method not allowed" });
          return;
        }
        const r = await topicsLeadRoutes.turnContext(url.searchParams.get("sessionID") || "");
        if (r.status === "unknown") respondJson(res, 503, { error: "couldn't read the topic context right now" });
        else respondJson(res, 200, { text: r.text });
        return;
      }
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      respondJson(res, 200, await topicsLeadRoutes.handle(op, (await readJsonBody(req)) ?? {}));
    } catch (e) {
      // class-2 (BET-1460): the manta plugin (topic_* tools, lead.ts context hook) — relays the message to the model; the hook fails open.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Which Manta tools a session keeps (docs/specs/token-optimisation.md, step 1) ----------
  // GET  /api/agents/tool-set?sessionID=  → {keep:[group…]} ({keep, cache:false} when the answer changes by itself — the plugin asks again);
  //                                         503 {error} when a fact couldn't be read (the plugin then keeps every tool and asks again shortly)
  // Consumer is the `manta` plugin's context hook only (lib/toolScope.ts). Groups: src/server/toolScopes.mjs. Engine: agents.mjs `toolSet`.
  if (path === "/api/agents/tool-set") {
    try {
      if (req.method !== "GET") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const sid = url.searchParams.get("sessionID") || "";
      const r = await sideChats.toolScope(await agentsEngine.toolSet(sid), sid);
      if (r.status === "unknown") respondJson(res, 503, { error: "couldn't work out this session's tools right now" });
      else respondJson(res, 200, r.cache === false ? { keep: r.keep, cache: false } : { keep: r.keep });
    } catch (e) {
      // class-2 (BET-1460): the manta plugin's context hook — never reaches a screen; it fails open on any error.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Agent chat tasks (docs/superpowers/specs/2026-11-28-agent-chat-tasks.md §6.2) ----------
  // POST /api/agents/chat-projects body {sessionID, messageID, callID, offset?} → {ok:true, agent, projects, total, offset, nextOffset} | {ok:false, error}
  // POST /api/agents/chat-start    body {sessionID, messageID, callID, project, title, brief, continueJob?, item?} → {ok:true, jobId, project, seatAdded, branch, isolation} | {ok:false, error}
  // A refusal is HTTP 200 (the tool relays the sentence). Consumer is the `manta` plugin (agent_projects / agent_start_task).
  if (path === "/api/agents/chat-projects" || path === "/api/agents/chat-start") {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const body = (await readJsonBody(req)) ?? {};
      respondJson(res, 200, await (path === "/api/agents/chat-projects" ? agentsEngine.chatProjects(body) : agentsEngine.chatStart(body)));
    } catch (e) {
      // class-2 (BET-1460): the manta plugin (agent_projects / agent_start_task tools) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // POST /api/agents/project-remove body {sessionID, messageID, callID, project} → {ok:true, project, name, ...} | {ok:false, error}
  // Takes a project out of the box's project list, for Manta in a chat it leads. A refusal is HTTP 200 (the tool relays the sentence). Consumer is the `manta` plugin (project_remove).
  if (path === "/api/agents/project-remove") {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      respondJson(res, 200, await agentsEngine.projectRemove((await readJsonBody(req)) ?? {}));
    } catch (e) {
      // class-2 (BET-1460): the manta plugin (project_remove tool) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // POST /api/agents/research-source body {sessionID, messageID, callID, input} → {ok:true, message} | {ok:false, error}
  // POST /api/agents/secret-share    body {sessionID, messageID, callID, input} → the same shape (no value in either)
  // A refusal is HTTP 200 (the tool relays the sentence). Consumer is the `manta` plugin (research_source / secret_share). Engine: chatSettings.mjs.
  if (path === "/api/agents/research-source" || path === "/api/agents/secret-share") {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const body = (await readJsonBody(req)) ?? {};
      respondJson(res, 200, await (path === "/api/agents/research-source" ? chatSettings.researchSource(body) : chatSettings.secretShare(body)));
    } catch (e) {
      // class-2 (BET-1460): the manta plugin (research_source / secret_share tools) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Agents Phase 5A (the Architect) ----------
  // POST /api/agents/propose   body {sessionID, messageID, callID, action, draft, summary, evidence, admission, agent?, baseHash?}
  // POST /api/research/{fetch,read,search}  body {sessionID, messageID, callID, ...the tool's arguments}
  // POST /api/research-library/{find,save}  the same shape (every specialist's task; src/server/researchLibrary.mjs)
  //                                         → {ok:true, ...} | {ok:false, error} (a refusal is HTTP 200: the tool relays the sentence)
  // Consumer is the `manta` plugin (class-2 errors: raw bodies). Engines: src/server/agents.mjs, src/server/research.mjs.
  if (path === "/api/agents/trial" || path === "/api/agents/trial-wait" || path === "/api/agents/trial-read") {
    // Architect v2 Stage 1: the trial tools (agent_trial / agent_trial_wait / agent_trial_read) — bound to the Architect's live call
    // by the agents engine, same shape as agent_propose; a refusal is HTTP 200 {ok:false, error}. class-2 (BET-1460): the manta plugin.
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const body = (await readJsonBody(req)) ?? {};
      const run = { "/api/agents/trial": agentTrials.create, "/api/agents/trial-wait": agentTrials.wait, "/api/agents/trial-read": agentTrials.read }[path];
      respondJson(res, 200, await run(body));
    } catch (e) {
      // class-2 (BET-1460): the manta plugin (agent_trial* tools) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }
  if (path === "/api/agents/skills-installed") {
    // Architect v2 Stage 2: skills_installed — the skills on this box, bound to the Architect's live call; a refusal is HTTP 200 {ok:false, error}.
    // class-2 (BET-1460): the manta plugin.
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      respondJson(res, 200, await agentsEngine.skillsInstalled((await readJsonBody(req)) ?? {}));
    } catch (e) {
      // class-2 (BET-1460): the manta plugin (skills_installed tool) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }
  if (path === "/api/agents/read") {
    // Architect harness: agent_read — one team agent's agent.md, skill files and brief for the task's project, bound to the Architect's live call;
    // a refusal is HTTP 200 {ok:false, error}. class-2 (BET-1460): the manta plugin.
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      respondJson(res, 200, await agentsEngine.agentRead((await readJsonBody(req)) ?? {}));
    } catch (e) {
      // class-2 (BET-1460): the manta plugin (agent_read tool) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }
  if (path === "/api/agents/propose" || path === "/api/research/fetch" || path === "/api/research/read" || path === "/api/research/search" || path === "/api/research-library/find" || path === "/api/research-library/save") {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const body = (await readJsonBody(req)) ?? {};
      const result =
        path === "/api/agents/propose"
          ? await agentsEngine.propose(body)
          : path.startsWith("/api/research-library/")
            ? await researchLibrary[path.slice("/api/research-library/".length)](body)
            : await researchEngine[path.slice("/api/research/".length)](body);
      respondJson(res, 200, result);
    } catch (e) {
      // class-2 (BET-1460): the manta plugin (agent_propose / research_* tools) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // POST /api/research/outside-check  body {sessionID, tool: "websearch"|"webfetch", input: {query}|{url}} → {ok:true} | {ok:false, error}
  // The ONE outside-query check (src/server/research/outsideQuery.mjs), asked by the manta plugin's `execute.before` hook in front of OpenCode's
  // built-in websearch / webfetch in every session kind (research layer spec §6.3a). A refusal is HTTP 200; it never logs the input.
  if (path === "/api/research/outside-check") {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      respondJson(res, 200, await researchEngine.outsideCheck((await readJsonBody(req)) ?? {}));
    } catch (e) {
      // class-2 (BET-1460): the manta plugin's web-tool hook — it fails closed on any non-answer and never shows this to a user.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Capability jobs (MantaUI plugin system, Layer 1) ----------
  // Generic queue for AI-invokable capabilities that run on the box OR on a
  // connected Mac (the plugin system). The transport envelope is
  // {capability, input, host} — no `iosBuild`-specific fields here. Created
  // by the AI's plugin tool (docs/opencode-tools/<plugin>.ts); claimed by an
  // executor (Stage 2: Mac, src/main/capExecutor.ts) via /start; streamed
  // logs via /log; completed via /done. Completion is injected back into the
  // originating opencode session via the SAME oc.sendPrompt leg the scheduler
  // uses — see docs/mantaui-plugins.md §Layer 1. All routes below are behind
  // the existing Bearer auth gate (/api/* is gated wholesale).
  if (path === "/api/cap" || /^\/api\/cap\/([0-9a-f]{8})(?:\/(start|log|done))?$/.test(path)) {
    // Detail routes: /api/cap/:id, /api/cap/:id/start, /api/cap/:id/log,
    // /api/cap/:id/done. Matched BEFORE the generic create/list block so the
    // regex captures the action verb. Id must be exactly 8 lowercase hex
    // characters (genId()).
    const detailRe = /^\/api\/cap\/([0-9a-f]{8})(?:\/(start|log|done))?$/;
    const detailMatch = path.match(detailRe);
    try {
      if (detailMatch) {
        const [, id, action] = detailMatch;
        if (action === "start") {
          if (req.method !== "POST") {
            respondJson(res, 405, { error: "method not allowed" });
            return;
          }
          const result = await startCapJob(id);
          if (!result.ok) {
            // Wrong status (already running, or terminal) → 409 conflict.
            respondJson(res, 409, { error: result.error, status: result.status });
            return;
          }
          respondJson(res, 200, { ok: true });
          return;
        }
        if (action === "log") {
          if (req.method !== "POST") {
            respondJson(res, 405, { error: "method not allowed" });
            return;
          }
          const body = await readJsonBody(req);
          const result = await appendCapLog(id, body?.chunk ?? "");
          if (!result.ok) {
            // Job missing OR not running (e.g. timed out and already failed)
            // → 409. The executor must NOT be allowed to resurrect a
            // timed-out job by appending a late log chunk.
            respondJson(res, 409, { error: result.error, status: result.status });
            return;
          }
          respondJson(res, 200, { ok: true });
          return;
        }
        if (action === "done") {
          if (req.method !== "POST") {
            respondJson(res, 405, { error: "method not allowed" });
            return;
          }
          const body = await readJsonBody(req);
          const result = await completeCapJob(
            id,
            { status: body?.status, result: body?.result, error: body?.error },
            {
              ...BUS_PUBLISH_DEPS,
              notifySession: capNotify,
            },
          );
          if (!result.ok) {
            respondJson(res, 400, { error: result.error, status: result.status });
            return;
          }
          respondJson(res, 200, { ok: true, alreadyTerminal: !!result.alreadyTerminal });
          return;
        }
        // No action verb → GET /api/cap/:id → status + log tail.
        if (req.method !== "GET") {
          respondJson(res, 405, { error: "method not allowed" });
          return;
        }
        const job = await getJob(id);
        if (!job) {
          respondJson(res, 404, { error: "not found" });
          return;
        }
        respondJson(res, 200, job);
        return;
      }
      // Collection routes (/api/cap): create + list.
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await createCapJob(
          {
            capability: body?.capability,
            input: body?.input,
            host: body?.host,
            sessionID: body?.sessionID,
            directory: body?.directory,
          },
          BUS_PUBLISH_DEPS,
        );
        if (!result.ok) {
          respondJson(res, 400, { error: result.error });
          return;
        }
        respondJson(res, 200, { id: result.job.id });
        return;
      }
      if (req.method === "GET") {
        const sessionID = url.searchParams.get("sessionID") || undefined;
        const host = url.searchParams.get("host") || undefined;
        const status = url.searchParams.get("status") || undefined;
        const jobs = await listCapJobs({ sessionID, host, status });
        respondJson(res, 200, { jobs });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): cap runner (capExecutor) + plugins opencode tool — machine consumers.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Background jobs (BET-378, server-side only) ----------
  // POST   /api/delegate           body {prompt, model?, sessionID, directory, tools?}
  //                               → 200 {ok, job} (400 refused: cap/nesting/bad input; 202 pending approval)
  // GET    /api/delegate?sessionID= → {jobs:[...]} (jobs for that parent session)
  // POST   /api/delegate/:id/stop  body {sessionID, messageID, callID} → 200 {ok}   (the calling tool call is verified)
  //                               (4xx {ok:false, error}: 400 no sessionID / 403 caller unverified or not yours / 404 gone / 409 not running)
  //                               :id is 8 hex characters or job_<uuid> (a request-tracked job)
  // POST   /api/delegate/:id/extend body {minutes, reason, sessionID} → 200 {ok, job:{id,name,ceilingMs,startedAt}}
  //                               (4xx {ok:false, error}: not yours / not running / minutes or reason out of range / over 12 h)
  // POST   /api/delegate/:id/send  body {prompt, sessionID} → 200 {ok, job: <the NEW record>} for a finished job; 200 {ok, steered:true} for a running one
  //                               (the message goes into its turn; the calling tool call is verified)
  //                               (404 gone / 400 no prompt / 403 not yours /
  //                                409 not continuable now / 500 couldn't send — {error} is the
  //                                text for the model)
  // DELETE /api/delegate/:id       → 200 {ok} (409 dirty worktree → {error:"dirty"})
  // GET    /api/delegate/approvals?sessionID= → pending pre-flight approvals (BET-418 §A)
  // POST   /api/delegate/approve/:id  body {tools?} → 200 {ok} (approve + start the job)
  // POST   /api/delegate/decline/:id             → 200 {ok} (decline; the delegate call returns declined)
  //
  // Behind the existing Bearer auth gate (every route below the gate is
  // gated wholesale). Jobs are created by the AI tool (Stage 3) — there is
  // deliberately no `delegate:create` RPC channel; the UI only lists/stops/
  // deletes via the delegate:* channels in rpc.mjs.
  if (
    path === "/api/delegate" ||
    path === "/api/delegate/approvals" ||
    /^\/api\/delegate\/approve\/([0-9a-f]{8})$/.test(path) ||
    /^\/api\/delegate\/decline\/([0-9a-f]{8})$/.test(path) ||
    matchDelegateJobPath(path)
  ) {
    const detailMatch = matchDelegateJobPath(path);
    const approveMatch = path.match(/^\/api\/delegate\/approve\/([0-9a-f]{8})$/);
    const declineMatch = path.match(/^\/api\/delegate\/decline\/([0-9a-f]{8})$/);
    try {
      if (approveMatch) {
        if (req.method !== "POST") {
          respondJson(res, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(req);
        const ok = delegateEngine.approve(approveMatch[1], body?.tools);
        respondJson(res, 200, { ok });
        return;
      }
      if (declineMatch) {
        if (req.method !== "POST") {
          respondJson(res, 405, { error: "method not allowed" });
          return;
        }
        const ok = delegateEngine.decline(declineMatch[1]);
        respondJson(res, 200, { ok });
        return;
      }
      if (path === "/api/delegate/approvals") {
        if (req.method !== "GET") {
          respondJson(res, 405, { error: "method not allowed" });
          return;
        }
        const sessionID = url.searchParams.get("sessionID") || undefined;
        const approvals = delegateEngine.listPendingApprovals(sessionID);
        respondJson(res, 200, { approvals });
        return;
      }
      if (detailMatch) {
        const { id, action } = detailMatch;
        if (action === "send") {
          // Another round for one of the caller's finished jobs: a NEW record on the same
          // session. Every refusal is a 4xx whose `error` is the text the AI tool relays.
          if (req.method !== "POST") {
            respondJson(res, 405, { error: "method not allowed" });
            return;
          }
          const body = await readJsonBody(req);
          // a project's chat sends to its own project's tasks only (steering one, or another round)
          const outside = await agentsEngine.jobScopeRefusal(body?.sessionID, id);
          if (outside) {
            respondJson(res, 403, { error: outside });
            return;
          }
          const inLine = await sideChats.launchRefusal(body);
          if (inLine) {
            respondJson(res, 409, { error: inLine });
            return;
          }
          // a job that is still running is steered, not given another round
          const steered = await delegateSteerResponse(delegateEngine, id, body, { listMessages: (sid, opts) => oc.listMessages(sid, opts) });
          if (steered) {
            respondJson(res, steered.status, steered.body);
            return;
          }
          const result = await requestDeliveryRegistration.dispatch("delegate_send", { ...body, id });
          if (!result.ok) {
            respondJson(res, result.status ?? 500, { error: result.error });
            return;
          }
          respondJson(res, 200, result);
          return;
        }
        if (action === "extend") {
          // More time for a running job: the caller must be its parent (or in its handoff chain). Every refusal is a
          // 4xx whose `error` is the text the AI tool hands back to the model.
          if (req.method !== "POST") {
            respondJson(res, 405, { error: "method not allowed" });
            return;
          }
          const body = await readJsonBody(req);
          const result = await delegateEngine.extendJob(id, { minutes: body?.minutes, reason: body?.reason, sessionID: body?.sessionID });
          if (!result.ok) {
            respondJson(res, result.status ?? 400, { ok: false, error: result.error });
            return;
          }
          respondJson(res, 200, { ok: true, job: result.job });
          return;
        }
        if (action === "stop") {
          if (req.method !== "POST") {
            respondJson(res, 405, { error: "method not allowed" });
            return;
          }
          // Only the session that started the job (or a handoff successor) may stop it, and the calling chat is verified from its own running
          // tool call (not the body's say-so).
          const answer = await delegateStopResponse(delegateEngine, id, await readJsonBody(req), { listMessages: (sid, opts) => oc.listMessages(sid, opts) });
          respondJson(res, answer.status, answer.body);
          return;
        }
        // No action verb, DELETE /api/delegate/:id → delete the job.
        if (req.method !== "DELETE") {
          respondJson(res, 405, { error: "method not allowed" });
          return;
        }
        const result = await delegateEngine.deleteJob(id);
        if (!result.ok) {
          // Dirty worktree → keep worktree + record; 409 so the UI explains it.
          respondJson(res, 409, { error: result.error, reason: result.reason });
          return;
        }
        respondJson(res, 200, { ok: true });
        return;
      }
      // Collection routes (/api/delegate): create + list.
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const inLine = await sideChats.launchRefusal(body);
        if (inLine) {
          respondJson(res, 400, { error: inLine });
          return;
        }
        // BET-418 §A: trust mode (chatAutoAllow) skips the approval card.
        const result = await requestDeliveryRegistration.dispatch("delegate", body);
        if (!result.ok) {
          respondJson(res, result.code === "models_unavailable" ? 500 : 400, { error: result.error });
          return;
        }
        respondJson(res, 200, { ...result, ...(result.job ? { id: result.job.id } : {}) });
        return;
      }
      if (req.method === "GET") {
        const sessionID = url.searchParams.get("sessionID") || undefined;
        const answer = await delegateListResponse(delegateEngine, sessionID);
        respondJson(res, answer.status, answer.body);
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): delegate opencode tool — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Plugin registry (BET-189 / BET-190) ----------
  // PUT  /api/plugins/registry  body: PluginRegistryRow[]  → 200 {count}
  // GET  /api/plugins/registry                          → 200 {rows:[...]}
  //
  // Published by the Mac executor (src/main/capExecutor.ts) on every SSE
  // (re)connect + on every fs.watch burst over ~/.manta/plugins/. The
  // renderer reads the same registry via GET to render the installed-
  // plugins list in Settings → Plugins. Invalid manifests are accepted
  // and surfaced in the response (`valid: false` rows with an `error`
  // string) so the user can SEE why their YAML didn't load — a 500 here
  // would just leave the UI silently empty.
  if (path === "/api/plugins/registry") {
    try {
      if (req.method === "PUT") {
        // NOT the default 64KB cap. This body carries the FULL YAML of
        // EVERY installed manifest, so it scales with plugin count (~7.5KB
        // per row in practice) — 64KB silently capped the registry at ~8
        // plugins. Worse, exceeding a readBody limit destroys the socket,
        // so the executor's PUT failed as a network error it could not see
        // and the registry FROZE at the last payload that happened to fit
        // (real incident: adding a 9th plugin stopped every subsequent
        // publish, and both sides logged nothing). 2MB ≈ 260 plugins; the
        // route is Bearer-authenticated, so this is a sizing bound, not a
        // trust boundary.
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        const size = pluginsPutRegistry(body);
        respondJson(res, 200, { count: size });
        return;
      }
      if (req.method === "GET") {
        const rows = pluginsGetRegistry();
        respondJson(res, 200, { rows });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): plugins opencode tool + Settings plugins list (raw only behind its <details> disclosure).
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Plugin authoring docs (BET-189 / BET-191) ----------
  // GET /api/plugins/docs → 200 {docs:"<markdown>"} from docs/plugins-authoring.md
  //
  // Surfaced to the AI through plugin_docs() (docs/opencode-tools/plugins.ts)
  // so the authoring guide is always reachable from inside a chat session.
  // The file is resolved RELATIVE TO THE SERVER MODULE'S DIR (PROJECT_ROOT
  // — derived from `__dirname`), NEVER `process.cwd()`. The server may be
  // launched from anywhere; cwd is untrustworthy. If the file is missing
  // the route 500s with a clear error — a silent 404 would let the AI think
  // the docs are empty.
  if (path === "/api/plugins/docs") {
    try {
      if (req.method !== "GET") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const docsPath = join(PROJECT_ROOT, "docs", "plugins-authoring.md");
      const text = await readFile(docsPath, "utf-8");
      respondJson(res, 200, { docs: text });
    } catch (e) {
      respondJson(
        res,
        500,
        { error: `failed to read docs/plugins-authoring.md: ${String(e?.message ?? e)}` },
      );
    }
    return;
  }

  // ---------- Forge rules (BET-797) ----------
  // POST   /api/forge-rules        body {repo, yaml} → {ok, webhook?} on valid,
  //                               {ok:false, errors:[{path,message}...]} (nothing written)
  //                               on a validation failure; {ok:false, error} when disabled
  //                               or the repo identity is unsafe.
  // GET    /api/forge-rules?repo=  → {yaml} for one repo | {error:"not found"}
  // GET    /api/forge-rules        → {rules:[{repoKey, valid, error?, yaml}]} — includes
  //                               INVALID rule files with their reason (a rules file that
  //                               silently fails to load is worse than one that loudly refuses).
  // GET    /api/forge-rules/docs   → {docs:"<markdown>"} from docs/forge-rules-authoring.md
  //
  // Driven by the forge_rules opencode tool (docs/opencode-tools/forge-rules.ts). The
  // store lives on the box (~/.manta/forge-rules/) and is gated by the global
  // AppConfig.forgeRulesEnabled toggle — with it off, no registration, no ingest
  // routing, no dispatch.
  if (path === "/api/forge-rules") {
    try {
      const cfg = await local.configGet();
      const enabled = cfg?.forgeRulesEnabled === true;
      if (req.method === "POST") {
        if (!enabled) {
          respondJson(res, 403, { error: "forge rules are disabled" });
          return;
        }
        const body = await readJsonBody(req);
        const saved = await forgeSaveRulesFromTool(body, { scopeOf: agentsEngine.forgeRulesScope, enabled: () => cfg?.forgeRulesEnabled === true });
        respondJson(res, saved.status, saved.body);
        return;
      }
      if (req.method === "GET") {
        const repo = url.searchParams.get("repo");
        if (repo) {
          const g = await forgeGetRules(repo);
          if (g.ok) respondJson(res, 200, { repo, yaml: g.yaml });
          else respondJson(res, 404, { error: g.error ?? "not found" });
          return;
        }
        const rules = await forgeListRules();
        respondJson(res, 200, { rules });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): forge-rules opencode tool + Settings toggles (raw only behind its <details> disclosure).
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // GET /api/forge-rules/docs — the authoring guide, resolved relative to the
  // server module dir (PROJECT_ROOT), never process.cwd().
  if (path === "/api/forge-rules/docs") {
    try {
      if (req.method !== "GET") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const docsPath = join(PROJECT_ROOT, "docs", "forge-rules-authoring.md");
      const text = await readFile(docsPath, "utf-8");
      respondJson(res, 200, { docs: text });
    } catch (e) {
      respondJson(
        res,
        500,
        { error: `failed to read docs/forge-rules-authoring.md: ${String(e?.message ?? e)}` },
      );
    }
    return;
  }

  // ---------- Inbound webhooks (management) ----------
  // POST   /api/webhook        body {label, instructions, sessionID, directory,
  //                            unsigned?} → {id, url, secret} (secret returned ONCE)
  // GET    /api/webhook?sessionID=  → {hooks:[meta...]} (secret + token stripped)
  // DELETE /api/webhook?id=    → {deleted:bool}
  // Created by the remote AI's global opencode `webhook` tool; listed/deleted by
  // the WebhooksCard UI (webhook:* window.api channels → rpc.mjs). The PUBLIC
  // delivery route is POST /hook/<token> (separate, below). Store mutations
  // publish a `webhook.updated` bus event so the card refetches live.
  if (path === "/api/webhook") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await createHook(
          {
            label: body?.label,
            instructions: body?.instructions,
            sessionID: body?.sessionID,
            directory: body?.directory,
            unsigned: body?.unsigned,
          },
          BUS_PUBLISH_DEPS,
        );
        if (!result.ok) {
          respondJson(res, 400, { error: result.error });
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ id: result.hook.id, url: result.url, secret: result.secret }),
        );
        return;
      }
      if (req.method === "GET") {
        const sessionID = url.searchParams.get("sessionID") || undefined;
        const hooks = await listHooks(sessionID);
        respondJson(res, 200, { hooks });
        return;
      }
      if (req.method === "DELETE") {
        await handleApiDelete(req, url, res, deleteHook);
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): webhook opencode tool — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Inbound webhook delivery (PUBLIC) ----------
  // POST /hook/<token>  — the ONLY externally-reachable manta route. The raw body
  // is read verbatim (HMAC needs the exact bytes); the engine resolves the
  // token, rate-limits, verifies the signature (unless the hook is unsigned),
  // and wakes the session (or defers until idle if it's busy). Status codes:
  // 200 delivered · 202 queued · 400 bad body · 401 bad sig · 404 unknown ·
  // 429 rate-limited. See src/server/webhooks.mjs.
  if (path.startsWith("/hook/")) {
    if (req.method !== "POST") {
      respondJson(res, 405, { error: "method not allowed" });
      return;
    }
    const token = path.slice("/hook/".length);
    try {
      const rawBody = await readRawBody(req);
      // Pass the raw headers so a forge hook can verify via
      // X-Hub-Signature-256 (GitHub) as well as X-Manta-Signature.
      const result = await webhookEngine.deliver({
        token,
        rawBody,
        headers: req.headers,
      });
      res.writeHead(result.status, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          result.ok ? { ok: true, queued: !!result.queued } : { error: result.error },
        ),
      );
    } catch (e) {
      // class-1 (BET-1460): /hook/<token> is the ONE externally-reachable
      // unauthenticated route — the body can reach a third-party sender's
      // logs. Safe literal; the real cause (store paths, admission refusals)
      // goes to the server console.
      respondSafe500(res, "hook", HOOK_SAFE_500_MESSAGE, e);
    }
    return;
  }

  // ---------- Serve page: registered above through requestArtifacts.tools ----------

  // ---------- Agents publish and fetch through Manta (agent-isolation spec §7.2) ----------
  // POST /api/agent/publish  body {sessionID, messageID, callID, title?, body?} → {ok:true, branch, pushed, pr, note?} | {ok:false, error, message}
  // POST /api/agent/fetch    body {sessionID, messageID, callID}                → {ok:true, copyPath, updated} | {ok:false, error, message}
  // Called by the `git_publish` / `git_fetch` opencode tools; the calling chat is verified from its own running tool call.
  // POST /api/agent/merge          body {sessionID, messageID, callID, number, commit, whenChecksPass?, project?, method?} → {ok, status?, error?, message}  (`git_merge`)
  // POST /api/agent/merge-command  body {sessionID, command} → {refuse: string|null}  (the plugin, before a shell merge command runs)
  const agentGit = matchAgentGitPath(path);
  if (agentGit) {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const answer = await agentGitResponse(agentGit.action, await readJsonBody(req), { publisher: agentPublisher, merger: agentMerger, listMessages: (sid, opts) => oc.listMessages(sid, opts) });
      respondJson(res, answer.status, answer.body);
    } catch (e) {
      // class-2 (BET-1460): git_publish / git_fetch / git_merge opencode tools — relay the message to the model.
      respondJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  // POST /api/agent/question-withdraw body {sessionID, messageID, callID, id, reason?, note?, replacedBy?, restore?} → {ok, message?, error?}  (`question_withdraw`)
  if (path === "/api/agent/question-withdraw") {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const answer = await questionWithdrawResponse(await readJsonBody(req), { questions: taskQuestions, listMessages: (sid, opts) => oc.listMessages(sid, opts) });
      respondJson(res, answer.status, answer.body);
    } catch (e) {
      // class-2 (BET-1460): the question_withdraw opencode tool — relays the message to the model.
      respondJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Ask and Never in chats (chatCommandRules.mjs) ----------
  // POST /api/agent/command-check  body {sessionID, tool, command?} → {refuse: string|null}  (the plugin, before shell / serve_page / webhook_create)
  if (path === COMMAND_CHECK_PATH) {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const answer = await commandCheckResponse(await readJsonBody(req), chatCommandRules);
      respondJson(res, answer.status, answer.body);
    } catch (e) {
      // class-2 (BET-1460): asked by the opencode plugin only; it logs the failure.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- What a command's lock lets it open (secretFilesRoute.mjs) ----------
  // POST /api/agent/secret-files  body {sessionID} → {checked, files}          (the launcher, before each command)
  if (path === "/api/agent/secret-files") {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      respondJson(res, 200, await secretFiles(await readJsonBody(req)));
    } catch (e) {
      // class-2 (BET-1460): asked by the launcher only; without an answer it falls back to the saved one.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Writing files stays in the chat's project (projectLock.mjs) ----------
  // POST /api/agent/write-check  body {sessionID, paths} → {refuse: string|null}       (the plugin, before edit / write / patch)
  const lockCall = matchProjectLockPath(path);
  if (lockCall) {
    try {
      if (req.method !== "POST") {
        respondJson(res, 405, { error: "method not allowed" });
        return;
      }
      const answer = await projectLockResponse(lockCall.action, await readJsonBody(req), projectLock);
      respondJson(res, answer.status, answer.body);
    } catch (e) {
      // class-2 (BET-1460): the manta plugin's hook; a failed write-check is a refused write.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Single-HTML plan publish (BET-987) ----------
  // POST /api/plan-render  body {sessionID, file}
  //                      → {ok:true, url}   (400 {ok:false, error} on failure)
  // Called by the remote manta-plan agent's `plan_render` tool. `file` is an
  // UNTRUSTED path to the authored plan HTML bundle; it is resolved against
  // the session directory and REJECTED if it escapes (same confinement as
  // readPlanMarkdown, but no `.md` requirement — the bundle is HTML). The
  // bundle is parsed + rendered (planDoc.mjs) and published through the
  // EXISTING serve-page subsystem under the stable `plan-<shortSessionId>`
  // subdomain with TTL 0 (never expires). The URL is whatever
  // publishPlanBundle / registerPage returns — never constructed here.
  if (path === "/api/plan-render") {
    try {
      const baseUrl = publicBaseUrl();
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const sessionID = body?.sessionID;
        const copy = workers.fileOf(req); // a task's machine: the upload stands for the file in its folder
        const sessionDir = copy ? dirname(copy) : await oc.getSessionDirectory(sessionID);
        const ref = (loadAuthFile(statePath("auth.json")) ?? {}).box_id ?? "";
        const result = await publishPlanBundle(
          { sessionID, file: copy ?? body?.file, sessionDir, ref },
          { ...BUS_PUBLISH_DEPS, baseUrl, owners: workers.pageOwners(req) },
        );
        if (!result.ok) {
          respondJson(res, 400, { ok: false, error: result.error });
          return;
        }
        respondJson(res, 200, { ok: true, url: result.url });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): plan-render opencode tool — relays the message to the model.
      respondJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  // POST /api/notify  body {message, title?, urgent?, card?, sessionID}
  //                 → {ok:true, sent, message}  (400 if message missing)
  // The `notify` tool (both twins). The checks and what each reply says are in notifyRoute.mjs.
  if (path === "/api/notify") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const message = typeof body?.message === "string" ? body.message.trim() : "";
        if (!message) {
          respondJson(res, 400, { error: "message is required" });
          return;
        }
        const out = await notifyByTool({
          message,
          title: typeof body?.title === "string" ? body.title : undefined,
          urgent: !!body?.urgent,
          card: body?.card,
          sessionID: body?.sessionID,
        });
        respondJson(res, 200, { ok: true, ...out });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): notify opencode tool — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Multi-account seat routing (phase 2) ----------
  // GET /api/accounts/resolve · POST /api/accounts/refresh — consumed only by
  // the manta-accounts opencode plugin; the route logic and contract live in
  // accountsRoute.mjs. Behind the /api/* Bearer gate (no exemption).
  if (ACCOUNTS_ROUTE_PATHS.includes(path)) {
    try {
      await handleAccountsRoute(req, res, url);
    } catch (e) {
      // class-2 (BET-1460): manta-accounts plugin only — it fails open on any non-200.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Optimizer trim report ingest (sticky trims, C2 v3) ----------
  // POST /api/optimizer/counterfactual  body = one v3 report per request
  //   {v:3, sessionID, ts, providerID?, modelID?, rates?, applied:{trimmedTokens,
  //   trimmedParts}, shadow:{…}, change, shadowChange, rewarmTokens,
  //   shadowRewarmTokens} → {ok:true}  (400 {error:"invalid"} on bad shape).
  // A pre-v3 report (no `v` — an old plugin during rollout) is accepted with
  // 200 and IGNORED ({ok:true, ignored:true}). The manta-optimizer opencode
  // plugin reports what it actually trimmed (`applied`) and what it would have
  // (`shadow`); the store prices each report AT INGEST with its own rates and
  // keeps actual and potential apart. Behind the /api/* Bearer gate (no
  // exemption). The validator is the shared PURE one from counterfactual.mjs.
  if (path === "/api/optimizer/counterfactual") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        if (isLegacyReport(body)) {
          respondJson(res, 200, { ok: true, ignored: true });
          return;
        }
        if (validateCounterfactualReport(body)) {
          respondJson(res, 400, { error: "invalid" });
          return;
        }
        await optimizerCounterfactual.record(body);
        respondJson(res, 200, { ok: true });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): manta-optimizer plugin hook (trim report) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Optimizer prices (sticky trims, C1, READ-ONLY) ----------
  // GET /api/optimizer/prices → { fetchedAt, models: { "<providerID>/<modelID>":
  //   { input, cacheRead, cacheWrite, cacheWrite1h?, tiers?, source } } } —
  // the per-model list prices the plugin's trim gate needs, already normalised
  // ($/Mtok, tiers ascending). Only USABLE records appear: a model not in the
  // map is unpriced and the plugin must not grow its trim set for it. The same
  // memoized reader backs the RPC `optimizer:prices` channel, which adds
  // `unpriced` (omitted here — the plugin has no use for it). The plugin
  // refreshes in the background and never awaits this. Behind the /api/* Bearer
  // gate (no exemption).
  if (path === "/api/optimizer/prices") {
    try {
      if (req.method === "GET") {
        const { fetchedAt, models } = await optimizerPrices.get();
        respondJson(res, 200, { fetchedAt, models });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): manta-optimizer plugin hook (price read) — the plugin fails open (no growth) on any non-200.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Optimizer policy (BET-1343, READ-ONLY) ----------
  // GET /api/optimizer/policy?sessionID= → the resolved policy
  // (resolvePolicy result) plus `sessionID` echoed back. The route is on the
  // observe plugin's refresh path, so it must answer in single-digit ms:
  // `cacheTtlMs` is read from the SHARED memoized optimizer:summary's `ttl`
  // slice (never re-measured, never a DB query here) and config is the in-memory
  // AppConfig. Behind the /api/* Bearer gate (no exemption).
  if (path === "/api/optimizer/policy") {
    try {
      if (req.method === "GET") {
        const sessionID = url.searchParams.get("sessionID") || "";
        const summary = await optimizerSummary();
        const cacheTtlMs = optimizerCacheTtlMs(summary?.ttl ?? null);
        const config = await local.configGet();
        const policy = resolvePolicy({ config, cacheTtlMs });
        // §15: the handoff budget block — authoritative for THIS session only (null when unmeasured).
        respondJson(res, 200, { ...policy, sessionID, handoff: sessionID ? await handoffEngine.policyFor(sessionID) : null });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): manta-optimizer plugin hook (constraints read) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Optimizer constraints (BET-1346, constraint pinning) ----------
  // GET /api/optimizer/constraints?sessionID= → { constraints: string[] } — the
  // standing instructions extracted from a session BEFORE it was compacted,
  // stored in optimizer-constraints.json. [] when absent or never extracted.
  // Read by the optimizer plugin's `experimental.session.compacting` hook via
  // the same non-blocking cache discipline as the policy route, so it must
  // answer fast (a single in-memory store read). Behind the /api/* Bearer gate
  // (no exemption). This stage records the fact; the "while you were away"
  // wording and the foreground/background stat are stage 5.
  if (path === "/api/optimizer/constraints") {
    try {
      if (req.method === "GET") {
        const sessionID = url.searchParams.get("sessionID") || "";
        const constraints = await optimizerConstraints.get(sessionID);
        respondJson(res, 200, { constraints });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): manta-optimizer plugin hook (counterfactual report) — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Progress (AI-triggered "where are we right now") ----------
  // POST /api/progress  body {sessionID, label?, step?, total?, state?,
  //                           detail?, sinks?} → {ok:true, record}
  //                 (400 invalid state/step/total, or missing sessionID)
  // Created by the remote AI's global opencode `progress_report` tool. A
  // durable, session-scoped status record (replace, never append) plus a
  // progress.updated bus event for the ui sink. No notification — progress is
  // ambient and costs nothing; `notify` is what takes a human's attention.
  // See src/server/progress.mjs. Behind the /api/* Bearer gate (no exemption).
  if (path === "/api/progress") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await reportProgress(body || {}, {
          publish: (evt) => bus.publish(evt),
          // BET-798: the forge progress sink. It resolves the job's own PR when one exists (the session-link primitive that names the target is a
          // later issue) and no-ops otherwise — a sink failure never fails the report. Progress never notifies: `notify` is what takes a human's attention.
          sinks: {
            forge: async ({ record, sessionID }) => {
              const target = await resolveForgeSinkTarget(sessionID);
              if (!target) return;
              await ensureCommentByTopic({
                repo: target.repo,
                number: target.number,
                topic: sessionID,
                text: record.label || record.detail || record.state || "Progress update",
                listComments: (r, n) => target.adapter.listIssueComments(r, n),
                createComment: (r, n, b) => target.adapter.createIssueComment(r, n, b),
                updateComment: (r, n, id, b) => target.adapter.updateIssueComment(r, n, id, b),
              });
            },
          },
        });
        if (!result.ok) {
          respondJson(res, 400, { error: result.error });
          return;
        }
        // A job's own report also lands on the job record (its label, plan steps, milestones). Never fails the report.
        try {
          await delegateEngine.reportJobProgress({ sessionID: body.sessionID, input: body, record: result.record });
        } catch (e) {
          console.warn("[progress] recording a job's report failed:", e?.message ?? e);
        }
        respondJson(res, 200, { ok: true, record: result.record });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): progress opencode tool — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Peer-session awareness ----------
  // GET  /api/peers?sessionID=&directory=          → {ok, workspace, self, peers:[...]}
  // GET  /api/peers?sessionID=&directory=&target=  → {ok, peer:{...}} (deep inspect)
  // POST /api/peers  body {sessionID, directory, target, message}
  //                  → {ok, workspace, from, to, targetSessionId} (inject a
  //                    message into a peer chat session as a new turn)
  // Lets an opencode session see what OTHER sessions in the same workspace (tmux
  // session) are doing, and message them. Called by the remote AI's global
  // opencode `peers_list` / `peers_inspect` / `peers_message` tools.
  // See src/server/peers.mjs.
  // Explicit session graph edges (class 2, manta plugin tools only).
  if (path === "/api/session-links") {
    if (req.method !== "POST") { respondJson(res, 405, { ok: false, error: "method not allowed" }); return; }
    try {
      const result = await sessionLinkAction(await readJsonBody(req));
      respondJson(res, result.ok ? 200 : 400, result);
    } catch (e) {
      // class-2 (BET-1460): explicit-link tools relay actionable errors to the model.
      respondJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }
  if (path === "/api/peers") {
    try {
      if (req.method === "GET") {
        const sessionID = url.searchParams.get("sessionID") || undefined;
        const directory = url.searchParams.get("directory") || undefined;
        const target = url.searchParams.get("target") || undefined;
        const result = target
          ? await inspectPeer({ sessionID, directory, target })
          : await listPeers({ sessionID, directory });
        if (!result.ok) {
          respondJson(res, 400, { error: result.error });
          return;
        }
        respondJson(res, 200, result);
        return;
      }
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await sendPeerMessage(
          {
            sessionID: body?.sessionID,
            directory: body?.directory,
            target: body?.target,
            message: body?.message,
          },
          { sendPrompt: (args) => promptDelivery.deliver(args) },
        );
        if (!result.ok) {
          respondJson(res, result.status ?? 400, { error: result.error });
          return;
        }
        respondJson(res, 200, result);
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): peers opencode tools — relay the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- App control ----------
  // POST /api/app-control  body {action, sessionID, directory, ...args}
  //   → {ok, ...} on success, or {ok:false, error} (400) on a bad request.
  // Lets an opencode session drive the app the user is looking at: switch its
  // model, rename the session, compact it, or list the caller's workspace
  // sessions. Called by the remote AI's global opencode `manta_*` tools. See
  // src/server/appControl.mjs.
  //
  // The client-visible effects are published on the bus as ONE kind,
  // `appControl`, with an `action` discriminator — the renderer subscribes
  // once (the sibling ticket) and switches on payload.action.
  if (path === "/api/app-control") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const deps = { publish: (payload) => bus.publish({ kind: "appControl", payload }) };
        const result = await appControl.dispatch(body?.action, body || {}, deps);
        // Rename mutates the tmux window list; re-materialize sync state so the
        // `sync` delta publishes now (parity with the tmux:rename-window RPC,
        // which already refreshes). Without this the sidebar lags until the 2s
        // poller. Only on success, only for the mutating action.
        if (result?.ok && body?.action === "rename-session") {
          await syncState.refreshNow();
        }
        respondJson(res, result.ok ? 200 : 400, result);
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // Errors return a message the model can act on, never a bare 500.
      // class-2 (BET-1460): app-control opencode tool — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- box_read ----------
  // POST /api/box-read  body {tool, args, sessionID, directory}
  //   → 200 {ok:true, data} or 400 {ok:false, error}.
  // The read-only history & usage belt (src/server/boxRead.mjs), called by the global `box_read` opencode tool.
  // dispatch wraps every verb so a quiet box / bad engine returns a structured error, never a throw. Nothing here
  // writes state or needs a confirmation: every verb is a read.
  if (path === "/api/box-read") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await getBoxRead().dispatch(body?.tool, body?.args ?? {}, { sessionID: body?.sessionID, cwd: body?.directory });
        respondJson(res, result.ok ? 200 : 400, result);
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): box_read opencode tool — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Inline media ----------
  // POST /api/media  body {action, sessionID, messageID, ...action-specific}
  //   → {ok, ...} on success, or {ok:false, error} (400) on a bad request.
  // Three AI-facing tools with ONE route + an `action` discriminator (save |
  // begin | show), mirroring /api/app-control:
  //   save  — write media (base64 blob or existing file) into the artifact
  //           mailbox and measure it.
  //   begin — declare INTENDED metadata before a slow generation (returns a
  //           handle; the orphan poller fails it after 10 min).
  //   show  — swap in an existing local file (home-only path, measured).
  // Client-visible placeholder events publish on the bus as ONE kind, `media`,
  // with the matching `action` discriminator. See src/server/media.mjs.
  if (path === "/api/media") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const deps = {
          publish: (payload) => bus.publish({ kind: "media", payload }),
          pending: mediaPending,
          readFrom: workers.fileOf(req),
        };
        const result = await mediaDispatch(body?.action, body || {}, deps);
        respondJson(res, result.ok ? 200 : 400, result);
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // Errors return a message the model can act on, never a bare 500.
      // class-2 (BET-1460): media opencode tools — relay the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Inline widgets ----------
  // POST /api/widgets  body {html, title, width, height, aspectRatio, ttlHours,
  //                         sessionID, messageID}
  //   → {ok:true, id, url}  (400 {ok:false, error} on a bad request)
  // Created by the remote AI's global opencode `widget_show` tool. The model
  // authors a full standalone HTML document (the widget's code is all inline —
  // it has NO network access, WIDGET_CSP's `connect-src 'none'` is the whole
  // exfiltration defence). The HTML is stored under ~/.manta/widgets/<id>/
  // and served from GET /widgets/<id> under the box's own hostname. Clients
  // are told about it on the bus as ONE kind, `widget`, with an `action`
  // discriminator — mirroring media.mjs's announcement. Behind the /api/* gate
  // (no exemption; pinned by test). See src/server/widgets.mjs.
  if (path === "/api/widgets") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const baseUrl = publicBaseUrl();
        const result = await registerWidget(
          {
            html: body?.html,
            title: body?.title,
            width: body?.width,
            height: body?.height,
            aspectRatio: body?.aspectRatio,
            ttlHours: body?.ttlHours,
            sessionId: body?.sessionID,
            messageId: body?.messageID,
          },
          {
            publish: (payload) => bus.publish({ kind: "widget", payload }),
            baseUrl,
          },
        );
        if (!result.ok) {
          respondJson(res, 400, { ok: false, error: result.error });
          return;
        }
        respondJson(res, 200, { ok: true, id: result.id, url: result.url });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): widget opencode tool — relays the message to the model.
      respondJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Secrets (secure key→value store) ----------
  // The user stores secrets (a GitHub PAT, an API key…) via the manta UI; the
  // value lives ONLY here on the box and is NEVER returned to the AI. The
  // remote AI's global opencode `secret_list` / `secret_provide` tools read
  // through here. `secret_provide` materializes the value to a 0600 file and
  // returns ONLY the path, so nothing secret reaches the transcript.
  //
  // GET    /api/secrets?sessionID=         → {secrets:[meta...]}  (values stripped;
  //                                          shared + this session's scoped)
  // GET    /api/secrets?all=1              → {secrets:[meta...]}  (everything, for the
  //                                          desktop "all" management view)
  // POST   /api/secrets        body {key, value, scope, sessionID, hint}
  //                                          → {ok, meta}  (400 bad input)  — UI only
  // POST   /api/secrets/provide body {key, sessionID}
  //                                          → {ok, path, key, hint}  — AI tool only
  // DELETE /api/secrets?id=                → {deleted:bool}  — UI only
  // Store mutations publish a `secrets.updated` bus event so the SecretsCard
  // refetches live. See src/server/secrets.mjs.
  if (path === "/api/secrets/provide") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        // for a task on a machine: nothing is written here, and the path named is the machine's
        const offBox = workers.authorizes(req);
        const result = await secretAccess.provide({ key: body?.key, sessionID: body?.sessionID, byDirectory: true, offBox });
        if (!result.ok) {
          respondJson(res, 400, { error: result.error });
          return;
        }
        const path = offBox ? join(MACHINE_HOME, SECRETS_DIRNAME, relative(secretsRoot(), result.path)) : result.path;
        respondJson(res, 200, { path, key: result.key, hint: result.hint });
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): secrets opencode tool — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }
  if (path === "/api/secrets") {
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await secretAccess.set(body);
        if (!result.ok) {
          respondJson(res, 400, { error: result.error });
          return;
        }
        respondJson(res, 200, { meta: result.meta });
        return;
      }
      if (req.method === "GET") {
        const sessionID = url.searchParams.get("sessionID") || undefined;
        const all = url.searchParams.get("all") === "1";
        const offBox = workers.authorizes(req);
        const secrets = await secretAccess.list({ sessionID, all: all && !offBox, byDirectory: true, offBox });
        respondJson(res, 200, { secrets });
        return;
      }
      if (req.method === "DELETE") {
        await handleApiDelete(req, url, res, deleteSecret);
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): secrets opencode tool — relays the message to the model.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // GET /api/model-list — the `model_list` tool's text (modelChoice.mjs).
  if (req.method === "GET" && path === "/api/model-list") {
    try {
      respondJson(res, 200, { text: await modelChoice.describeChoices() });
    } catch (e) {
      console.warn("[model-choice] couldn't read the model list:", e?.message ?? e);
      // class-2 (BET-1460): model_list opencode tool — the sentence goes to the model.
      respondJson(res, 500, { error: MODELS_UNAVAILABLE });
    }
    return;
  }

  // ---------- Resource snapshot (read-only headroom view) ----------
  // GET /api/resource-snapshot?directory=<optional absolute path>
  //                  → {ok, capturedAt, memory{…, opencodeCgroup}, cpu, disk, topProcesses,
  //                     containers, status, suggestedJobMemoryBytes, warnings}
  //                    (400 {ok:false,error} for a bad directory)
  // Called by the remote AI's global opencode `resource_snapshot` tool. Advisory
  // and read-only; partial results when a source fails. See
  // src/server/resourceSnapshot.mjs.
  if (path === "/api/resource-snapshot") {
    try {
      if (req.method === "GET") {
        const directory = url.searchParams.get("directory") || undefined;
        const result = await resourceSnapshot({ directory });
        if (!result.ok) {
          respondJson(res, 400, result);
          return;
        }
        respondJson(res, 200, result);
        return;
      }
      respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): resource_snapshot opencode tool — relays the message to the model.
      respondJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  // ---------- Native push (APNs) ----------
  // POST /push/focus       body = { sessionId, visible }  (suppress "done" for
  //                        the session the user is actively viewing)
  // POST /push/desktop-presence body = { idleSeconds, lockedSeconds, timeZone?, project? }  (desktop
  //                        Electron heartbeat — raw system-idle + screen-lock;
  //                        server decides away/present/gone; timeZone = the OS's
  //                        IANA zone, adopted by the box via boxTimeZone.mjs)
  // POST /push/register-apns body = { token }  (BET-181: iOS app registers its
  //                        APNs device token. Same Bearer gate as every other
  //                        /push/* route. Server-side mirror of the
  //                        /rpc/push:register-apns IPC channel so curl /
  //                        integration tests can drive it without a renderer.)
  // BET-559: the Web Push routes (/push/vapid, /push/subscribe,
  // /push/unsubscribe) served the retired mobile PWA and are deleted with it.
  if (req.method === "POST" && path.startsWith("/push/")) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      respondJson(res, 400, { error: "bad json" });
      return;
    }
    try {
      let result = { ok: true };
      if (path === "/push/focus") {
        result = push.setFocus({
          sessionId: body?.sessionId,
          visible: body?.visible,
        });
      } else if (path === "/push/desktop-presence") {
        // Desktop (Electron) heartbeat: raw system-idle + screen-lock
        // observations, posted unconditionally every 30s. Away/present/gone is
        // decided server-side (computeAwayAt / desktopState). Version skew is
        // deliberately unhandled: an old desktop posting {visible} sends no
        // idleSeconds, so the record shows idle 0 and reads "present" until its
        // heartbeats lapse the TTL, after which it is "gone" and mobile resumes.
        result = push.setDesktopPresence({
          idleSeconds: body?.idleSeconds,
          lockedSeconds: body?.lockedSeconds,
          project: body?.project,
        });
        // Fire-and-forget: the heartbeat has a 4s client timeout and must never wait on a unit
        // write or restart.
        boxTimeZone.noteReported(body?.timeZone);
        console.log(
          `[push] desktop-presence idle=${body?.idleSeconds}s locked=${body?.lockedSeconds ?? "-"} project=${result.project ?? "-"}`,
        );
      } else if (path === "/push/answer") {
        // Direct reply to a Question tool from a notification action button.
        // answers is string[][] (one array per question); the SW sends
        // [[label]] for the single-question quick-reply case.
        await oc.replyQuestion({
          requestId: body?.requestId,
          answers: body?.answers,
          sessionId: body?.sessionId,
        });
        result = { ok: true };
      } else if (path === "/push/register-apns") {
        // iOS Capacitor native push registration (BET-181 §3.2). The
        // renderer calls this via window.api.pushRegisterApns(token) (6-site
        // pattern → /rpc/push:register-apns → rpc.mjs dispatch → push.addApnsToken),
        // but we expose the bare HTTP route here too so curl tests and
        // future non-Capacitor clients can register a token directly. Same
        // addApnsToken path either way — single source of truth.
        if (typeof body?.token !== "string" || !body.token) {
          respondJson(res, 400, { error: "token is required" });
          return;
        }
        result = await push.addApnsToken(body.token);
      } else {
        respondJson(res, 404, { error: "not found" });
        return;
      }
      respondJson(res, 200, result);
    } catch (e) {
      // class-2 (BET-1460): native iOS shell + curl — the shell never surfaces the body; raw aids diagnostics.
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return;
  }

  // BET-559: the web/PWA client bundle is retired, so there is no static SPA
  // fallback to serve. Any GET that reached here matches no backend route —
  // 404 it. The server no longer hosts a web client.
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
};

// The conversation archive's mover (#93, src/server/historyMover.mjs): every few minutes, conversations idle for 14 days that nothing
// protects move into the compressed archive. Nothing is deleted for age; no setting, no route. Paused with the other background work.
const historyProtection = protectionSources({
  windows: () => tmux.listChatSessionIds(),
  runningSessions: () => oc.listActiveSessionIds({ strict: true }),
  queuedSessions: async () => [...promptDelivery.queuedSessions(), ...handoffEngine.busySessions()],
  waitingSessions: () => taskQuestions.owedSessions(),
  jobs: () => loadDelegateJobsStrictShared(),
  projectChats: async () => topicsEngine.live.live.threads().map((t) => t.liveSessionId),
  internalSessions: () => internalSessionIds(),
});
const historyMover = createHistoryMover({
  dbPath: resolveDbPath,
  read: knowledgeRunDbTask,
  write: runArchiveWrite,
  archive: historyArchive,
  readProtected: () => readProtected(historyProtection),
  chainOf: (id) => handoffEngine.chainOf(id),
  engine: oc.archiveEngine,
  blocked: () => (upgradeV2.isUpgradeMode() ? "an upgrade is running" : null),
  freeDiskBytes: async (dir) => {
    const s = await statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  },
});

// ---------- OpenCode V1 → V2 upgrade (slice C3, K3) ----------
// Durable, resumable state machine (src/server/upgradeV2.mjs). While it runs the box is in UPGRADE
// MODE (see the gate right after the auth gate in handleRequest). Pausing background work = stopping
// the three pollers that start turns / jobs on their own; resuming re-creates them.
const upgradePausable = { schedule: stopSchedulePoller, routines: stopRoutinesPoller, sweeper: stopDelegateSweeper, activity: stopDelegateActivityPoller, reconciler: () => stopDelegateReconciler?.(), handoff: pauseHandoffMaintenance };
// Pause / resume of the pollers that start work on their own: the upgrade stops them for its whole run, the history-file rebuild (below)
// for the minutes opencode is down.
const backgroundWork = {
  pauseBackground: async () => {
    for (const k of Object.keys(upgradePausable)) {
      try { upgradePausable[k]?.(); } catch { /* already stopped */ }
      upgradePausable[k] = null;
    }
    await historyMover.pause(); // the move in progress finishes first: OpenCode may be about to stop
  },
  resumeBackground: async () => {
    historyMover.resume();
    if (upgradePausable.schedule) return; // never ran a pause, or already resumed
    upgradePausable.schedule = startSchedulePoller(
      {
        sendPrompt: (args) => promptDelivery.deliver(args),
        isSwitching: (sid) => handoffEngine.isSwitching(sid),
        fireNotify: (args) => push.fireNotify({ ...args, source: "reminder" }),
        publish: (evt) => bus.publish(evt),
      },
      { intervalMs: 30000 },
    ).stop;
    upgradePausable.routines = startRoutinesPoller(routinesEngine).stop;
    upgradePausable.sweeper = delegateEngine.startSweeper().stop;
    upgradePausable.activity = delegateEngine.startActivityPoller().stop;
    stopDelegateReconciler = delegateEngine.startActiveSessionReconciler().stop;
    upgradePausable.reconciler = () => stopDelegateReconciler?.();
    resumeHandoffMaintenance();
    upgradePausable.handoff = pauseHandoffMaintenance;
  },
};
const upgradeV2 = createUpgradeV2(
  createUpgradeDeps({
    mantaHome: PROJECT_ROOT,
    // the verify step's test turn runs on a light model of the user's approved ones, by their provider order (none: the turn is skipped)
    resolveVerifyModel: () => resolveModelForClass("upgrade-verify", { configGet: () => local.configGet() }),
    publish: (evt) => bus.publish(evt),
    notify: (args) => push.fireNotify({ ...args, source: "upgrade" }),
    services: backgroundWork,
  }),
);
const upgradeRoutes = createUpgradeRoutes(upgradeV2);
// Resume an interrupted upgrade, or start one when this release finds a V1 history DB to migrate.
// Never blocks startup and never throws into it.
upgradeV2.boot().catch((e) => console.warn("[upgrade] boot hook failed:", e?.message ?? e));

// One-time rebuild of the conversation history file once enough of it is free space (src/server/historyShrink.mjs; spec
// docs/superpowers/specs/2026-12-21-history-file-one-time-shrink.md). At night, with nothing running. A restart mid-rebuild is finished or
// undone by boot() before the nightly check starts. No setting, no route: clients only see the fixed sentence while opencode is down.
const historyShrink = createHistoryShrink({
  ...createHistoryShrinkIo({}),
  background: backgroundWork,
  // why work is running right now, or null: a turn (a pending question holds its turn), a task or a prompt waiting for a busy conversation
  busy: async () => {
    if (upgradeV2.isUpgradeMode()) return "an upgrade is running";
    const turns = workers.localSessions(await oc.listActiveSessionIds()).length;
    if (turns > 0) return `${turns} turn${turns === 1 ? "" : "s"} running`;
    const tasks = workers.boxTasks(liveJobIds(await delegateEngine.loadRecordsStrict()), await delegateEngine.loadRecords()).size;
    if (tasks > 0) return `${tasks} background task${tasks === 1 ? "" : "s"} running or queued`;
    const queued = promptDelivery.queuedCount();
    if (queued > 0) return `${queued} prompt${queued === 1 ? "" : "s"} waiting`;
    return null;
  },
});
historyMover.start();
historyShrink
  .boot()
  .then(() => startPoller(() => historyShrink.check(), { intervalMs: 10 * 60_000, label: "history-shrink", immediate: false }))
  .catch((e) => console.warn("[history-shrink] start failed:", e?.message ?? e));

// The stop is graceful (drain.mjs): the listeners below are registered with the drain, and every request goes through its wrapper.
httpDrain = createDrain({ wsClients: () => wss.clients });
// opencode requests made for an /api request are counted under its route in `[latency] oc-req` (ocSource.mjs).
const handleRouted = (req, res) => runAsRouteOcSource(req.method, req.url, () => handleRequest(req, res));
const server = httpDrain.attach(createServer(httpDrain.wrap(handleRouted)));

// ---------- WebSocket: /events live stream + /pty terminal bridge ----------
//
// /events — SSE alternative for iOS standalone PWAs, which can't reliably
// receive EventSource. Same bus + envelope as the HTTP /events SSE route.
//
// /pty (BET-158) — binary-safe terminal WS. Bridges to the ephemeral
// pty module (src/server/pty.mjs) the same way Terminal.tsx uses pty:* RPC
// channels. Client→server is JSON control strings (typed messages:
// data/resize); server→client is raw terminal bytes. The endpoint is gated
// like the rest of the surface; browsers without an Authorization header
// use ?token=<box_token>.

const wss = new WebSocketServer({ noServer: true });
const voiceWss = new WebSocketServer({ noServer: true, maxPayload: VOICE_MAX_PAYLOAD });

const handleUpgrade = (req, socket, head) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (workers.pipeUpgrade(req, socket, head, url.pathname)) return;

  // Auth gate for WS upgrades. Browsers can't set an Authorization header on a
  // WebSocket, so the token also travels as a ?token= query param; non-browser
  // clients may still use the header. /events + /pty are gated. The ?token=
  // fallback is scoped to those paths ONLY by authorizationForRequest (a
  // header always wins; the query token is honored only on the allowlisted
  // stream paths). Reject with an HTTP 401 handshake response before the
  // upgrade.
  const wsAuth = authEngine.authorize({
    method: "GET",
    path: url.pathname,
    authorization: authorizationForRequest(
      url.pathname,
      req.headers["authorization"],
      url.searchParams.get("token"),
    ),
  });
  if (!wsAuth.ok) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  // Upgrade mode (K3): /pty and any other WS route get the same 503 the HTTP routes do —
  // refused before the handshake. /events stays open (it carries the upgrade progress).
  if (upgradeRoutes.refuseWebSocket(socket, url.pathname)) return;

  if (url.pathname === "/events") {
    // Live event stream over WS (SSE alternative for iOS standalone PWAs,
    // which can't reliably receive EventSource). Same bus + envelope.
    wss.handleUpgrade(req, socket, head, (ws) => attachEventsWs(legacyQuestions.busFor(req.headers["user-agent"]), ws, { kinds: parseKindsParam(url.searchParams.get("kinds")), inFlightText: (sid) => streamInterp.inFlightText(sid) }));
    return;
  }
  if (url.pathname === "/voice") {
    voiceWss.handleUpgrade(req, socket, head, (ws) => void voice.accept(ws));
    return;
  }
  if (url.pathname === "/pty") {
    // Binary-safe terminal bridge (BET-158). Direct clients (header bearer
    // or ?token=<box_token>) connect here for a low-latency raw-byte
    // terminal stream.
    wss.handleUpgrade(req, socket, head, (ws) => attachPtyWs(ws, url, { resolveLauncher: (l) => resolveLauncherForSpawn(l, { configGet: local.configGet }) }));
    return;
  }
  socket.destroy();
};

server.on("upgrade", handleUpgrade);

server.listen(PORT, HOST, () => {
  ownServers.start();
  console.log(`manta listening on http://${HOST}:${PORT}`);
  startHangWatchdog(); // from here on only: start-up may run long one-off migrations
  workers.start();

  // Attached files are kept outside every project: a box that asks before reading there allows that one folder.
  void editOpencodeConfig((cfg) => keptFilesAccessEdits(cfg)).then((r) => {
    if (!r.ok) console.warn(`[attachments] couldn't allow reading kept files: ${r.error}`);
  });

  // Warm the model ledger's 30-day horizon a few seconds after boot. The load runs in the
  // db worker thread (modelLedger → dbOffload), so it costs the event loop nothing, and the
  // first optimizer / routing read then finds it ready instead of degrading to
  // { supported:false } while a cold load runs. Best-effort: no db yet (an upgrade in
  // progress) or any failure just means the first reader pays the cold load as before.
  setTimeout(() => {
    getDb()
      .then((db) => (db ? fetchLedgerRows(db, Date.now() - 30 * 24 * 60 * 60 * 1000) : null))
      .catch(() => {});
  }, 5000).unref?.();

  // Register this box with the hosted gateway so push (APNs) works and so the
  // gateway can publish the per-box DNS A record (BET-198 / BET-199).
  // Fire-and-forget: the call is best-effort (it never throws) and a slow /
  // failing gateway must NOT hold up the HTTP server. Retried on next boot.
  // The box must have run ensureAuth() first so box_id is on disk.
  registerWithGateway().catch((err) => {
    console.warn(`[gateway-register] unexpected: ${String(err?.message ?? err)}`);
  });
});

// One listener per tailnet address. MANTA_TAILNET_HOST is a comma-separated
// LIST because MagicDNS publishes both the node's IPv4 and its IPv6 under the
// same name — binding only one of them leaves an advertised address that
// stalls callers instead of refusing them. See src/server/tailnet.mjs.
//
// Each address gets its own server + independent retry: an IPv6 that cannot be
// bound (a tailnet without IPv6, a host with it disabled) must never take the
// working IPv4 listener down with it.
for (const tailnetHost of parseTailnetHosts(TAILNET_HOST)) {
  const tailnetServer = httpDrain.attach(createServer(httpDrain.wrap(handleRouted)));
  tailnetServer.on("upgrade", handleUpgrade);
  // IPv6 literals need brackets in a URL, but NOT when handed to listen().
  const display = tailnetHost.includes(":") ? `[${tailnetHost}]` : tailnetHost;
  const listenTailnet = () => {
    tailnetServer.listen(PORT, tailnetHost, () => {
      console.log(`manta listening on http://${display}:${PORT} (tailnet)`);
    });
  };
  tailnetServer.on("error", (err) => {
    console.warn(`[tailnet ${display}] listener error (${err.code ?? err.message}); retrying in 30s`);
    const t = setTimeout(listenTailnet, 30_000);
    t.unref();
  });
  listenTailnet();
}
