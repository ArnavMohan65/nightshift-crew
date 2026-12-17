import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { loadConfig } from "../src/config.js";
import type { SonarQubePort } from "../src/integrations/sonarqube.js";
import type { TirionWorkerPort } from "../src/integrations/tirion-worker.js";
import { runNightShift } from "../src/runner/night-shift.js";
import type { SonarIssue, SonarSnapshot } from "../src/types.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempGitRepo(): string {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-target-"));
  tmpDirs.push(repoDir);

  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "nightshift@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "SonarShift Bot"], { cwd: repoDir });

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "demo-target", scripts: { test: "node check.mjs" } }, null, 2)
  );
  fs.writeFileSync(
    path.join(repoDir, "src/hash.mjs"),
    "export const ALGO = 'md5';\n"
  );
  fs.writeFileSync(
    path.join(repoDir, "src/query.mjs"),
    "export const QUERY_MODE = 'concat';\n"
  );
  fs.writeFileSync(
    path.join(repoDir, "check.mjs"),
    [
      "import fs from 'node:fs';",
      "const hashSrc = fs.readFileSync('src/hash.mjs', 'utf8');",
      "const querySrc = fs.readFileSync('src/query.mjs', 'utf8');",
      "if (hashSrc.includes('BROKEN')) { console.error('broken patch'); process.exit(1); }",
      "if (querySrc.includes('BROKEN')) { console.error('broken patch'); process.exit(1); }",
      "console.log('tests passed');"
    ].join("\n")
  );

  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir });
  return repoDir;
}

function createDeterministicProvider(): ModelProvider {
  return {
    id: "mock-gemini",
    supports: ["text"],
    generate: async (request: ModelRequest): Promise<ModelResponse> => {
      const system = request.messages.find((msg) => msg.role === "system")?.content ?? "";
      const text = typeof system === "string" ? system : "";

      if (text.includes("Triage & Planning Agent")) {
        return {
          model: "mock-gemini",
          content: JSON.stringify({
            selectedIssueKey: "ISSUE-1",
            action: "REMEDIATE",
            rationale: "High-priority security issue suitable for isolated overnight fix.",
            targetFile: "src/hash.mjs",
            proposedFixSummary: "Replace weak MD5 algorithm with SHA-256.",
            testStrategy: "Run check.mjs verification suite.",
            estimatedRisk: "LOW"
          }),
          finishReason: "stop"
        };
      }

      if (text.includes("Security & Quality Gate Verifier")) {
        const userText = request.messages
          .filter((msg) => msg.role === "user")
          .map((msg) => (typeof msg.content === "string" ? msg.content : ""))
          .join("\n");
        const testsFailed = userText.includes('"testsPassed":false');
        return {
          model: "mock-gemini",
          content: JSON.stringify({
            decision: testsFailed ? "RETRY" : "APPROVED",
            confidence: "HIGH",
            reasoning: testsFailed
              ? "Tests failed on first attempt; requesting clean retry."
              : "Tests passed, secrets clean, blast radius within policy.",
            retryFeedback: testsFailed ? "Remove BROKEN marker and implement safe SHA-256 fix." : "",
            prTitle: "fix(security): replace weak MD5 hashing with SHA-256",
            prRiskNotes: "Low risk; isolated constant update."
          }),
          finishReason: "stop"
        };
      }

      return {
        model: "mock-gemini",
        content:
          "Overnight remediation completed cleanly. Verified security patches were committed on isolated branches with zero regressions.",
        finishReason: "stop"
      };
    }
  };
}

function createFakeSonar(issues: SonarIssue[]): SonarQubePort {
  const snapshot = (): SonarSnapshot => ({
    capturedAt: new Date().toISOString(),
    projectKey: "demo-target",
    qualityGateStatus: "ERROR",
    conditions: [],
    metrics: {
      bugs: 1,
      vulnerabilities: issues.length,
      securityHotspots: 1,
      codeSmells: 2
    },
    openIssueCount: issues.length
  });

  return {
    fetchOpenIssues: async () => issues,
    fetchSnapshot: async () => snapshot(),
    healthCheck: async () => ({ ok: true, detail: "mock ok" })
  };
}

