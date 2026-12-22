import { GitWorktreeManager } from "../src/integrations/git-workspace.js";
import { commitFixture } from "./git-fixture.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeterministicProvider, createFakeSonar } from "./workflow-fixture.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadConfig } from "../src/config.js";
import type { TirionWorkerPort } from "../src/integrations/tirion-worker.js";
import type { MergeGatePort } from "../src/integrations/merge-gate.js";
import { runNightShift } from "../src/runner/night-shift.js";
import type { SonarIssue } from "../src/types.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createTempGitRepo(): Promise<string> {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-target-"));
  tmpDirs.push(repoDir);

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

  await commitFixture(repoDir);
  return repoDir;
}

describe("end-to-end Omega workflow, retry loop, escalation, and pull-the-plug crash recovery", () => {
  it("repairs the same PR from cloud feedback with a bounded attempt count", async () => {
    const repo = await createTempGitRepo();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shift-cloud-"));
    tmpDirs.push(dir);
    const config = loadConfig({ targetRepoPath: repo, sonarProjectKey: "demo-target",
      stateDir: dir, runsDir: dir, maxPrsPerShift: 1, createPullRequests: true });
    const git = new GitWorktreeManager(repo, "main", dir);
    const publish = git.commitAndOpenPr.bind(git);
    git.commitAndOpenPr = async params => ({
      ...await publish({ ...params, createPr: false }), prUrl: "https://github.com/acme/demo/pull/1"
    });
    const issue: SonarIssue = { key: "FIX", severity: "MAJOR", rule: "js:S1", type: "BUG",
      component: "demo:src/hash.mjs", filePath: "src/hash.mjs", tags: [], message: "Fix hash", status: "OPEN" };
    const feedback: string[] = [];
    const result = await runNightShift(config, {
      shiftId: "cloud-test", maxCycles: 3, gitManager: git, sleepFn: async () => undefined,
      decisions: { list: async () => [] },
      modelProvider: createDeterministicProvider(), sonarClient: createFakeSonar([issue]),
      inspectPr: async record => ({ status: "failed", sha: record.commitSha!, checkedAt: "now", findings: ["js:S2"] }),
      tirionWorker: {
        checkVortexStatus: async () => ({ ready: false, detail: "offline" }),
        scanSecrets: async () => ({ clean: true, output: "clean" }),
        remediateIssue: async ({ worktreeDir, attempt, verifierFeedback }) => {
          feedback.push(verifierFeedback ?? "");
          fs.writeFileSync(path.join(worktreeDir, issue.filePath), "export const version = " + attempt);
          return { exitCode: 0, timedOut: false, durationMs: 1, summary: "fix", vortexEnabled: false,
            changedFiles: [issue.filePath], diffAddedLines: 1, diffDeletedLines: 1, stderrSnippet: "" };
        }
      }
    });
    expect(feedback).toHaveLength(2);
    expect(feedback[1]).toContain("js:S2");
    expect(result.state.issues.FIX).toMatchObject({ status: "escalated", attempts: 2,
      prUrl: "https://github.com/acme/demo/pull/1" });
  }, 15000);

  it("runs retry loop via Omega workflowLoopEdge and commits verified fix on attempt 2", async () => {
    const repoDir = await createTempGitRepo();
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
  }, 25000);

  it("honestly escalates and cleans up branch when verification fails on all attempts", async () => {
    const repoDir = await createTempGitRepo();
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
  }, 25000);

  it("survives a pull-the-plug interruption and resumes from Omega SQLite checkpoints without duplicating completed work", async () => {
    const repoDir = await createTempGitRepo();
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
    await expect(runNightShift({ ...config, createPullRequests: true }, {
      shiftId: "shift-pull-the-plug"
    })).rejects.toThrow("publication settings");
    const resumedRun = await runNightShift({ ...config, durationMinutes: 360 }, {
      shiftId: "shift-pull-the-plug",
      maxCycles: 1,
      modelProvider: createDeterministicProvider(),
      sonarClient: createFakeSonar(issues),
      tirionWorker: makeTirion(false),
      sleepFn: async () => undefined
    });

    expect(resumedRun.state.deadlineAt).toBe(firstRun.state.deadlineAt);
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
  }, 25000);

  it("handles workflow failure when git push fails during publish_pr step", async () => {
    const repoDir = await createTempGitRepo();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-push-fail-"));
    tmpDirs.push(workspace);

    const config = loadConfig({
      targetRepoPath: repoDir,
      sonarProjectKey: "demo-target",
      runsDir: path.join(workspace, "runs"),
      stateDir: path.join(workspace, "state"),
      durationMinutes: 5,
      pollIntervalSeconds: 1,
      createPullRequests: false
    });

    const git = new GitWorktreeManager(repoDir, "main", path.join(workspace, "state"));
    git.commitAndOpenPr = async () => {
      throw new Error(
        "Command failed: git push -u origin x\nTo https://bot:abc123@github.com/acme/demo.git\n ! [rejected] x -> x (non-fast-forward)"
      );
    };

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
      key: "PUSH-FAIL-1",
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

    const result = await runNightShift(config, {
      shiftId: "shift-push-fail",
      maxCycles: 1,
      gitManager: git,
      modelProvider: createDeterministicProvider(),
      sonarClient: createFakeSonar([issue]),
      tirionWorker: fakeTirion,
      sleepFn: async () => undefined
    });

    const record = result.state.issues["PUSH-FAIL-1"];
    expect(record).toBeDefined();
    expect(record?.status).toBe("escalated");
    expect(record?.attempts).toBe(2);
    expect(record?.branchName).toBeTruthy();
    expect(record?.testsPassed).toBe(true);
    expect(record?.escalationReason).toContain("publish_pr");
    expect(record?.escalationReason).toContain("non-fast-forward");
    expect(record?.escalationReason).not.toContain("abc123");

    const logText = fs.readFileSync(result.readableLogPath, "utf8");
    expect(logText).toContain("workflow_failed");

    const reportText = fs.readFileSync(result.morningReportPath, "utf8");
    expect(reportText).not.toContain("discarded");
  }, 25000);

  it("enforces safe-to-merge gate on PRs: harmless patch is marked ready once over 3 cycles; risky pricing patch is held once and never marked ready", async () => {
    const repo = await createTempGitRepo();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shift-gate-test-"));
    tmpDirs.push(dir);

    const issueSafe: SonarIssue = {
      key: "SAFE-1",
      severity: "MAJOR",
      rule: "js:S1",
      type: "BUG",
      component: "demo:src/hash.mjs",
      filePath: "src/hash.mjs",
      tags: [],
      message: "Fix hash",
      status: "OPEN"
    };

    const issuePrice: SonarIssue = {
      key: "PRICE-1",
      severity: "CRITICAL",
      rule: "js:S2",
      type: "BUG",
      component: "demo:src/price.mjs",
      filePath: "src/price.mjs",
      tags: [],
      message: "Fix pricing",
      status: "OPEN"
    };

    const configSafe = loadConfig({
      targetRepoPath: repo,
      sonarProjectKey: "demo-target",
      stateDir: path.join(dir, "safe-state"),
      runsDir: path.join(dir, "safe-runs"),
      maxPrsPerShift: 1,
      createPullRequests: true
    });
    const gitSafe = new GitWorktreeManager(repo, "main", path.join(dir, "safe-state"));
    const publishSafe = gitSafe.commitAndOpenPr.bind(gitSafe);
    gitSafe.commitAndOpenPr = async (params) => ({
      ...(await publishSafe({ ...params, createPr: false })),
      prUrl: "https://github.com/acme/demo/pull/10"
    });

    const readyCallsSafe: string[] = [];
    const holdCallsSafe: string[] = [];
    const fakeGateSafe: MergeGatePort = {
      markReady: async (url) => { readyCallsSafe.push(url); },
      markDraft: async () => {},
      hold: async (url) => { holdCallsSafe.push(url); }
    };

    const resultSafe = await runNightShift(configSafe, {
      shiftId: "safe-test",
      maxCycles: 3,
      gitManager: gitSafe,
      mergeGate: fakeGateSafe,
      decisions: { list: async () => [] },
      sleepFn: async () => undefined,
      modelProvider: createDeterministicProvider(),
      sonarClient: createFakeSonar([issueSafe]),
      inspectPr: async (record) => ({ status: "passed", sha: record.commitSha!, checkedAt: "now" }),
      tirionWorker: {
        checkVortexStatus: async () => ({ ready: false, detail: "offline" }),
        scanSecrets: async () => ({ clean: true, output: "clean" }),
        remediateIssue: async ({ worktreeDir }) => {
          fs.writeFileSync(path.join(worktreeDir, "src/hash.mjs"), "export const ALGO = 'sha256';\n");
          return { exitCode: 0, timedOut: false, durationMs: 1, summary: "fix hash", vortexEnabled: false, changedFiles: ["src/hash.mjs"], diffAddedLines: 1, diffDeletedLines: 1, stderrSnippet: "" };
        }
      }
    });

    expect(readyCallsSafe).toHaveLength(1);
    expect(readyCallsSafe[0]).toBe("https://github.com/acme/demo/pull/10");
    expect(holdCallsSafe).toHaveLength(0);
    expect(resultSafe.state.issues["SAFE-1"]?.mergeGate).toBe("ready");

    fs.writeFileSync(path.join(repo, "src/price.mjs"), "export const fee = 0.029;\n");
    await commitFixture(repo);

    const configPrice = loadConfig({
      targetRepoPath: repo,
      sonarProjectKey: "demo-target",
      stateDir: path.join(dir, "price-state"),
      runsDir: path.join(dir, "price-runs"),
      maxPrsPerShift: 1,
      createPullRequests: true
    });
    const gitPrice = new GitWorktreeManager(repo, "main", path.join(dir, "price-state"));
    const publishPrice = gitPrice.commitAndOpenPr.bind(gitPrice);
    gitPrice.commitAndOpenPr = async (params) => ({
      ...(await publishPrice({ ...params, createPr: false })),
      prUrl: "https://github.com/acme/demo/pull/11"
    });

    const readyCallsPrice: string[] = [];
    const holdCallsPrice: string[] = [];
    const fakeGatePrice: MergeGatePort = {
      markReady: async (url) => { readyCallsPrice.push(url); },
      markDraft: async () => {},
      hold: async (url, reasons) => { holdCallsPrice.push(url + ":" + reasons.join(",")); }
    };

    const resultPrice = await runNightShift(configPrice, {
      shiftId: "price-test",
      maxCycles: 3,
      gitManager: gitPrice,
      mergeGate: fakeGatePrice,
      decisions: { list: async () => [] },
      sleepFn: async () => undefined,
      modelProvider: createDeterministicProvider(),
      sonarClient: createFakeSonar([issuePrice]),
      inspectPr: async (record) => ({ status: "passed", sha: record.commitSha!, checkedAt: "now" }),
      tirionWorker: {
        checkVortexStatus: async () => ({ ready: false, detail: "offline" }),
        scanSecrets: async () => ({ clean: true, output: "clean" }),
        remediateIssue: async ({ worktreeDir }) => {
          fs.writeFileSync(path.join(worktreeDir, "src/price.mjs"), "export const fee = 0.015;\n");
          return { exitCode: 0, timedOut: false, durationMs: 1, summary: "lower fee", vortexEnabled: false, changedFiles: ["src/price.mjs"], diffAddedLines: 1, diffDeletedLines: 1, stderrSnippet: "" };
        }
      }
    });

    expect(holdCallsPrice).toHaveLength(1);
    expect(holdCallsPrice[0]).toContain("https://github.com/acme/demo/pull/11");
    expect(holdCallsPrice[0]).toContain("confirm pricing rules");
    expect(readyCallsPrice).toHaveLength(0);
    expect(resultPrice.state.issues["PRICE-1"]?.mergeGate).toBe("hold");

    const reportText = fs.readFileSync(resultPrice.morningReportPath, "utf8");
    expect(reportText).toContain("Held for a human decision");
    expect(reportText).toContain("confirm pricing rules");
  }, 25000);

  it("handles existingBranches rejection on cycle 1 and completes issue on cycle 2", async () => {
    const repoDir = await createTempGitRepo();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-branch-retry-"));
    tmpDirs.push(workspace);

    const issue: SonarIssue = {
      key: "SEC-BRANCH-1",
      rule: "javascript:S4790",
      severity: "CRITICAL",
      type: "VULNERABILITY",
      component: "demo-target:src/hash.mjs",
      filePath: "src/hash.mjs",
      line: 1,
      message: "Weak hash MD5.",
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

    const realGit = new GitWorktreeManager(repoDir, "main", path.join(workspace, "state"));
    let existingBranchesCalls = 0;
    const mockGit = new Proxy(realGit, {
      get(target, prop, receiver) {
        if (prop === "existingBranches") {
          return async () => {
            existingBranchesCalls += 1;
            if (existingBranchesCalls === 1) {
              throw new Error("Could not list remote branches; no new work selected.");
            }
            return target.existingBranches();
          };
        }
        return Reflect.get(target, prop, receiver);
      }
    });

    const fakeTirion: TirionWorkerPort = {
      checkVortexStatus: async () => ({ ready: true, detail: "vortex connected" }),
      scanSecrets: async () => ({ clean: true, output: "No secrets found." }),
      remediateIssue: async ({ worktreeDir }) => {
        fs.writeFileSync(path.join(worktreeDir, "src/hash.mjs"), "export const ALGO = 'sha256';\n");
        return {
          exitCode: 0,
          timedOut: false,
          durationMs: 15,
          summary: "Fixed hash.mjs",
          vortexEnabled: true,
          changedFiles: ["src/hash.mjs"],
          diffAddedLines: 1,
          diffDeletedLines: 1,
          stderrSnippet: ""
        };
      }
    };

    const result = await runNightShift(config, {
      shiftId: "shift-branch-check-retry",
      maxCycles: 2,
      gitManager: mockGit,
      modelProvider: createDeterministicProvider(),
      sonarClient: createFakeSonar([issue]),
      tirionWorker: fakeTirion,
      sleepFn: async () => undefined
    });

    expect(existingBranchesCalls).toBe(2);
    expect(result.state.issues["SEC-BRANCH-1"]?.status).toBe("verified_local");
    expect(result.state.cyclesCompleted).toBe(2);
    const logContent = fs.readFileSync(result.readableLogPath, "utf8");
    expect(logContent).toContain("branch_check_failed");
  }, 15000);
});

it.each(["interrupt", ...(process.platform === "linux" ? ["pause"] : [])])(
  "resumes a SIGKILL in a fresh process without repeating Tirion (%s)", async phase => {
  const repo = await createTempGitRepo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shift-kill-"));
  tmpDirs.push(dir);
  const run = (phase: string) => promisify(execFile)(process.execPath,
    ["--import", "tsx", "tests/interrupt-worker.ts", dir, repo, phase], { timeout: 30000, killSignal: "SIGKILL" });
  const first = run(phase);
  const killed = expect(first).rejects.toMatchObject({ signal: "SIGKILL" });
  if (phase === "pause") {
    try {
      await vi.waitFor(() => {
        const status = fs.readFileSync(`/proc/${first.child.pid}/status`, "utf8");
        expect(status).toContain("T (stopped)");
      }, { timeout: 24000 });
    } finally {
      first.child.kill("SIGKILL");
    }
    const log = fs.readFileSync(path.join(dir, "kill-test/run.log"), "utf8");
    expect(log).toContain("[verification_pause]");
    expect(log).toContain("thread=kill-test-issue-KILL");
    expect(log).not.toContain("[verify_gate]");
  }
  await killed;
  await run("recover");
  const state = JSON.parse(fs.readFileSync(path.join(dir, "kill-test/state.json"), "utf8"));
  expect(state.crashRecoveries[0].resumedThreadId).toBe("kill-test-issue-KILL");
  expect(state.cyclesCompleted).toBe(1);
  expect(state.totalTirionInvocations).toBe(1);
  expect(state.totalTestsRun).toBe(1);
  expect(state.issues.KILL.status).toBe("verified_local");
  expect(fs.readFileSync(path.join(dir, "calls"), "utf8")).toBe("1");
}, 65000);
