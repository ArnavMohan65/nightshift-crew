import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildChildArgs,
  evaluatePlugTest,
  runPlugTest,
  type PlugTestBeforeState
} from "../src/runner/plug-test.js";
import type { ShiftLogEntry, ShiftState } from "../src/types.js";
import { commitFixture } from "./git-fixture.js";

const tmpDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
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
  fs.writeFileSync(path.join(repoDir, "src/hash.mjs"), "export const ALGO = 'md5';\n");
  fs.writeFileSync(path.join(repoDir, "check.mjs"), "console.log('tests passed');\n");
  await commitFixture(repoDir);
  return repoDir;
}

const baseBefore: PlugTestBeforeState = {
  threadId: "plug-test-issue-KILL",
  totalTirionInvocations: 1,
  killedWithSigkill: true,
  issueKey: "KILL",
  resumeExitCode: 0
};

const baseAfter: ShiftState = {
  shiftId: "kill-test",
  startedAt: "2026-12-18T00:00:00Z",
  updatedAt: "2026-12-18T00:05:00Z",
  status: "completed",
  projectKey: "demo-target",
  targetRepoPath: "/tmp/repo",
  model: "gemini:gemini-3.5-flash",
  dryRun: true,
  cyclesCompleted: 1,
  totalTirionInvocations: 1,
  totalTestsRun: 1,
  crashRecoveries: [
    {
      detectedAt: "2026-12-18T00:02:00Z",
      resumedThreadId: "plug-test-issue-KILL",
      previouslyCompletedCount: 0,
      note: "resumed"
    }
  ],
  issues: {
    KILL: {
      issueKey: "KILL",
      rule: "js:S1",
      severity: "MAJOR",
      type: "BUG",
      filePath: "src/hash.mjs",
      message: "Test fixture",
      threadId: "plug-test-issue-KILL",
      status: "verified_local",
      attempts: 1,
      changedFiles: ["src/hash.mjs"],
      diffAddedLines: 1,
      diffDeletedLines: 1,
      vortexUsed: false,
      testsPassed: true,
      secretsClean: true,
      summary: "fixed",
      startedAt: "2026-12-18T00:00:00Z",
      updatedAt: "2026-12-18T00:05:00Z",
      completedAt: "2026-12-18T00:05:00Z"
    }
  }
};

const baseEntries: ShiftLogEntry[] = [
  { timestamp: "2026-12-18T00:00:00Z", level: "INFO", phase: "tirion_solver", shiftId: "kill-test", message: "" },
  { timestamp: "2026-12-18T00:01:00Z", level: "INFO", phase: "verification_pause", shiftId: "kill-test", message: "" },
  { timestamp: "2026-12-18T00:02:00Z", level: "WARN", phase: "crash_recovery", shiftId: "kill-test", message: "" },
  { timestamp: "2026-12-18T00:03:00Z", level: "INFO", phase: "verify_gate", shiftId: "kill-test", message: "" }
];

describe("buildChildArgs", () => {
  it("uses an absolute path for the entry script and preserves process.execArgv", () => {
    const args = buildChildArgs("run", "shift-123", "test-project");
    expect(args).toContain("run");
    expect(args).toContain("--shift-id");
    expect(args).toContain("shift-123");
    expect(args).toContain("--project-key");
    expect(args).toContain("test-project");

    const entryScriptIndex = process.execArgv.length;
    const entryScript = args[entryScriptIndex];
    expect(path.isAbsolute(entryScript!)).toBe(true);

    for (let i = 0; i < process.execArgv.length; i++) {
      expect(args[i]).toBe(process.execArgv[i]);
    }
  });
});

