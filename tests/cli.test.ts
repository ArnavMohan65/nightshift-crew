import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildOverrides,
  formatHelpText,
  formatSafeShiftSummary,
  parseCliArgs,
  runCli,
  runDiagram,
  runRegenerateReport,
  runStatus
} from "../src/cli.js";
import { ShiftStore } from "../src/persistence/shift-store.js";

const tmpDirs: string[] = [];

afterEach(() => {
  process.exitCode = 0;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("cli helpers and commands", () => {
  it("rejects the interactive pause on resume and scheduled shifts", async () => {
    for (const command of ["resume", "schedule"]) {
      await expect(runCli([command, "--pause-before-verify"])).rejects.toThrow("standalone flag");
    }
  });

  it("parses positional arguments, value flags, equals flags, and boolean flags", () => {
    expect(buildOverrides({ "review-idle": true })).toEqual({ idleReview: "inspect" });
    expect(buildOverrides({ "review-idle": true, test: true })).toEqual({ idleReview: "test" });
    expect(buildOverrides({ test: true })).toEqual({});
    const parsed = parseCliArgs([
      "run",
      "shift-42",
      "--target-repo",
      "/tmp/repo",
      "--project-key=demo_proj",
      "--organization",
      "acme",
      "--model",
      "gemini:gemini-3.5-flash",
      "--duration-minutes",
      "360",
      "--poll-seconds",
      "120",
      "--max-prs",
      "5",
      "--issue-keys",
      "K-1, K-2, K-1",
      "--dry-run",
      "--no-pr"
    ]);

    expect(parsed.command).toBe("run");
    expect(parsed.positional).toEqual(["shift-42"]);
    expect(parsed.flags["project-key"]).toBe("demo_proj");
    expect(parsed.flags["dry-run"]).toBe(true);

    const overrides = buildOverrides(parsed.flags);
    expect(overrides).toEqual({
      targetRepoPath: "/tmp/repo",
      sonarProjectKey: "demo_proj",
      sonarOrganization: "acme",
      model: "gemini:gemini-3.5-flash",
      durationMinutes: 360,
      pollIntervalSeconds: 120,
      maxPrsPerShift: 5,
      issueKeys: ["K-1", "K-2"],
      dryRun: true,
      createPullRequests: false
    });
  });

  it("renders help text and live Omega Mermaid workflow diagram", () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const help = formatHelpText();
    expect(help).toContain("SonarShift");
    expect(help).toContain("schedule");
    expect(help).toContain("resume");
    expect(help).toContain("plug-test");

    const mermaid = runDiagram({ targetRepoPath: process.cwd() });
    expect(mermaid).toContain("flowchart TD");
    expect(mermaid).toContain("n_tirion_solver");
  });

  it("formats safe shift status, regenerates morning report, and handles missing shifts", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-cli-"));
    tmpDirs.push(root);
    const runsDir = path.join(root, "runs");
    const stateDir = path.join(root, "state");

    expect(runStatus("nonexistent", { runsDir, stateDir })).toBeUndefined();
    expect(runRegenerateReport("nonexistent", { runsDir, stateDir })).toBeUndefined();

    const store = new ShiftStore(runsDir, stateDir, "shift-cli-test");
    const { state } = store.loadOrCreate({
      projectKey: "demo_proj",
      targetRepoPath: root,
      model: "gemini:gemini-3.5-flash",
      dryRun: true
    });
    store.recordIssue(state, {
      issueKey: "K-1",
      rule: "javascript:S4790",
      severity: "CRITICAL",
      type: "VULNERABILITY",
      filePath: "src/crypto.js",
      message: "Weak hash",
      threadId: "t-1",
      status: "pr_opened",
      attempts: 1,
      branchName: "nightshift/sonar-k-1",
      prUrl: "https://github.com/acme/demo/pull/1",
      changedFiles: ["src/crypto.js"],
      diffAddedLines: 2,
      diffDeletedLines: 1,
      vortexUsed: false,
      testsPassed: true,
      secretsClean: true,
      summary: "Fixed",
      startedAt: "2026-12-18T00:00:00Z",
      updatedAt: "2026-12-18T00:02:00Z",
      completedAt: "2026-12-18T00:02:00Z"
    });

    vi.stubEnv("NIGHTSHIFT_RUNS_DIR", runsDir);
    vi.stubEnv("NIGHTSHIFT_STATE_DIR", stateDir);
    store.log("INFO", "verify_gate", "PRIVATE LOG MESSAGE");
    await expect(runCli(["resume", "unknown"])).rejects.toThrow("unknown shift");
    expect(fs.existsSync(path.join(runsDir, "unknown"))).toBe(false);
    await expect(runCli(["run", "--shift-id", state.shiftId])).rejects.toThrow("Existing shift");
    await expect(runCli(["dashboard", "../invalid"])).rejects.toThrow("Expected a shift ID");
    await expect(runCli(["dashboard", "unknown"])).rejects.toThrow("Unknown shift");
    vi.useFakeTimers();
    try {
      await runCli(["dashboard", state.shiftId, "--watch"]);
      expect(vi.getTimerCount()).toBe(1);
      state.status = "completed";
      store.saveState(state);
      vi.advanceTimersByTime(3000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    const page = fs.readFileSync(path.join(stateDir, "dashboards", state.shiftId + ".html"), "utf8");
    expect(page).toContain("verify_gate");
    expect(page).toContain('"status":"completed"');
    expect(page).not.toContain("PRIVATE LOG MESSAGE");
    expect(page).not.toContain(root);
    await expect(runCli(["run", "--shift-id", "../invalid"])).rejects.toThrow("Invalid shift ID");
    const summary = formatSafeShiftSummary(state);
    expect(summary.shiftId).toBe("shift-cli-test");
    expect(summary.crashRecoveryCount).toBe(0);

    const statusResult = runStatus("shift-cli-test", { runsDir, stateDir });
    expect(statusResult?.projectKey).toBe("demo_proj");

    const reportPath = runRegenerateReport("shift-cli-test", { runsDir, stateDir });
    expect(reportPath && fs.existsSync(reportPath)).toBe(true);
  });

  it("dispatches CLI commands for help, diagram, status, report, doctor, and usage errors", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runCli(["help"]);
    expect(logSpy).toHaveBeenCalled();

    await runCli(["diagram", "--target-repo", process.cwd()]);
    await runCli(["status"]);
    expect(process.exitCode).toBe(2);

    process.exitCode = 0;
    await runCli(["report"]);
    expect(process.exitCode).toBe(2);

    process.exitCode = 0;
    await runCli(["resume"]);
    expect(process.exitCode).toBe(2);

    process.exitCode = 0;
    vi.stubEnv("SONAR_TOKEN", "");
    vi.stubEnv("SONAR_PROJECT_KEY", "");
    vi.stubEnv("TIRION_BIN", "node");
    await runCli(["doctor", "--target-repo", process.cwd(), "--project-key="]);
    expect(errSpy).toHaveBeenCalled();

    process.exitCode = 0;
    await runCli([
      "schedule",
      "--cron",
      "0 2 * * *",
      "--max-runs",
      "0",
      "--max-cycles",
      "1",
      "--run-now"
    ]);
    expect(process.exitCode).toBe(0);

    const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-missing-"));
    tmpDirs.push(isolatedDir);
    vi.stubEnv("NIGHTSHIFT_RUNS_DIR", path.join(isolatedDir, "runs"));
    vi.stubEnv("NIGHTSHIFT_STATE_DIR", path.join(isolatedDir, "state"));

    await runCli(["status", "missing-shift-id"]);
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    await runCli(["report", "missing-shift-id"]);
    expect(process.exitCode).toBe(1);
  });
});
