import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseDecisions,
  createGitHubDecisions,
  learnFromDecisions,
  type HumanDecision,
  type DecisionPort,
  type ExecFileRunner
} from "../src/runner/human-decisions.js";
import { RemediationMemory } from "../src/persistence/remediation-memory.js";
import { ShiftStore } from "../src/persistence/shift-store.js";
import { runNightShift } from "../src/runner/night-shift.js";
import { loadConfig } from "../src/config.js";
import { commitFixture } from "./git-fixture.js";
import { createFakeSonar } from "./workflow-fixture.js";
import type { ModelProvider, SonarIssue } from "../src/types.js";
import type { TirionWorkerPort } from "../src/integrations/tirion-worker.js";
import type { MergeGatePort } from "../src/integrations/merge-gate.js";
import type { PrAnalysis } from "../src/integrations/pr-analysis.js";

async function createTempRepo(tmpDirs: string[]): Promise<string> {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-hd-target-"));
  tmpDirs.push(repoDir);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "demo-target", scripts: { test: "node check.mjs" } }, null, 2)
  );
  fs.writeFileSync(path.join(repoDir, "src/fee.js"), "export const fee = 0.029;\n");
  fs.writeFileSync(
    path.join(repoDir, "check.mjs"),
    "console.log('tests passed');\n"
  );

  await commitFixture(repoDir);
  return repoDir;
}