describe("end-to-end Omega workflow, retry loop, escalation, and pull-the-plug crash recovery", () => {
  it("runs retry loop via Omega workflowLoopEdge and commits verified fix on attempt 2", async () => {
    const repoDir = createTempGitRepo();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-run-"));
    tmpDirs.push(workspace);

    let tirionAttempts = 0;
    const fakeTirion: TirionWorkerPort = {
      checkVortexStatus: async () => ({ ready: true, detail: "vortex connected" }),
      scanSecrets: async () => ({ clean: true, output: "No secrets found." }),
      remediateIssue: async ({ worktreeDir, attempt }) => {
        tirionAttempts += 1;
        const content =
          attempt === 1
            ? "export const ALGO = 'BROKEN';\n"
            : "export const ALGO = 'sha256';\n";
        fs.writeFileSync(path.join(worktreeDir, "src/hash.mjs"), content, "utf8");
        return {
          exitCode: 0,
          timedOut: false,
          durationMs: 25,
          summary: attempt === 1 ? "Initial attempt" : "Fixed with sha256",
          vortexEnabled: true,
          changedFiles: ["src/hash.mjs"],
          diffAddedLines: 1,
          diffDeletedLines: 1,
          stderrSnippet: ""
        };
      }
    };

    const issue: SonarIssue = {
      key: "SEC-1",
      rule: "javascript:S4790",
      severity: "CRITICAL",
      type: "VULNERABILITY",
      component: "demo-target:src/hash.mjs",
      filePath: "src/hash.mjs",
      line: 1,
      message: "Make sure this weak hash algorithm is not used.",
      tags: ["cwe"],
      status: "OPEN"
    };

    const config = loadConfig({
      targetRepoPath: repoDir,
      sonarProjectKey: "demo-target",
      runsDir: path.join(workspace, "runs"),
      stateDir: path.join(workspace, "state"),
      durationMinutes: 5,
      pollIntervalSeconds: 1,
      createPullRequests: false
    });

    const result = await runNightShift(config, {
      shiftId: "shift-retry-test",
      maxCycles: 1,
      modelProvider: createDeterministicProvider(),
      sonarClient: createFakeSonar([issue]),
      tirionWorker: fakeTirion,
      sleepFn: async () => undefined
    });

    expect(tirionAttempts).toBe(2);
    expect(result.state.issues["SEC-1"]?.status).toBe("verified_local");
    expect(result.state.issues["SEC-1"]?.attempts).toBe(2);
    expect(fs.existsSync(result.morningReportPath)).toBe(true);
    expect(fs.readFileSync(result.morningReportPath, "utf8")).toContain("SEC-1");
  });

  it("honestly escalates and cleans up branch when verification fails on all attempts", async () => {
    const repoDir = createTempGitRepo();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-esc-"));
    tmpDirs.push(workspace);

    const fakeTirion: TirionWorkerPort = {
      checkVortexStatus: async () => ({ ready: true, detail: "vortex connected" }),
      scanSecrets: async () => ({ clean: false, output: "Detected hardcoded secret!" }),
      remediateIssue: async ({ worktreeDir }) => {
        fs.writeFileSync(path.join(worktreeDir, "src/hash.mjs"), "export const ALGO = 'sha256';\n");
        return {
          exitCode: 0,
          timedOut: false,
          durationMs: 15,
          summary: "Edited hash.mjs",
          vortexEnabled: true,
          changedFiles: ["src/hash.mjs"],
          diffAddedLines: 1,
          diffDeletedLines: 1,
          stderrSnippet: ""
        };
      }
    };

    const issue: SonarIssue = {
      key: "SEC-BAD",
      rule: "javascript:S2068",
      severity: "BLOCKER",
      type: "VULNERABILITY",
      component: "demo-target:src/hash.mjs",
      filePath: "src/hash.mjs",
      line: 1,
      message: "Secret detected.",
      tags: ["cwe"],
      status: "OPEN"
    };

    const config = loadConfig({
      targetRepoPath: repoDir,
      sonarProjectKey: "demo-target",
      runsDir: path.join(workspace, "runs"),
      stateDir: path.join(workspace, "state"),
      durationMinutes: 5,
      pollIntervalSeconds: 1,
      createPullRequests: false
    });

    const result = await runNightShift(config, {
      shiftId: "shift-escalate-test",
      maxCycles: 1,
      modelProvider: createDeterministicProvider(),
      sonarClient: createFakeSonar([issue]),
      tirionWorker: fakeTirion,
      sleepFn: async () => undefined
    });

    expect(result.state.issues["SEC-BAD"]?.status).toBe("escalated");
    expect(result.state.issues["SEC-BAD"]?.secretsClean).toBe(false);
    expect(fs.readFileSync(result.morningReportPath, "utf8")).toContain("Honest Escalations");
  });

  it("survives a pull-the-plug interruption and resumes from Omega SQLite checkpoints without duplicating completed work", async () => {
    const repoDir = createTempGitRepo();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-plug-"));
    tmpDirs.push(workspace);

    const issues: SonarIssue[] = [
      {
        key: "SEC-A",
        rule: "javascript:S4790",
        severity: "BLOCKER",
        type: "VULNERABILITY",
        component: "demo-target:src/hash.mjs",
        filePath: "src/hash.mjs",
        line: 1,
        message: "Weak hash MD5.",
        tags: ["cwe"],
        status: "OPEN"
      },
      {
        key: "SEC-B",
        rule: "javascript:S3649",
        severity: "CRITICAL",
        type: "VULNERABILITY",
        component: "demo-target:src/query.mjs",
        filePath: "src/query.mjs",
        line: 1,
        message: "SQL string concatenation.",
        tags: ["cwe"],
        status: "OPEN"
      }
    ];

    const tirionCallsByIssue: Record<string, number> = {};
    const abortController = new AbortController();

    const makeTirion = (abortOnSecB: boolean): TirionWorkerPort => ({
      checkVortexStatus: async () => ({ ready: true, detail: "vortex connected" }),
      scanSecrets: async () => ({ clean: true, output: "clean" }),
      remediateIssue: async ({ worktreeDir, issue }) => {
        tirionCallsByIssue[issue.key] = (tirionCallsByIssue[issue.key] ?? 0) + 1;
        const target = issue.key === "SEC-A" ? "src/hash.mjs" : "src/query.mjs";
        fs.writeFileSync(path.join(worktreeDir, target), `export const FIXED = '${issue.key}';\n`);

        if (abortOnSecB && issue.key === "SEC-B") {
          // Simulate pull-the-plug right after Tirion finishes its superstep!
          abortController.abort();
        }

        return {
          exitCode: 0,
          timedOut: false,
          durationMs: 20,
          summary: `Fixed ${issue.key}`,
          vortexEnabled: true,
          changedFiles: [target],
          diffAddedLines: 1,
          diffDeletedLines: 1,
          stderrSnippet: ""
        };
      }
    });

    const config = loadConfig({
      targetRepoPath: repoDir,
      sonarProjectKey: "demo-target",
      runsDir: path.join(workspace, "runs"),
      stateDir: path.join(workspace, "state"),
      durationMinutes: 5,
      pollIntervalSeconds: 1,
      createPullRequests: false
    });

    // Run 1: SEC-A finishes completely; SEC-B gets interrupted mid-workflow right after tirion_solver!
    const firstRun = await runNightShift(config, {
      shiftId: "shift-pull-the-plug",
      maxCycles: 2,
      signal: abortController.signal,
      modelProvider: createDeterministicProvider(),
      sonarClient: createFakeSonar(issues),
      tirionWorker: makeTirion(true),
      sleepFn: async () => undefined
    });

    expect(firstRun.state.status).toBe("drained");
    expect(firstRun.state.issues["SEC-A"]?.status).toBe("verified_local");
    expect(firstRun.state.issues["SEC-B"]?.status).toBe("in_progress");
    expect(tirionCallsByIssue["SEC-A"]).toBe(1);
    expect(tirionCallsByIssue["SEC-B"]).toBe(1);

    // Run 2 (Resume after pull-the-plug): MUST NOT re-run SEC-A AND MUST NOT re-run Tirion for SEC-B (already checkpointed)!
    const resumedRun = await runNightShift(config, {
      shiftId: "shift-pull-the-plug",
      maxCycles: 1,
      modelProvider: createDeterministicProvider(),
      sonarClient: createFakeSonar(issues),
      tirionWorker: makeTirion(false),
      sleepFn: async () => undefined
    });

    expect(resumedRun.state.status).toBe("completed");
    expect(resumedRun.state.crashRecoveries).toHaveLength(1);
    expect(resumedRun.state.issues["SEC-A"]?.status).toBe("verified_local");
    expect(resumedRun.state.issues["SEC-B"]?.status).toBe("verified_local");

    // Zero duplicate work proof!
    expect(tirionCallsByIssue["SEC-A"]).toBe(1);
    expect(tirionCallsByIssue["SEC-B"]).toBe(1);

    const reportText = fs.readFileSync(resumedRun.morningReportPath, "utf8");
    expect(reportText).toContain("Crash Recoveries Handled:** 1");
    expect(reportText).toContain("SEC-A");
    expect(reportText).toContain("SEC-B");
  });
});