describe("evaluatePlugTest table tests", () => {
  it("passes all checks under nominal crash recovery conditions", () => {
    const results = evaluatePlugTest(baseBefore, baseAfter, baseEntries);
    expect(results).toHaveLength(5);
    expect(results.every(r => r.ok)).toBe(true);
  });

  it("fails when resumed thread ID does not match before thread ID", () => {
    const diffThreadAfter: ShiftState = {
      ...baseAfter,
      crashRecoveries: [{ ...baseAfter.crashRecoveries[0]!, resumedThreadId: "other-thread" }]
    };
    const results = evaluatePlugTest(baseBefore, diffThreadAfter, baseEntries);
    const resumeCheck = results.find(r => r.name === "Resumed the same job");
    expect(resumeCheck?.ok).toBe(false);
    expect(resumeCheck?.detail).toContain("Expected thread plug-test-issue-KILL, got other-thread");
  });

  it("fails when thread ID is missing in before state", () => {
    const noThreadBefore: PlugTestBeforeState = { ...baseBefore, threadId: undefined };
    const results = evaluatePlugTest(noThreadBefore, baseAfter, baseEntries);
    const resumeCheck = results.find(r => r.name === "Resumed the same job");
    expect(resumeCheck?.ok).toBe(false);
    expect(resumeCheck?.detail).toContain("Expected thread none");
  });

  it("fails when prepare_branch or tirion_solver runs first after recovery", () => {
    const stepEntries: ShiftLogEntry[] = [
      { timestamp: "2026-12-18T00:00:00Z", level: "INFO", phase: "tirion_solver", shiftId: "kill-test", message: "" },
      { timestamp: "2026-12-18T00:01:00Z", level: "INFO", phase: "verification_pause", shiftId: "kill-test", message: "" },
      { timestamp: "2026-12-18T00:02:00Z", level: "WARN", phase: "crash_recovery", shiftId: "kill-test", message: "" },
      { timestamp: "2026-12-18T00:02:30Z", level: "INFO", phase: "prepare_branch", shiftId: "kill-test", message: "" },
      { timestamp: "2026-12-18T00:03:00Z", level: "INFO", phase: "verify_gate", shiftId: "kill-test", message: "" }
    ];
    const results = evaluatePlugTest(baseBefore, baseAfter, stepEntries);
    const stepCheck = results.find(r => r.name === "Continued from the saved step");
    expect(stepCheck?.ok).toBe(false);
    expect(stepCheck?.detail).toContain("First step after recovery was prepare_branch");
  });

  it("passes when a legitimate later tirion_solver runs after verify_gate", () => {
    const laterEntries: ShiftLogEntry[] = [
      { timestamp: "2026-12-18T00:00:00Z", level: "INFO", phase: "tirion_solver", shiftId: "kill-test", message: "" },
      { timestamp: "2026-12-18T00:01:00Z", level: "INFO", phase: "verification_pause", shiftId: "kill-test", message: "" },
      { timestamp: "2026-12-18T00:02:00Z", level: "WARN", phase: "crash_recovery", shiftId: "kill-test", message: "" },
      { timestamp: "2026-12-18T00:03:00Z", level: "INFO", phase: "verify_gate", shiftId: "kill-test", message: "" },
      { timestamp: "2026-12-18T00:04:00Z", level: "INFO", phase: "tirion_solver", shiftId: "kill-test", message: "" },
      { timestamp: "2026-12-18T00:05:00Z", level: "INFO", phase: "verify_gate", shiftId: "kill-test", message: "" }
    ];
    const afterWithRetry: ShiftState = { ...baseAfter, totalTirionInvocations: 2 };
    const results = evaluatePlugTest(baseBefore, afterWithRetry, laterEntries);
    const stepCheck = results.find(r => r.name === "Continued from the saved step");
    const repeatCheck = results.find(r => r.name === "Finished Tirion work was not repeated");
    expect(stepCheck?.ok).toBe(true);
    expect(repeatCheck?.ok).toBe(true);
    expect(repeatCheck?.detail).toContain("before: 1, after: 2");
  });

  it("fails when issue is still in_progress after resume", () => {
    const inProgressAfter: ShiftState = {
      ...baseAfter,
      issues: {
        KILL: { ...baseAfter.issues.KILL!, status: "in_progress" }
      }
    };
    const results = evaluatePlugTest(baseBefore, inProgressAfter, baseEntries);
    const resultCheck = results.find(r => r.name === "Job reached a final result");
    expect(resultCheck?.ok).toBe(false);
    expect(resultCheck?.detail).toContain("Issue status: in_progress");
  });

  it("fails when resume process returns a non-zero exit code", () => {
    const failedResumeBefore: PlugTestBeforeState = { ...baseBefore, resumeExitCode: 1 };
    const results = evaluatePlugTest(failedResumeBefore, baseAfter, baseEntries);
    const resultCheck = results.find(r => r.name === "Job reached a final result");
    expect(resultCheck?.ok).toBe(false);
    expect(resultCheck?.detail).toContain("exit code 1");
  });

  it("fails when resume process is killed by a signal (resumeExitCode is null)", () => {
    const killedResumeBefore: PlugTestBeforeState = { ...baseBefore, resumeExitCode: null };
    const results = evaluatePlugTest(killedResumeBefore, baseAfter, baseEntries);
    const resultCheck = results.find(r => r.name === "Job reached a final result");
    expect(resultCheck?.ok).toBe(false);
    expect(resultCheck?.detail).toContain("ended by a signal");
  });
});

