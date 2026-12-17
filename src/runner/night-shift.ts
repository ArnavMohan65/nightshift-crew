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
import { rankIssuesForRemediation } from "../guardrails/policy.js";
import { GitWorktreeManager, type GitWorkspacePort } from "../integrations/git-workspace.js";
import { SonarQubeClient, type SonarQubePort } from "../integrations/sonarqube.js";
import { TirionCliWorker, type TirionWorkerPort } from "../integrations/tirion-worker.js";
import { RemediationMemory } from "../persistence/remediation-memory.js";
import { generateShiftId, ShiftStore } from "../persistence/shift-store.js";
import { generateMorningReport, writeMorningReportFiles } from "../reporting/morning-report.js";
import type { IssueExecutionRecord, ShiftState, SonarIssue } from "../types.js";
import {
  buildWorkflowRunPayload,
  createRemediationWorkflow,
  extractWorkflowOutcome
} from "../workflow/remediation-workflow.js";

export interface NightShiftRunOptions {
  shiftId?: string;
  maxCycles?: number;
  signal?: AbortSignal;
  modelProvider?: ModelProvider;
  sonarClient?: SonarQubePort;
  gitManager?: GitWorkspacePort;
  tirionWorker?: TirionWorkerPort;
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

  const outcome = extractWorkflowOutcome(runOutput.output, params.issue);
  const completedAt = new Date().toISOString();
  const updated: IssueExecutionRecord = {
    ...record,
    status: outcome.outcome,
    attempts: outcome.attempts,
    branchName: outcome.branchName,
    commitSha: outcome.commitSha,
    prUrl: outcome.prUrl,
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

export async function runNightShift(
  config: NightShiftConfig,
  options: NightShiftRunOptions = {}
): Promise<NightShiftRunResult> {
  const shiftId = options.shiftId ?? generateShiftId();
  const store = new ShiftStore(config.runsDir, config.stateDir, shiftId);
  const { state, recovered } = store.loadOrCreate({
    projectKey: config.sonarProjectKey || "local-project",
    targetRepoPath: config.targetRepoPath,
    model: config.model,
    dryRun: config.dryRun
  });

  const git =
    options.gitManager ??
    new GitWorktreeManager(config.targetRepoPath, config.targetBaseBranch, config.stateDir);
  const tirion =
    options.tirionWorker ??
    new TirionCliWorker(config, async (dir) => {
      const stats = await git.inspectDiff(dir);
      return { changedFiles: stats.changedFiles, added: stats.added, deleted: stats.deleted };
    });
  const sonar =
    options.sonarClient ??
    new SonarQubeClient({
      baseUrl: config.sonarBaseUrl,
      token: config.sonarToken,
      organization: config.sonarOrganization || undefined
    });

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

  const workflow = createRemediationWorkflow({
    config,
    agents,
    git,
    tirion,
    store,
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

  const sleep = options.sleepFn ?? abortableSleep;
  const deadlineMs = Date.now() + config.durationMinutes * 60_000;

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
        await executeSingleIssue({
          app,
          workflow,
          checkpointer,
          store,
          memory,
          state,
          config,
          issue: resumedIssue,
          threadId: inProgress.threadId,
          signal: options.signal
        });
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
    const maxCycles = options.maxCycles ?? Number.POSITIVE_INFINITY;

    while (!options.signal?.aborted && Date.now() < deadlineMs && cycle < maxCycles) {
      cycle += 1;
      state.cyclesCompleted += 1;
      store.saveState(state);

      store.log("INFO", "scan_sonar", `Cycle ${state.cyclesCompleted}: polling SonarQube backlog`, {
        projectKey: state.projectKey
      });

      const snapshot = await sonar.fetchSnapshot(state.projectKey, config.targetBaseBranch);
      store.setBaselineSnapshot(state, snapshot);
      store.setFinalSnapshot(state, snapshot);

      const completedKeys = store.getCompletedIssueKeys(state);
      const openedPrs = store.countOpenedPrs(state);

      if (openedPrs >= config.guardrails.maxPrsPerShift) {
        store.log(
          "INFO",
          "budget_reached",
          `Reached maxPrsPerShift (${config.guardrails.maxPrsPerShift}); monitoring SonarQube Quality Gate until shift ends.`,
          { qualityGate: snapshot.qualityGateStatus, openIssues: snapshot.openIssueCount }
        );
      } else {
        const openIssues = await sonar.fetchOpenIssues(state.projectKey, config.targetBaseBranch);
        const ranked = rankIssuesForRemediation(openIssues, completedKeys);
        const nextIssue = ranked[0];

        if (!nextIssue) {
          store.log("INFO", "backlog_clear", "No remaining actionable SonarQube findings.", {
            qualityGate: snapshot.qualityGateStatus,
            completedCount: completedKeys.size
          });
        } else {
          const threadId = `${shiftId}-issue-${nextIssue.key}`;
          store.log(
            "INFO",
            "issue_selected",
            `Selected ${nextIssue.severity} ${nextIssue.type} (${nextIssue.rule}) in ${nextIssue.filePath}`,
            { remainingQueue: ranked.length },
            { issueKey: nextIssue.key, threadId }
          );

          await executeSingleIssue({
            app,
            workflow,
            checkpointer,
            store,
            memory,
            state,
            config,
            issue: nextIssue,
            threadId,
            signal: options.signal
          });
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
      const finalSnapshot = await sonar.fetchSnapshot(state.projectKey, config.targetBaseBranch);
      store.setFinalSnapshot(state, finalSnapshot);
    } catch {
      // Keep last known snapshot if final poll fails
    }

    state.status = options.signal?.aborted ? "drained" : "completed";
    state.endedAt = new Date().toISOString();
    store.saveState(state);

    const brief = await generateExecutiveBrief(app, agents, state);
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
