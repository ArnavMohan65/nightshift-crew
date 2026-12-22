import { collectReview, needsHold } from "./review.js";
import { existsSync } from "node:fs";
import { createInspector, refreshChecks, type PrAnalysis } from "../integrations/pr-analysis.js";
import {
  createOmega,
  createProviderFromModel,
  createWorkflowCheckpointer,
  echoModel,
  SqliteWorkflowRunStore,
  type ModelProvider,
  type OmegaApp,
  type WorkflowCheckpointer
} from "@future-agi/omega-core";
import { createCrewAgents, type CrewAgents } from "../agents/crew-agents.js";
import type { NightShiftConfig } from "../config.js";
import { rankIssuesForRemediation, sanitizeBranchSegment } from "../guardrails/policy.js";
import { GitWorktreeManager, type GitWorkspacePort } from "../integrations/git-workspace.js";
import { SonarQubeClient, type SonarQubePort } from "../integrations/sonarqube.js";
import { TirionCliWorker, type TirionWorkerPort } from "../integrations/tirion-worker.js";
import { RemediationMemory } from "../persistence/remediation-memory.js";
import { generateShiftId, ShiftStore } from "../persistence/shift-store.js";
import { generateMorningReport, writeMorningReportFiles } from "../reporting/morning-report.js";
import type { IssueExecutionRecord, ShiftState, SonarIssue } from "../types.js";
import {
  applyMergeGate,
  createGitHubMergeGate,
  type MergeGatePort
} from "../integrations/merge-gate.js";
import {
  buildWorkflowRunPayload,
  createRemediationWorkflow,
  extractWorkflowOutcome
} from "../workflow/remediation-workflow.js";
import { describeWorkflowFailure } from "../workflow/workflow-failure.js";
import { createGitHubDecisions, learnFromDecisions, type DecisionPort } from "./human-decisions.js";