describe("runPlugTest end-to-end and failure handling", () => {
  it.runIf(process.platform === "linux")(
    "executes end-to-end plug-test with interrupt-worker on Linux",
    async () => {
      const repo = await createTempGitRepo();
      const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-plug-test-e2e-"));
      tmpDirs.push(baseDir);

      let spawnCalls = 0;
      const customSpawn = (
        _cmd: string,
        _args: readonly string[],
        opts: { env: Record<string, string | undefined>; cwd?: string }
      ) => {
        spawnCalls += 1;
        const phase = spawnCalls === 1 ? "pause" : "recover";
        const runsDir = opts.env.NIGHTSHIFT_RUNS_DIR;
        return spawn(
          process.execPath,
          ["--import", "tsx", "tests/interrupt-worker.ts", runsDir!, repo, phase],
          { env: opts.env, cwd: process.cwd() }
        );
      };

      const logs: string[] = [];
      const ok = await runPlugTest({
        shiftId: "kill-test",
        baseDir,
        spawnProcess: customSpawn,
        log: msg => logs.push(msg)
      });

      expect(ok).toBe(true);
      expect(logs.some(l => l.includes("1/4 Copying the target repository"))).toBe(true);
      expect(logs.some(l => l.includes("2/4 Starting the crew"))).toBe(true);
      expect(logs.some(l => l.includes("3/4 Pulling the plug"))).toBe(true);
      expect(logs.some(l => l.includes("4/4 Starting a new process"))).toBe(true);
      expect(logs.some(l => l.includes("Crash recovery works."))).toBe(true);
      expect(logs.some(l => l.includes("[PASS] Process was killed with SIGKILL"))).toBe(true);
      expect(logs.some(l => l.includes("[PASS] Resumed the same job"))).toBe(true);
      expect(logs.some(l => l.includes("[PASS] Continued from the saved step"))).toBe(true);
      expect(logs.some(l => l.includes("[PASS] Finished Tirion work was not repeated"))).toBe(true);
      expect(logs.some(l => l.includes("[PASS] Job reached a final result"))).toBe(true);
    },
    65000
  );

  it("fails clearly if child process exits before verification pause", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-plug-test-fail-"));
    tmpDirs.push(baseDir);

    const earlyExitSpawn = () => {
      return spawn(process.execPath, ["-e", "process.exit(0)"]);
    };

    await expect(
      runPlugTest({
        shiftId: "fail-test",
        baseDir,
        spawnProcess: earlyExitSpawn,
        execGit: async () => undefined
      })
    ).rejects.toThrow(/The run ended before Tirion finished.*child-output.log/);
  });

  it("fails when no issue is in progress when verification pause is reached", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-plug-test-no-in-progress-"));
    tmpDirs.push(baseDir);
    const stateDir = path.join(baseDir, "state");
    const runsDir = path.join(baseDir, "runs");
    const shiftDir = path.join(runsDir, "no-in-progress");
    fs.mkdirSync(shiftDir, { recursive: true });

    const stateNoInProgress: ShiftState = {
      ...baseAfter,
      shiftId: "no-in-progress",
      issues: {
        DONE: { ...baseAfter.issues.KILL!, issueKey: "DONE", status: "completed" }
      }
    };
    fs.writeFileSync(path.join(shiftDir, "state.json"), JSON.stringify(stateNoInProgress));
    fs.writeFileSync(
      path.join(shiftDir, "run.jsonl"),
      JSON.stringify({ timestamp: "2026-12-18T00:00:00Z", level: "INFO", phase: "verification_pause", shiftId: "no-in-progress", message: "" }) + "\n"
    );

    const stoppedChildSpawn = () => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
      process.kill(child.pid!, "SIGSTOP");
      return child;
    };

    await expect(
      runPlugTest({
        shiftId: "no-in-progress",
        baseDir,
        spawnProcess: stoppedChildSpawn,
        execGit: async () => undefined
      })
    ).rejects.toThrow("No job was in progress, so there was nothing to interrupt.");
  });
});
