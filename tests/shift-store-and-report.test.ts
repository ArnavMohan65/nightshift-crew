import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseNumstat } from "../src/integrations/git-workspace.js";
import { buildTirionRemediationPrompt } from "../src/integrations/tirion-worker.js";
import { generateShiftId, ShiftStore } from "../src/persistence/shift-store.js";
import { generateMorningReport, writeMorningReportFiles } from "../src/reporting/morning-report.js";
import { parseAndEnforceVerdict, parseRemediationPlan } from "../src/workflow/remediation-workflow.js";
import { describeWorkflowFailure, type WorkflowFailureRun } from "../src/workflow/workflow-failure.js";
import type { IssueExecutionRecord, ShiftState, SonarIssue, VerificationGateResult } from "../src/types.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_ISSUE: SonarIssue = {
  key: "ISSUE-99",
  rule: "typescript:S2076",
  severity: "BLOCKER",
  type: "VULNERABILITY",
  component: "demo:src/exec.ts",
  filePath: "src/exec.ts",
  line: 14,
  message: "OS command constructed from untrusted input.",
  tags: ["cwe"],
  status: "OPEN"
};

describe("shift-store, morning-report, and workflow parsers", () => {
  it("persists state atomically, logs JSONL + text, and writes Morning Report", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-store-"));
    tmpDirs.push(root);

    const shiftId = generateShiftId(new Date("2026-12-17T22:00:00.000Z"));
    expect(shiftId).toBe("shift-2026-12-17T22-00-00Z");

    const store = new ShiftStore(path.join(root, "runs"), path.join(root, "state"), shiftId);
    const first = store.loadOrCreate({
      projectKey: "demo-api",
      targetRepoPath: "/tmp/demo",
      model: "gemini:gemini-2.5-flash",
      dryRun: false
    });
    expect(first.recovered).toBe(false);

    store.recordSnapshot(first.state, {
      capturedAt: "2026-12-17T22:00:00.000Z",
      projectKey: "demo-api",
      qualityGateStatus: "ERROR",
      conditions: [],
      metrics: { bugs: 3, vulnerabilities: 2, securityHotspots: 1, codeSmells: 5 },
      openIssueCount: 6
    });
    store.recordSnapshot(first.state, {
      capturedAt: "2026-12-18T04:00:00.000Z",
      projectKey: "demo-api",
      qualityGateStatus: "OK",
      conditions: [],
      metrics: { bugs: 1, vulnerabilities: 0, securityHotspots: 0, codeSmells: 5 },
      openIssueCount: 2
    });
    store.recordIssue(first.state, {
      issueKey: "ISSUE-99",
      rule: "typescript:S2076",
      severity: "BLOCKER",
      type: "VULNERABILITY",
      filePath: "src/exec.ts",
      line: 14,
      message: SAMPLE_ISSUE.message,
      threadId: `${shiftId}-issue-ISSUE-99`,
      status: "pr_opened",
      attempts: 1,
      branchName: "nightshift/sonar-issue-99",
      prUrl: "https://github.com/acme/demo/pull/42",
      commitSha: "abc1234567",
      changedFiles: ["src/exec.ts", "tests/exec.test.ts"],
      diffAddedLines: 18,
      diffDeletedLines: 4,
      vortexUsed: true,
      testsPassed: true,
      secretsClean: true,
      summary: "Replaced shell exec with execFile argument array.",
      startedAt: "2026-12-17T22:01:00.000Z",
      updatedAt: "2026-12-17T22:05:00.000Z",
      completedAt: "2026-12-17T22:05:00.000Z"
    });
    store.recordCrashRecovery(first.state, {
      detectedAt: "2026-12-18T01:00:00.000Z",
      resumedThreadId: `${shiftId}-issue-ISSUE-100`,
      previouslyCompletedCount: 1,
      note: "Resumed cleanly from Omega SQLite checkpoint after SIGKILL."
    });

    const second = store.loadOrCreate({
      projectKey: "demo-api",
      targetRepoPath: "/tmp/demo",
      model: "gemini:gemini-2.5-flash",
      dryRun: false
    });
    expect(second.recovered).toBe(true);
    expect(second.state.baselineSnapshot?.qualityGateStatus).toBe("ERROR");
    expect(second.state.finalSnapshot?.qualityGateStatus).toBe("OK");
    expect(store.getCompletedIssueKeys(second.state).has("ISSUE-99")).toBe(true);
    expect(store.readLogEntries().length).toBeGreaterThanOrEqual(1);

    const bundle = generateMorningReport(second.state, "Fixed critical command injection PR #42.");
    writeMorningReportFiles(store.morningReportPath, store.morningReportJsonPath, bundle);
    expect(fs.readFileSync(store.morningReportPath, "utf8")).toContain("Quality Gate");
    expect(fs.readFileSync(store.morningReportPath, "utf8")).toContain("pull/42");
    expect(fs.readFileSync(store.morningReportPath, "utf8")).toContain("Crash Recoveries Handled:** 1");
  });

  it("enforces hard verification gates even if the verifier LLM tries to approve", () => {
    const failedGate: VerificationGateResult = {
      testsPassed: false,
      testOutputSnippet: "1 test failed",
      secretsClean: true,
      secretScanOutput: "clean",
      blastRadiusOk: true,
      blastRadiusViolations: [],
      vortexReady: true,
      sonarCheckSummary: "ok",
      diffSummary: "src/exec.ts | 4 ++--"
    };

    const invalidReview = parseAndEnforceVerdict({
      rawContent: "not json",
      gate: { ...failedGate, testsPassed: true, testOutputSnippet: "passed" },
      issue: SAMPLE_ISSUE,
      attempt: 1,
      maxRetries: 2,
      changedFiles: ["src/exec.ts"]
    });
    expect(invalidReview.decision).toBe("ESCALATE");

    const failedWorker = parseAndEnforceVerdict({
      rawContent: JSON.stringify({ decision: "APPROVED", confidence: "HIGH", reasoning: "ok" }),
      gate: { ...failedGate, workerSucceeded: false, testsPassed: true },
      issue: SAMPLE_ISSUE, attempt: 2, maxRetries: 2, changedFiles: ["src/exec.ts"]
    });
    expect(failedWorker.decision).toBe("ESCALATE");
    expect(failedWorker.reasoning).toContain("Tirion failed");
    const verdictRetry = parseAndEnforceVerdict({
      rawContent: JSON.stringify({
        decision: "APPROVED",
        confidence: "HIGH",
        reasoning: "Looks good",
        retryFeedback: "",
        prTitle: "fix: bad approval",
        prRiskNotes: ""
      }),
      gate: failedGate,
      issue: SAMPLE_ISSUE,
      attempt: 1,
      maxRetries: 2,
      changedFiles: ["src/exec.ts"]
    });
    expect(verdictRetry.decision).toBe("RETRY");

    const verdictEscalate = parseAndEnforceVerdict({
      rawContent: "not json",
      gate: failedGate,
      issue: SAMPLE_ISSUE,
      attempt: 2,
      maxRetries: 2,
      changedFiles: ["src/exec.ts"]
    });
    expect(verdictEscalate.decision).toBe("ESCALATE");
  });

  it("builds detailed Tirion prompts, parses numstat, and safely falls back on malformed plan JSON", () => {
    const prompt = buildTirionRemediationPrompt({
      issue: SAMPLE_ISSUE,
      fixPlan: "Switch to execFile with explicit arguments.",
      testCommand: "npm test",
      verifierFeedback: "Add test covering shell metacharacters.",
      maxFilesPerPr: 5
    });
    expect(prompt).toContain("typescript:S2076");
    expect(prompt).toContain("shell metacharacters");

    const numstat = parseNumstat("12\t3\tsrc/exec.ts\n5\t0\ttests/exec.test.ts\n");
    expect(numstat).toEqual({
      changedFiles: ["src/exec.ts", "tests/exec.test.ts"],
      added: 17,
      deleted: 3
    });

    const plan = parseRemediationPlan("invalid-non-json", SAMPLE_ISSUE);
    expect(plan.selectedIssueKey).toBe("ISSUE-99");
    expect(plan.action).toBe("REMEDIATE");
  });

  it("handles describeWorkflowFailure with missing/malformed step data, credential redaction, and error capping", () => {
    // Missing / empty data
    const emptyResult = describeWorkflowFailure({}, SAMPLE_ISSUE);
    expect(emptyResult.outcome).toBe("escalated");
    expect(emptyResult.attempts).toBe(1);
    expect(emptyResult.branchName).toBe("");
    expect(emptyResult.changedFiles).toEqual([]);
    expect(emptyResult.testsPassed).toBe(false);
    expect(emptyResult.secretsClean).toBe(false); // secret scan never ran!
    expect(emptyResult.branchDiscarded).toBe(false);
    expect(emptyResult.escalationReason).toContain("workflow failed:");

    // Malformed steps
    const malformedResult = describeWorkflowFailure(
      { steps: "not-an-array" } as unknown as WorkflowFailureRun,
      SAMPLE_ISSUE
    );
    expect(malformedResult.secretsClean).toBe(false);

    // Credentials redaction, whitespace collapsing, and length capping
    const secretToken = "auth_tok_123456";
    const credentialUrl = "https://bot:" + secretToken + "@github.com/acme/repo.git";
    const longError =
      "Command failed: git push -u origin feature\nTo " + credentialUrl + "\n" +
      " ! [rejected] (non-fast-forward)\n" +
      "x".repeat(500);

    const failureRun = {
      status: "failed",
      steps: [
        {
          nodeId: "prepare_branch",
          status: "succeeded",
          output: { content: { branchName: "nightshift/sonar-ISSUE-99" } }
        },
        {
          nodeId: "verify_gate",
          status: "succeeded",
          output: {
            content: {
              attempt: 2,
              changedFilesJson: JSON.stringify(["src/exec.ts"]),
              gateJson: JSON.stringify({ testsPassed: true, secretsClean: true, vortexReady: false })
            }
          }
        },
        {
          nodeId: "publish_pr",
          status: "failed",
          error: longError
        }
      ]
    };

    const detailedResult = describeWorkflowFailure(failureRun, SAMPLE_ISSUE);
    expect(detailedResult.attempts).toBe(2);
    expect(detailedResult.branchName).toBe("nightshift/sonar-ISSUE-99");
    expect(detailedResult.changedFiles).toEqual(["src/exec.ts"]);
    expect(detailedResult.testsPassed).toBe(true);
    expect(detailedResult.secretsClean).toBe(true);
    expect(detailedResult.branchDiscarded).toBe(false);
    expect(detailedResult.escalationReason).toContain("publish_pr failed:");
    expect(detailedResult.escalationReason).toContain("https://***@github.com/acme/repo.git");
    expect(detailedResult.escalationReason).not.toContain(secretToken);
    expect(detailedResult.escalationReason).not.toContain("\n");

    // Extract capped error text (after node prefix) length <= 300
    const prefix = "publish_pr failed: ";
    const cappedErrorPart = detailedResult.escalationReason!.slice(prefix.length);
    expect(cappedErrorPart.length).toBeLessThanOrEqual(300);

    // Ignored skipped verify_gate step
    const skippedGateRun = {
      status: "failed",
      steps: [
        {
          nodeId: "prepare_branch",
          status: "succeeded",
          output: { content: { branchName: "nightshift/sonar-ISSUE-99" } }
        },
        {
          nodeId: "verify_gate",
          status: "skipped",
          output: {
            content: {
              gateJson: JSON.stringify({ testsPassed: true, secretsClean: true })
            }
          }
        },
        {
          nodeId: "tirion_solver",
          status: "failed",
          error: "Solver failed"
        }
      ]
    };
    const skippedResult = describeWorkflowFailure(skippedGateRun, SAMPLE_ISSUE);
    expect(skippedResult.testsPassed).toBe(false);
    expect(skippedResult.secretsClean).toBe(false);

    // Malformed gateJson fallback
    const malformedGateRun = {
      status: "failed",
      steps: [
        {
          nodeId: "prepare_branch",
          status: "succeeded",
          output: { content: { branchName: "nightshift/sonar-ISSUE-99" } }
        },
        {
          nodeId: "verify_gate",
          status: "succeeded",
          output: {
            content: {
              gateJson: "{ invalid json string"
            }
          }
        },
        {
          nodeId: "publish_pr",
          status: "failed",
          error: "Failed to publish PR"
        }
      ]
    };
    const malformedGateResult = describeWorkflowFailure(malformedGateRun, SAMPLE_ISSUE);
    expect(malformedGateResult.testsPassed).toBe(false);
    expect(malformedGateResult.secretsClean).toBe(false);
  });

  it("renders correct Safety Action Taken wording in Morning Report for all 4 branch discarded states", () => {
    const buildRecord = (key: string, overrides: Partial<IssueExecutionRecord>): IssueExecutionRecord => ({
      issueKey: key,
      rule: `ts:S${key.slice(-1)}`,
      severity: "MAJOR",
      type: "BUG",
      filePath: `src/${key.toLowerCase().slice(-1)}.ts`,
      message: `msg${key.slice(-1)}`,
      threadId: `t${key.slice(-1)}`,
      status: "escalated",
      attempts: 1,
      branchDiscarded: false,
      changedFiles: [],
      diffAddedLines: 0,
      diffDeletedLines: 0,
      vortexUsed: false,
      testsPassed: false,
      secretsClean: false,
      summary: `Summary ${key}`,
      startedAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T01:00:00.000Z",
      ...overrides
    });

    const baseState: ShiftState = {
      shiftId: "shift-safety-test",
      startedAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T01:00:00.000Z",
      status: "completed",
      projectKey: "demo-target",
      targetRepoPath: "/tmp/demo",
      model: "gemini:gemini-3.5-flash",
      dryRun: false,
      cyclesCompleted: 1,
      totalTirionInvocations: 1,
      totalTestsRun: 1,
      crashRecoveries: [],
      issues: {
        "ISSUE-1": buildRecord("ISSUE-1", { branchDiscarded: true, summary: "Discarded branch" }),
        "ISSUE-2": buildRecord("ISSUE-2", { prUrl: "https://github.com/acme/demo/pull/2", testsPassed: true, secretsClean: true, summary: "PR open for review" }),
        "ISSUE-3": buildRecord("ISSUE-3", { attempts: 2, branchName: "nightshift/sonar-ISSUE-3", changedFiles: ["src/c.ts"], diffAddedLines: 1, diffDeletedLines: 1, testsPassed: true, secretsClean: true, summary: "Branch kept" }),
        "ISSUE-4": buildRecord("ISSUE-4", { summary: "Unknown state" })
      }
    };

    const report = generateMorningReport(baseState);
    expect(report.markdown).toContain("Isolated branch discarded; `main` untouched.");
    expect(report.markdown).toContain("PR left open for review; `main` untouched.");
    expect(report.markdown).toContain("Branch `nightshift/sonar-ISSUE-3` and its worktree kept for inspection; `main` untouched.");
    expect(report.markdown).toContain("Worktree state unknown; inspect before retrying; `main` untouched.");
  });
});