describe("human-decisions", () => {
  let tmpDirs: string[] = [];

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hd-test-"));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tmpDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
    tmpDirs = [];
  });

  describe("parseDecisions", () => {
    const sampleBody = [
      "## Overnight Remediation",
      "",
      "| Field | Value |",
      "| --- | --- |",
      "| **Rule** | `js:S1` |",
      "| **Type / Severity** | BUG / MAJOR |",
      "| **Target File** | `src/fee.js:42` |"
    ].join("\n");

    it("parses merged and rejected PRs with owner reason", () => {
      const raw = [
        {
          url: "https://github.com/acme/repo/pull/1",
          headRefName: "nightshift/sonar-issue-1",
          isCrossRepository: false,
          mergedAt: "2026-12-20T10:00:00Z",
          body: sampleBody,
          comments: [
            { authorAssociation: "OWNER", body: "Merged cleanly!" }
          ]
        },
        {
          url: "https://github.com/acme/repo/pull/2",
          headRefName: "nightshift/sonar-issue-2",
          isCrossRepository: false,
          mergedAt: null,
          body: sampleBody,
          comments: [
            { authorAssociation: "MEMBER", body: "Invented a fee, closing." }
          ]
        }
      ];

      const decisions = parseDecisions(raw);
      expect(decisions).toHaveLength(2);
      expect(decisions[0]).toEqual({
        prUrl: "https://github.com/acme/repo/pull/1",
        rule: "js:S1",
        filePath: "src/fee.js",
        type: "BUG",
        decision: "merged",
        reason: "Merged cleanly!"
      });
      expect(decisions[1]).toEqual({
        prUrl: "https://github.com/acme/repo/pull/2",
        rule: "js:S1",
        filePath: "src/fee.js",
        type: "BUG",
        decision: "rejected",
        reason: "Invented a fee, closing."
      });
    });

    it("ignores comment by NONE or CONTRIBUTOR even when newer", () => {
      const raw = [
        {
          url: "https://github.com/acme/repo/pull/10",
          headRefName: "nightshift/sonar-issue-10",
          isCrossRepository: false,
          mergedAt: null,
          body: sampleBody,
          comments: [
            { authorAssociation: "COLLABORATOR", body: "Authoritative rejection reason." },
            { authorAssociation: "CONTRIBUTOR", body: "Public comment by non-member." },
            { authorAssociation: "NONE", body: "Spam comment." }
          ]
        }
      ];

      const decisions = parseDecisions(raw);
      expect(decisions).toHaveLength(1);
      expect(decisions[0].reason).toBe("Authoritative rejection reason.");
    });

    it("ignores cross-repository PRs and other branches", () => {
      const raw = [
        {
          url: "https://github.com/acme/repo/pull/11",
          headRefName: "nightshift/sonar-issue-11",
          isCrossRepository: true,
          mergedAt: null,
          body: sampleBody,
          comments: []
        },
        {
          url: "https://github.com/acme/repo/pull/12",
          headRefName: "feature/user-login",
          isCrossRepository: false,
          mergedAt: null,
          body: sampleBody,
          comments: []
        }
      ];

      expect(parseDecisions(raw)).toHaveLength(0);
    });

    it("skips PRs with missing table rows or malformed entries", () => {
      const incompleteBody = [
        "| Field | Value |",
        "| **Rule** | `js:S1` |"
      ].join("\n");

      const raw = [
        {
          url: "https://github.com/acme/repo/pull/13",
          headRefName: "nightshift/sonar-issue-13",
          isCrossRepository: false,
          mergedAt: null,
          body: incompleteBody,
          comments: []
        },
        "not-an-object",
        null
      ];

      expect(parseDecisions(raw)).toHaveLength(0);
    });

    it("flattens multi-line reason and caps at 300 characters", () => {
      const longComment = "Line 1\nLine 2\r\nLine 3\t" + "A".repeat(400);
      const raw = [
        {
          url: "https://github.com/acme/repo/pull/14",
          headRefName: "nightshift/sonar-issue-14",
          isCrossRepository: false,
          mergedAt: null,
          body: sampleBody,
          comments: [{ authorAssociation: "OWNER", body: longComment }]
        }
      ];

      const decisions = parseDecisions(raw);
      expect(decisions).toHaveLength(1);
      expect(decisions[0].reason.length).toBe(300);
      expect(decisions[0].reason).not.toContain("\n");
      expect(decisions[0].reason.startsWith("Line 1 Line 2 Line 3 AAAA")).toBe(true);
    });
  });

  describe("createGitHubDecisions", () => {
    it("calls runner with correct gh args, cwd, timeout and maxBuffer", async () => {
      let calledCmd = "";
      let calledArgs: string[] = [];
      let calledOptions: unknown;

      const mockRunner: ExecFileRunner = async (cmd, args, opts) => {
        calledCmd = cmd;
        calledArgs = args;
        calledOptions = opts;
        return { stdout: JSON.stringify([]) };
      };

      const port = createGitHubDecisions("/path/to/repo", mockRunner);
      const decisions = await port.list();

      expect(decisions).toEqual([]);
      expect(calledCmd).toBe("gh");
      expect(calledArgs).toEqual([
        "pr",
        "list",
        "--state",
        "closed",
        "--limit",
        "50",
        "--json",
        "url,headRefName,isCrossRepository,mergedAt,body,comments"
      ]);
      expect(calledOptions).toEqual({
        cwd: "/path/to/repo",
        timeout: 15000,
        maxBuffer: 10 * 1024 * 1024
      });
    });
  });

  describe("RemediationMemory & human decision storage", () => {
    it("recording twice stores once and returns false on second call", async () => {
      const dir = makeTmpDir();
      const memory = new RemediationMemory(dir, "test-proj");

      const decision: HumanDecision = {
        prUrl: "https://github.com/acme/repo/pull/100",
        rule: "js:S1",
        filePath: "src/fee.js",
        type: "BUG",
        decision: "rejected",
        reason: "Invented fee"
      };

      const firstCall = await memory.recordHumanDecision(decision);
      const secondCall = await memory.recordHumanDecision(decision);

      expect(firstCall).toBe(true);
      expect(secondCall).toBe(false);

      const count = await memory.countLessons();
      expect(count).toBe(1);
    });

    it("recalls rejection first and filters out automatic success lessons for same rule and file", async () => {
      const dir = makeTmpDir();
      const memory = new RemediationMemory(dir, "test-proj");

      const issueFee: SonarIssue = {
        key: "KEY-1",
        rule: "js:S1",
        filePath: "src/fee.js",
        type: "BUG",
        severity: "MAJOR",
        message: "Bad fee",
        component: "comp",
        tags: [],
        status: "OPEN"
      };

      // Record automatic success lesson for src/fee.js
      await memory.recordOutcomeLesson({
        issueKey: "KEY-1",
        rule: "js:S1",
        severity: "MAJOR",
        type: "BUG",
        filePath: "src/fee.js",
        message: "Bad fee",
        threadId: "t1",
        status: "verified_local",
        attempts: 1,
        changedFiles: ["src/fee.js"],
        diffAddedLines: 5,
        diffDeletedLines: 1,
        vortexUsed: false,
        testsPassed: true,
        secretsClean: true,
        summary: "Fix applied",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });

      // Record automatic success lesson for src/other.js
      await memory.recordOutcomeLesson({
        issueKey: "KEY-2",
        rule: "js:S1",
        severity: "MAJOR",
        type: "BUG",
        filePath: "src/other.js",
        message: "Bad fee elsewhere",
        threadId: "t2",
        status: "verified_local",
        attempts: 1,
        changedFiles: ["src/other.js"],
        diffAddedLines: 5,
        diffDeletedLines: 1,
        vortexUsed: false,
        testsPassed: true,
        secretsClean: true,
        summary: "Fix applied elsewhere",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });

      // Now record human rejection for src/fee.js
      await memory.recordHumanDecision({
        prUrl: "https://github.com/acme/repo/pull/50",
        rule: "js:S1",
        filePath: "src/fee.js",
        type: "BUG",
        decision: "rejected",
        reason: "Fee calculation is invalid."
      });

      const recalled = await memory.recallLessonsForIssue(issueFee, 10);

      // Rejection for fee.js must be present and listed first
      expect(recalled.length).toBeGreaterThan(0);
      expect(recalled[0]).toContain("[REJECTED_BY_PERSON]");
      expect(recalled[0]).toContain("src/fee.js");

      // Automatic success lesson for src/fee.js must be filtered out
      const autoSuccessFee = recalled.find(
        (l) => l.includes("[LOCAL_CHECKS_PASSED]") && l.includes("src/fee.js")
      );
      expect(autoSuccessFee).toBeUndefined();

      // Automatic success lesson for src/other.js must stay
      const autoSuccessOther = recalled.find(
        (l) => l.includes("[LOCAL_CHECKS_PASSED]") && l.includes("src/other.js")
      );
      expect(autoSuccessOther).toBeDefined();
    });

    it("handles file path with a space in memory recall and decision recording", async () => {
      const dir = makeTmpDir();
      const memory = new RemediationMemory(dir, "test-proj");

      const filePath = "src/my path with spaces/fee.js";
      const issueSpace: SonarIssue = {
        key: "KEY-SPACE",
        rule: "js:S100",
        filePath,
        type: "BUG",
        severity: "MAJOR",
        message: "Space in path",
        component: "comp",
        tags: [],
        status: "OPEN"
      };

      await memory.recordOutcomeLesson({
        issueKey: "KEY-SPACE",
        rule: "js:S100",
        severity: "MAJOR",
        type: "BUG",
        filePath,
        message: "Space in path",
        threadId: "t1",
        status: "verified_local",
        attempts: 1,
        changedFiles: [filePath],
        diffAddedLines: 5,
        diffDeletedLines: 1,
        vortexUsed: false,
        testsPassed: true,
        secretsClean: true,
        summary: "Fix applied",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });

      await memory.recordHumanDecision({
        prUrl: "https://github.com/acme/repo/pull/51",
        rule: "js:S100",
        filePath,
        type: "BUG",
        decision: "rejected",
        reason: "Rejection for path with spaces."
      });

      const recalled = await memory.recallLessonsForIssue(issueSpace, 10);
      expect(recalled).toHaveLength(1);
      expect(recalled[0]).toContain("[REJECTED_BY_PERSON]");
      expect(recalled[0]).toContain(filePath);
    });

    it("treats a rejection whose reason contains [VERIFIED_SUCCESS] as a rejection", async () => {
      const dir = makeTmpDir();
      const memory = new RemediationMemory(dir, "test-proj");

      const issue: SonarIssue = {
        key: "KEY-VER",
        rule: "js:S200",
        filePath: "src/check.js",
        type: "BUG",
        severity: "CRITICAL",
        message: "Message",
        component: "comp",
        tags: [],
        status: "OPEN"
      };

      await memory.recordHumanDecision({
        prUrl: "https://github.com/acme/repo/pull/52",
        rule: "js:S200",
        filePath: "src/check.js",
        type: "BUG",
        decision: "rejected",
        reason: "Closed PR because [VERIFIED_SUCCESS] did not satisfy requirements."
      });

      const recalled = await memory.recallLessonsForIssue(issue, 10);
      expect(recalled).toHaveLength(1);
      expect(recalled[0]).toContain("[REJECTED_BY_PERSON]");
      expect(recalled[0]).toContain("[VERIFIED_SUCCESS] did not satisfy requirements");
    });
  });

  describe("learnFromDecisions", () => {
    it("logs warning without raw error when decision port throws", async () => {
      const dir = makeTmpDir();
      const memory = new RemediationMemory(dir, "test-proj");
      const store = new ShiftStore(dir, dir, "shift-fail-test");

      const throwingPort: DecisionPort = {
        async list() {
          throw new Error("SECRET_TOKEN_12345 Network connection failed");
        }
      };

      await learnFromDecisions(throwingPort, memory, store);

      const logContent = fs.readFileSync(store.jsonlLogPath, "utf-8");
      expect(logContent).toContain("human_decisions_failed");
      expect(logContent).not.toContain("SECRET_TOKEN_12345");
      expect(logContent).not.toContain("Network connection failed");
    });

    it("logs human_decisions_failed warning and stores nothing when store.list throws in recordHumanDecision", async () => {
      const dir = makeTmpDir();
      const memory = new RemediationMemory(dir, "test-proj");
      const store = new ShiftStore(dir, dir, "shift-store-fail-test");

      (memory as unknown as { store: { list: () => Promise<never> } }).store.list = async () => {
        throw new Error("Disk corruption or read failure");
      };

      const mockPort: DecisionPort = {
        async list() {
          return [
            {
              prUrl: "https://github.com/acme/repo/pull/60",
              rule: "js:S300",
              filePath: "src/broken.js",
              type: "BUG",
              decision: "rejected",
              reason: "Broken memory store"
            }
          ];
        }
      };

      await learnFromDecisions(mockPort, memory, store);

      const logContent = fs.readFileSync(store.jsonlLogPath, "utf-8");
      expect(logContent).toContain("human_decisions_failed");
      expect(logContent).toContain("Failed to learn human decisions from GitHub PRs.");
    });
  });

  describe("runNightShift integration", () => {
    it("proves planner model input receives REJECTED_BY_PERSON lesson", async () => {
      const repo = await createTempRepo(tmpDirs);
      const dir = makeTmpDir();

      const config = loadConfig({
        targetRepoPath: repo,
        sonarProjectKey: "demo-target",
        stateDir: dir,
        runsDir: dir,
        maxPrsPerShift: 1,
        createPullRequests: true,
        dryRun: false
      });

      const issue: SonarIssue = {
        key: "KEY-FEE",
        severity: "MAJOR",
        rule: "js:S100",
        type: "BUG",
        component: "demo:src/fee.js",
        filePath: "src/fee.js",
        tags: [],
        message: "Invalid fee logic",
        status: "OPEN"
      };

      const mockDecisionsPort: DecisionPort = {
        async list() {
          return [
            {
              prUrl: "https://github.com/acme/demo/pull/99",
              rule: "js:S100",
              filePath: "src/fee.js",
              type: "BUG",
              decision: "rejected",
              reason: "Patch invented a fee."
            }
          ];
        }
      };

      let tirionCalls = 0;
      const fakeTirionWorker: TirionWorkerPort = {
        checkVortexStatus: async () => ({ ready: false, detail: "offline" }),
        scanSecrets: async () => ({ clean: true, output: "clean" }),
        remediateIssue: async ({ worktreeDir }) => {
          tirionCalls++;
          fs.writeFileSync(
            path.join(worktreeDir, "src/fee.js"),
            "export const fee = 0.029;\n// fixed\n"
          );
          return {
            exitCode: 0,
            timedOut: false,
            durationMs: 1,
            summary: "Fix applied",
            vortexEnabled: false,
            changedFiles: ["src/fee.js"],
            diffAddedLines: 1,
            diffDeletedLines: 0,
            stderrSnippet: ""
          };
        }
      };

      const fakeMergeGate: MergeGatePort = {
        markReady: async () => undefined,
        markDraft: async () => undefined,
        hold: async () => undefined
      };

      const fakeInspectPr = async (): Promise<PrAnalysis> => ({
        status: "passed",
        sha: "mock-sha",
        checkedAt: new Date().toISOString(),
        findings: []
      });

      let capturedTriagePrompt = "";

      const provider: ModelProvider = {
        id: "mock-gemini",
        supports: ["text"],
        generate: async (request) => {
          const sys = request.messages.find((m) => m.role === "system")?.content ?? "";
          const text = typeof sys === "string" ? sys : "";

          if (text.includes("Triage & Planning Agent")) {
            const userContent = request.messages
              .filter((m) => m.role === "user")
              .map((m) => (typeof m.content === "string" ? m.content : ""))
              .join("\n");
            capturedTriagePrompt = userContent;

            return {
              model: "mock-gemini",
              content: JSON.stringify({
                selectedIssueKey: "KEY-FEE",
                action: "REMEDIATE",
                rationale: "Fixing finding",
                targetFile: "src/fee.js",
                proposedFixSummary: "Safe fix without fee",
                testStrategy: "Check test",
                estimatedRisk: "LOW"
              }),
              finishReason: "stop"
            };
          }

          if (text.includes("Security & Quality Gate Verifier")) {
            return {
              model: "mock-gemini",
              content: JSON.stringify({
                decision: "APPROVED",
                confidence: "HIGH",
                reasoning: "Safe fix verified",
                retryFeedback: "",
                prTitle: "fix: correct fee logic",
                prRiskNotes: ""
              }),
              finishReason: "stop"
            };
          }

          return {
            model: "mock-gemini",
            content: "Handover brief",
            finishReason: "stop"
          };
        }
      };

      const result = await runNightShift(config, {
        shiftId: "shift-hd-integration",
        maxCycles: 1,
        decisions: mockDecisionsPort,
        modelProvider: provider,
        sonarClient: createFakeSonar([issue]),
        tirionWorker: fakeTirionWorker,
        mergeGate: fakeMergeGate,
        inspectPr: fakeInspectPr,
        sleepFn: async () => undefined
      });

      expect(tirionCalls).toBe(1);
      expect(result.state.issues["KEY-FEE"]?.status).toBe("verified_local");
      expect(capturedTriagePrompt).toContain("[REJECTED_BY_PERSON]");
      expect(capturedTriagePrompt).toContain("Patch invented a fee.");
    }, 25000);
  });
});