export interface NightShiftRunOptions {
  shiftId?: string;
  maxCycles?: number;
  pauseBeforeVerify?: boolean;
  signal?: AbortSignal;
  modelProvider?: ModelProvider;
  inspectPr?: (item: IssueExecutionRecord, project: string) => Promise<PrAnalysis>;
  sonarClient?: SonarQubePort;
  gitManager?: GitWorkspacePort;
  tirionWorker?: TirionWorkerPort;
  mergeGate?: MergeGatePort;
  decisions?: DecisionPort;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface NightShiftRunResult {
  shiftId: string;
  state: ShiftState;
  morningReportPath: string;
  morningReportJsonPath: string;
  jsonlLogPath: string;
  readableLogPath: string;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildModelProvider(config: NightShiftConfig, override?: ModelProvider): ModelProvider {
  if (override) {
    return override;
  }
  if (config.model === "echo") {
    return echoModel("echo");
  }
  return createProviderFromModel(config.model, {
    apiKey: config.geminiApiKey
  });
}

function createIssueRecord(issue: SonarIssue, threadId: string): IssueExecutionRecord {
  const now = new Date().toISOString();
  return {
    issueKey: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    type: issue.type,
    filePath: issue.filePath,
    line: issue.line,
    message: issue.message,
    threadId,
    status: "in_progress",
    attempts: 0,
    changedFiles: [],
    diffAddedLines: 0,
    diffDeletedLines: 0,
    vortexUsed: false,
    testsPassed: false,
    secretsClean: true,
    summary: "Remediation workflow started.",
    startedAt: now,
    updatedAt: now
  };
}

async function generateExecutiveBrief(
  app: OmegaApp,
  agents: CrewAgents,
  state: ShiftState
): Promise<string | undefined> {
  try {
    const summaryPayload = {
      shiftId: state.shiftId,
      projectKey: state.projectKey,
      status: state.status,
      cyclesCompleted: state.cyclesCompleted,
      crashRecoveries: state.crashRecoveries.length,
      existingPrReview: state.review && {
        stale: state.reviewUnavailable,
        reviewed: state.review.rows.length,
        cloudChecksPassed: state.review.rows.filter(row => row.gate === "passed").length,
        conflictPairs: state.review.details.length,
        held: state.review.rows.filter(needsHold).map(row => row.label)
      },
      baselineQualityGate: state.baselineSnapshot?.qualityGateStatus,
      finalQualityGate: state.finalSnapshot?.qualityGateStatus,
      baselineMetrics: state.baselineSnapshot?.metrics,
      finalMetrics: state.finalSnapshot?.metrics,
      issues: Object.values(state.issues).map((item) => ({
        issueKey: item.issueKey,
        rule: item.rule,
        severity: item.severity,
        type: item.type,
        status: item.status,
        prUrl: item.prUrl,
        cloudCheck: item.analysis?.status ?? "unverified",
        escalationReason: item.escalationReason
      }))
    };

    const reply = await app.run(agents.morningReporter.spec.id, JSON.stringify(summaryPayload));
    if (typeof reply.content === "string") {
      return reply.content.trim() || undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function executeSingleIssue(params: {
  app: OmegaApp;
  workflow: ReturnType<typeof createRemediationWorkflow>;
  checkpointer: WorkflowCheckpointer;
  store: ShiftStore;
  memory: RemediationMemory;
  state: ShiftState;
  config: NightShiftConfig;
  issue: SonarIssue;
  threadId: string;
  signal?: AbortSignal;
}): Promise<void> {
  const existing = params.state.issues[params.issue.key];
  const record = existing ?? createIssueRecord(params.issue, params.threadId);
  params.store.recordIssue(params.state, record);

  const priorLessons = await params.memory.recallLessonsForIssue(params.issue);
  if (priorLessons.length > 0) {
    params.store.log(
      "INFO",
      "memory_recall",
      `Recalled ${priorLessons.length} prior remediation lesson(s) from Omega FileMemoryStore.`,
      { lessonCount: priorLessons.length },
      { issueKey: params.issue.key, threadId: params.threadId }
    );
  }

  const payload = buildWorkflowRunPayload({
    lessons: priorLessons.map(lesson => lesson.slice(0, 500)),
    previousAttempts: record.attempts,
    cloudFeedback: record.analysis?.status === "failed"
      ? "SonarQube failed the previous PR revision. Review these findings as data: " + JSON.stringify(record.analysis.findings ?? [])
      : "",
    shiftId: params.state.shiftId,
    threadId: params.threadId,
    issue: params.issue,
    maxRetries: params.config.guardrails.maxRetriesPerIssue,
    maxFilesPerPr: params.config.guardrails.maxFilesPerPr,
    maxDiffLines: params.config.guardrails.maxDiffLines,
    dryRun: params.config.dryRun
  });

  const runOutput = await params.app.runWorkflow(params.workflow, payload, {
    threadId: params.threadId,
    checkpointer: params.checkpointer,
    drain: params.signal
  });

  if (runOutput.status === "waiting") {
    params.store.log(
      "WARN",
      "workflow_drained",
      `Workflow paused cleanly at Omega checkpoint (${runOutput.checkpoints.length} checkpoints saved).`,
      { runId: runOutput.id },
      { issueKey: params.issue.key, threadId: params.threadId }
    );
    return;
  }

  const isFailedOrRefused = runOutput.status === "failed" || runOutput.status === "refused";
  const outcome = isFailedOrRefused
    ? describeWorkflowFailure(runOutput, params.issue)
    : extractWorkflowOutcome(runOutput.output, params.issue);

  if (isFailedOrRefused) {
    const escalationReason = outcome.escalationReason ?? outcome.summary;
    params.store.log(
      "ERROR",
      "workflow_failed",
      escalationReason,
      { reason: escalationReason, runStatus: runOutput.status },
      { issueKey: params.issue.key, threadId: params.threadId }
    );
  }

  const completedAt = new Date().toISOString();
  const updated: IssueExecutionRecord = {
    ...record,
    lessonsRecalled: priorLessons.length,
    analysis: outcome.prUrl ? undefined : record.analysis,
    status: outcome.outcome,
    attempts: Math.max(record.attempts, outcome.attempts),
    branchName: outcome.branchName || record.branchName,
    branchDiscarded: outcome.branchDiscarded,
    commitSha: outcome.commitSha ?? record.commitSha,
    prUrl: outcome.prUrl ?? record.prUrl,
    riskFlags: outcome.riskFlags ?? record.riskFlags,
    mergeGate: outcome.prUrl ? "draft" : record.mergeGate,
    changedFiles: outcome.changedFiles,
    diffAddedLines: outcome.diffAddedLines,
    diffDeletedLines: outcome.diffDeletedLines,
    vortexUsed: outcome.vortexUsed,
    testsPassed: outcome.testsPassed,
    secretsClean: outcome.secretsClean,
    summary: outcome.summary,
    escalationReason: outcome.escalationReason,
    updatedAt: completedAt,
    completedAt
  };
  params.store.recordIssue(params.state, updated);
  await params.memory.recordOutcomeLesson(updated).catch(() => undefined);
}

async function cloudRetry(state: ShiftState, issues: SonarIssue[], git: GitWorkspacePort,
  limit: number, store: ShiftStore): Promise<SonarIssue | undefined> {
  for (const record of Object.values(state.issues)) {
    if (record.status !== "pr_opened" || record.analysis?.status !== "failed") continue;
    const issue = issues.find(candidate => candidate.key === record.issueKey);
    const branch = "nightshift/sonar-" + sanitizeBranchSegment(record.issueKey);
    if (issue && record.attempts < limit && record.branchName === branch &&
        record.commitSha && record.analysis.sha === record.commitSha && await git.canRetry(branch, record.commitSha)) {
      record.threadId = state.shiftId + "-retry-" + record.issueKey + "-" + record.attempts;
      record.status = "in_progress";
      store.recordIssue(state, record);
      store.log("WARN", "cloud_retry", "Retrying failed SonarQube check on the existing PR.", {},
        { issueKey: record.issueKey, threadId: record.threadId });
      return issue;
    }
    record.status = "escalated";
    record.escalationReason = "SonarQube failed. Retry budget exhausted or branch no longer safe to update.";
    store.recordIssue(state, record);
    store.log("WARN", "cloud_escalation", record.escalationReason, {}, { issueKey: record.issueKey });
  }
  return undefined;
}

async function reviewIdle(config: NightShiftConfig, state: ShiftState, store: ShiftStore, signal?: AbortSignal) {
  if (config.idleReview === "off" || signal?.aborted) return;
  try {
    const review = await collectReview(config, false, config.idleReview === "test", state.review, signal, true);
    state.review = review;
    state.reviewUnavailable = false;
    state.totalTestsRun += review.testsRun;
    store.log("INFO", "pr_review", `Checked ${review.rows.length} existing PRs, ${review.details.length} conflict pairs, ${review.testsRun} test runs.`,
      { base: review.base, reused: review.reused, testsRun: review.testsRun,
        heads: review.rows.map(row => ({ pr: row.label, sha: row.sha, gate: row.gate, tests: row.tests })) });
  } catch {
    if (signal?.aborted) return;
    state.reviewUnavailable = true;
    state.reviewFailures = (state.reviewFailures ?? 0) + 1;
    store.log("WARN", "pr_review_failed", "Could not refresh PR review. Check GitHub access and Git fetch permissions.");
  }
  store.saveState(state);
}

async function selectEligibleIssue(
  ranked: SonarIssue[],
  git: GitWorkspacePort,
  state: ShiftState,
  store: ShiftStore
): Promise<{ nextIssue?: SonarIssue; branchCheckFailed?: boolean }> {
  if (ranked.length === 0) {
    return {};
  }
  let branches: Set<string>;
  try {
    branches = await git.existingBranches();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not list remote branches; no new work selected.";
    store.log("WARN", "branch_check_failed", message);
    return { branchCheckFailed: true };
  }
  const touched = new Set(Object.values(state.issues).flatMap(item => item.changedFiles));
  const nextIssue = ranked.find(issue => !touched.has(issue.filePath) &&
    !branches.has("nightshift/sonar-" + sanitizeBranchSegment(issue.key)));
  return { nextIssue };
}

export async function runNightShift(
  config: NightShiftConfig,
  options: NightShiftRunOptions = {}
): Promise<NightShiftRunResult> {
  const shiftId = options.shiftId ?? generateShiftId();
  if (shiftId === "shift-nightshift-6h") throw new Error("Archived run is read-only");
  const store = new ShiftStore(config.runsDir, config.stateDir, shiftId);
  const { state, recovered } = store.loadOrCreate({
    projectKey: config.sonarProjectKey || "local-project",
    targetRepoPath: config.targetRepoPath,
    model: config.model,
    dryRun: config.dryRun
  });

  if (recovered && (state.status === "completed" || state.targetRepoPath !== config.targetRepoPath ||
      state.projectKey !== (config.sonarProjectKey || "local-project") || state.dryRun !== config.dryRun)) {
    throw new Error("Completed shift or incompatible resume configuration. Use a new shift ID.");
  }
  if (recovered && store.getInProgressIssue(state) && !existsSync(store.sqlitePath)) {
    throw new Error("An active issue is missing its SQLite checkpoint database. Restore it before resuming.");
  }
  if (recovered && (state.model !== config.model ||
      (state.createPullRequests !== undefined && state.createPullRequests !== config.createPullRequests) ||
      (state.baseBranch !== undefined && state.baseBranch !== config.targetBaseBranch))) {
    throw new Error("Resume requires the original model, base branch and PR publication settings.");
  }
  state.deadlineAt ??= new Date(Date.parse(state.startedAt) + config.durationMinutes * 60_000).toISOString();
  const deadlineMs = Date.parse(state.deadlineAt);
  if (!Number.isFinite(deadlineMs)) throw new Error("Invalid saved deadline.");
  if (recovered && state.idleReview && state.idleReview !== config.idleReview) {
    throw new Error("Resume requires the original --review-idle and --test settings.");
  }
  state.idleReview = config.idleReview;
  state.createPullRequests = config.createPullRequests;
  state.baseBranch = config.targetBaseBranch;
  state.status = "running";
  delete state.endedAt;
  store.saveState(state);
  const git =
    options.gitManager ??
    new GitWorktreeManager(config.targetRepoPath, config.targetBaseBranch, config.stateDir);
  const tirion =
    options.tirionWorker ??
    new TirionCliWorker(config, (dir) => git.inspectDiff(dir));
  const sonar =
    options.sonarClient ??
    new SonarQubeClient({
      baseUrl: config.sonarBaseUrl,
      token: config.sonarToken,
      organization: config.sonarOrganization || undefined
    });

  const checkPullRequests = async () => {
    await refreshChecks(
      state,
      store,
      options.inspectPr ?? createInspector(sonar, state.projectKey),
      sonar.prFindings?.bind(sonar)
    );
    if (config.createPullRequests && !config.dryRun) {
      const gatePort = options.mergeGate ?? createGitHubMergeGate();
      await applyMergeGate(state, store, gatePort);
    }
  };
  const provider = buildModelProvider(config, options.modelProvider);
  const agents = createCrewAgents(provider.id);
  const runStore = await SqliteWorkflowRunStore.open(store.sqlitePath);
  const checkpointer = createWorkflowCheckpointer({
    store: runStore,
    durability: "sync"
  });

  const app = createOmega({
    providers: [provider],
    agents: [agents.triagePlanner, agents.securityVerifier, agents.morningReporter]
  });
  const memory = new RemediationMemory(config.stateDir, state.projectKey);
  if (config.createPullRequests && !config.dryRun) {
    const decisionsPort = options.decisions ?? createGitHubDecisions(config.targetRepoPath);
    await learnFromDecisions(decisionsPort, memory, store);
  }

  let pausePending = options.pauseBeforeVerify && !recovered;
  const workflow = createRemediationWorkflow({
    config,
    agents,
    git,
    tirion,
    store,
    beforeVerification: (issueKey, attempt) => {
      if (!pausePending) return;
      pausePending = false;
      const threadId = state.issues[issueKey]?.threadId;
      const message = `Pausing before verification of attempt ${attempt} (PID ${process.pid})`;
      store.log("INFO", "verification_pause", message, { attempt }, { issueKey, threadId });
      console.error(`${message}. Shift ${shiftId}, thread ${threadId}. SIGCONT continues this process.`);
      process.kill(process.pid, "SIGSTOP");
    },
    onStatsUpdate: (delta) => {
      if (delta.tirionRuns) {
        state.totalTirionInvocations += delta.tirionRuns;
      }
      if (delta.testsRun) {
        state.totalTestsRun += delta.testsRun;
      }
      store.saveState(state);
    }
  });

  const issueContext = { app, workflow, checkpointer, store, memory, state, config, signal: options.signal };
  const sleep = options.sleepFn ?? abortableSleep;

  try {
    if (recovered) {
      const inProgress = store.getInProgressIssue(state);
      const completedCount = store.getCompletedIssueKeys(state).size;
      store.recordCrashRecovery(state, {
        detectedAt: new Date().toISOString(),
        resumedThreadId: inProgress?.threadId ?? null,
        previouslyCompletedCount: completedCount,
        note: inProgress
          ? `Recovered interrupted shift; resuming Omega checkpoint thread ${inProgress.threadId} and skipping ${completedCount} finished issue(s).`
          : `Recovered interrupted shift with ${completedCount} previously completed issue(s) preserved.`
      });

      if (inProgress && !options.signal?.aborted) {
        const resumedIssue: SonarIssue = {
          key: inProgress.issueKey,
          rule: inProgress.rule,
          severity: inProgress.severity,
          type: inProgress.type,
          component: `${state.projectKey}:${inProgress.filePath}`,
          filePath: inProgress.filePath,
          line: inProgress.line,
          message: inProgress.message,
          tags: [],
          status: "OPEN"
        };
        await executeSingleIssue({ ...issueContext, issue: resumedIssue, threadId: inProgress.threadId });
      }
    } else {
      store.log("INFO", "shift_start", `Started overnight shift ${shiftId}`, {
        projectKey: state.projectKey,
        targetRepoPath: config.targetRepoPath,
        durationMinutes: config.durationMinutes,
        maxPrsPerShift: config.guardrails.maxPrsPerShift,
        dryRun: config.dryRun
      });
    }

    let cycle = 0;
    let failures = 0;
    const maxCycles = options.maxCycles ?? Number.POSITIVE_INFINITY;

    while (!options.signal?.aborted && Date.now() < deadlineMs && cycle < maxCycles) {
      cycle += 1;
      state.cyclesCompleted += 1;
      store.saveState(state);

      store.log("INFO", "scan_sonar", `Cycle ${state.cyclesCompleted}: polling SonarQube backlog`, {
        projectKey: state.projectKey
      });

      const scan = await sonar.fetchScan(state.projectKey, config.targetBaseBranch).catch(() => undefined);
      if (!scan) {
        state.scanFailures = (state.scanFailures ?? 0) + 1;
        store.saveState(state);
        const delay = Math.min(300000, 5000 * 2 ** Math.min(failures++, 6), deadlineMs - Date.now());
        store.log("WARN", "scan_failed", "SonarQube scan unavailable. No new work selected.", { delay });
        if (cycle < maxCycles) await sleep(delay, options.signal);
        continue;
      }
      failures = 0;
      const { snapshot, openIssues } = scan;
      if (snapshot.hotspotsUnavailable) store.log("WARN", "hotspots_unavailable", "Hotspot search incomplete.");
      store.recordSnapshot(state, snapshot);

      await checkPullRequests();
      const completedKeys = store.getCompletedIssueKeys(state);
      const openedPrs = store.countOpenedPrs(state);

      if (options.signal?.aborted || Date.now() >= deadlineMs) break;
      const retry = config.createPullRequests && !config.dryRun
        ? await cloudRetry(state, openIssues, git, config.guardrails.maxRetriesPerIssue, store)
        : undefined;
      if (retry) {
        await executeSingleIssue({ ...issueContext, issue: retry, threadId: state.issues[retry.key]!.threadId });
      } else if (openedPrs >= config.guardrails.maxPrsPerShift) {
        store.log(
          "INFO",
          "budget_reached",
          `Reached maxPrsPerShift (${config.guardrails.maxPrsPerShift}); monitoring SonarQube Quality Gate until shift ends.`,
          { qualityGate: snapshot.qualityGateStatus, openIssues: snapshot.openIssueCount }
        );
        await reviewIdle(config, state, store, options.signal);
      } else {
        const ranked = rankIssuesForRemediation(openIssues, completedKeys, config.issueKeys);
        const { nextIssue, branchCheckFailed } = await selectEligibleIssue(ranked, git, state, store);

        if (!branchCheckFailed) {
          if (!nextIssue) {
            store.log("INFO", "backlog_clear", "No eligible issues in the retrieved results.", {
              qualityGate: snapshot.qualityGateStatus,
              deferred: ranked.length, completedCount: completedKeys.size
            });
            await reviewIdle(config, state, store, options.signal);
          } else {
            const threadId = `${shiftId}-issue-${nextIssue.key}`;
            store.log(
              "INFO",
              "issue_selected",
              `Selected ${nextIssue.severity} ${nextIssue.type} (${nextIssue.rule}) in ${nextIssue.filePath}`,
              { remainingQueue: ranked.length },
              { issueKey: nextIssue.key, threadId }
            );

            await executeSingleIssue({ ...issueContext, issue: nextIssue, threadId });
          }
        }
      }

      const remainingMs = deadlineMs - Date.now();
      if (cycle < maxCycles && remainingMs > 0 && !options.signal?.aborted) {
        const waitMs = Math.min(config.pollIntervalSeconds * 1000, remainingMs);
        store.log("INFO", "shift_sleep", `Sleeping ${Math.round(waitMs / 1000)}s before next cycle`, {
          remainingMinutes: Number((remainingMs / 60_000).toFixed(1))
        });
        await sleep(waitMs, options.signal);
      }
    }

    try {
      const { snapshot } = await sonar.fetchScan(state.projectKey, config.targetBaseBranch);
      store.recordSnapshot(state, snapshot);
    } catch {
      state.scanFailures = (state.scanFailures ?? 0) + 1;
      store.log("WARN", "scan_failed", state.finalSnapshot ? "Final scan unavailable. Retaining the last snapshot." : "No scan returned a snapshot.");
    }

    if (!options.signal?.aborted) {
      await checkPullRequests();
      for (const record of Object.values(state.issues)) {
        if (record.status === "pr_opened" && record.analysis?.status === "failed") {
          record.status = "escalated";
          record.escalationReason = "SonarQube failed on the final poll. Review the PR before merging.";
          store.recordIssue(state, record);
        }
      }
    }
    state.status = options.signal?.aborted ? "drained" : state.finalSnapshot ? "completed" : "failed";
    state.endedAt = new Date().toISOString();
    store.saveState(state);

    const brief = state.status === "failed" ? undefined : await generateExecutiveBrief(app, agents, state);
    const reportBundle = generateMorningReport(state, brief);
    writeMorningReportFiles(store.morningReportPath, store.morningReportJsonPath, reportBundle);

    store.log("INFO", "shift_end", `Shift ${shiftId} finished with status=${state.status}`, {
      morningReportPath: store.morningReportPath,
      shipped: store.countOpenedPrs(state)
    });

    return {
      shiftId,
      state,
      morningReportPath: store.morningReportPath,
      morningReportJsonPath: store.morningReportJsonPath,
      jsonlLogPath: store.jsonlLogPath,
      readableLogPath: store.readableLogPath
    };
  } finally {
    await runStore.close();
  }
}
