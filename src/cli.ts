import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createCrewAgents } from "./agents/crew-agents.js";
import { loadConfig, parseIssueKeys, type ConfigOverrides } from "./config.js";
import { GitWorktreeManager } from "./integrations/git-workspace.js";
import { SonarQubeClient } from "./integrations/sonarqube.js";
import { TirionCliWorker } from "./integrations/tirion-worker.js";
import { ShiftStore } from "./persistence/shift-store.js";
import { exportDashboard } from "./reporting/dashboard.js";
import { generateMorningReport, writeMorningReportFiles } from "./reporting/morning-report.js";
import { preflight } from "./runner/preflight.js";
import { runPlugTest } from "./runner/plug-test.js";
import { reviewPrs } from "./runner/review.js";
import { runNightShift } from "./runner/night-shift.js";
import { runNightlySchedule } from "./scheduler/cron.js";
import type { ShiftState } from "./types.js";
import { createRemediationWorkflow, renderWorkflowDiagram } from "./workflow/remediation-workflow.js";

const execFileAsync = promisify(execFile);

export interface ParsedCliArgs {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const command = argv[0] ?? "help";
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token) {
      continue;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(token);
    }
  }

  return { command, positional, flags };
}

export function buildOverrides(flags: Record<string, string | boolean>): ConfigOverrides {
  const overrides: ConfigOverrides = {};
  if (typeof flags["target-repo"] === "string") {
    overrides.targetRepoPath = flags["target-repo"];
  }
  if (typeof flags["project-key"] === "string") {
    overrides.sonarProjectKey = flags["project-key"];
  }
  if (typeof flags.organization === "string") {
    overrides.sonarOrganization = flags.organization;
  }
  if (typeof flags.model === "string") {
    overrides.model = flags.model;
  }
  if (typeof flags["duration-minutes"] === "string") {
    overrides.durationMinutes = Number(flags["duration-minutes"]);
  }
  if (typeof flags["poll-seconds"] === "string") {
    overrides.pollIntervalSeconds = Number(flags["poll-seconds"]);
  }
  if (typeof flags["max-prs"] === "string") {
    overrides.maxPrsPerShift = Number(flags["max-prs"]);
  }
  if (flags["review-idle"] === true) overrides.idleReview = flags.test === true ? "test" : "inspect";
  if (typeof flags["issue-keys"] === "string") {
    overrides.issueKeys = parseIssueKeys(flags["issue-keys"]);
  }
  if (flags["dry-run"] === true) {
    overrides.dryRun = true;
  }
  if (flags["no-pr"] === true) {
    overrides.createPullRequests = false;
  }
  return overrides;
}

async function checkBinary(bin: string, args: readonly string[]): Promise<{ ok: boolean; detail: string }> {
  try {
    const { stdout } = await execFileAsync(bin, [...args], { timeout: 10_000 });
    return { ok: true, detail: stdout.trim().split("\n")[0] ?? "installed" };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error)
    };
  }
}

async function runDoctor(overrides: ConfigOverrides): Promise<void> {
  const config = loadConfig(overrides);
  const tirionBin = config.tirionBin;

  const [nodeCheck, gitCheck, ghCheck, tirionCheck] = await Promise.all([
    checkBinary("node", ["-v"]),
    checkBinary("git", ["--version"]),
    checkBinary("gh", ["--version"]),
    checkBinary(tirionBin, ["--version"])
  ]);

  const git = new GitWorktreeManager(config.targetRepoPath, config.targetBaseBranch, config.stateDir);
  const tirion = new TirionCliWorker(config, (dir) => git.inspectDiff(dir));
  const vortexCheck = await tirion.checkVortexStatus(config.targetRepoPath);

  console.log("SonarShift Doctor");
  console.log("-----------------");
  console.log(`[${nodeCheck.ok ? "OK" : "FAIL"}] node: ${nodeCheck.detail}`);
  console.log(`[${gitCheck.ok ? "OK" : "FAIL"}] git: ${gitCheck.detail}`);
  console.log(`[${ghCheck.ok ? "OK" : "WARN"}] gh: ${ghCheck.detail}`);
  console.log(`[${tirionCheck.ok ? "OK" : "FAIL"}] tirion: ${tirionCheck.detail}`);
  console.log(`[${vortexCheck.ready ? "OK" : "WARN"}] tirion vortex: ${vortexCheck.detail}`);
  console.log(`[${config.geminiApiKey ? "OK" : "WARN"}] GEMINI_API_KEY: ${config.geminiApiKey ? "configured" : "missing"}`);
  console.log(`[${config.sonarToken ? "OK" : "WARN"}] SONAR_TOKEN: ${config.sonarToken ? "configured" : "missing"}`);

  if (config.sonarProjectKey) {
    const sonar = new SonarQubeClient({
      baseUrl: config.sonarBaseUrl,
      token: config.sonarToken,
      organization: config.sonarOrganization || undefined
    });
    const sonarCheck = await sonar.healthCheck(config.sonarProjectKey);
    console.log(`[${sonarCheck.ok ? "OK" : "WARN"}] SonarQube Cloud: ${sonarCheck.detail}`);
  } else {
    console.log("[WARN] SonarQube Cloud: SONAR_PROJECT_KEY not configured");
  }
}

export function runDiagram(overrides: ConfigOverrides): string {
  const config = loadConfig(overrides);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-diagram-"));
  try {
    const store = new ShiftStore(tmpRoot, tmpRoot, "diagram-preview");
    const git = new GitWorktreeManager(config.targetRepoPath, config.targetBaseBranch, tmpRoot);
    const tirion = new TirionCliWorker(config, (dir) => git.inspectDiff(dir));
    const agents = createCrewAgents(config.model);
    const workflow = createRemediationWorkflow({ config, agents, git, tirion, store });
    const mermaid = renderWorkflowDiagram(workflow);
    console.log(mermaid);
    return mermaid;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function formatSafeShiftSummary(state: ShiftState): Record<string, unknown> {
  const issues = Object.values(state.issues).map((item) => ({
    issueKey: item.issueKey,
    rule: item.rule,
    severity: item.severity,
    type: item.type,
    status: item.status,
    attempts: item.attempts,
    branchName: item.branchName,
    prUrl: item.prUrl
  }));
  return {
    shiftId: state.shiftId,
    status: state.status,
    projectKey: state.projectKey,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    endedAt: state.endedAt,
    cyclesCompleted: state.cyclesCompleted,
    totalTirionInvocations: state.totalTirionInvocations,
    totalTestsRun: state.totalTestsRun,
    crashRecoveryCount: state.crashRecoveries.length,
    reviewedPrs: state.review?.rows.length ?? 0,
    conflictPairs: state.review?.details.length ?? 0,
    reviewUnavailable: state.reviewUnavailable ?? false,
    issues
  };
}

export function runStatus(shiftId: string, overrides: ConfigOverrides): Record<string, unknown> | undefined {
  const config = loadConfig(overrides);
  const store = new ShiftStore(config.runsDir, config.stateDir, shiftId);
  if (!store.exists()) {
    console.error(`Shift '${shiftId}' not found.`);
    process.exitCode = 1;
    return undefined;
  }
  const { state } = store.loadOrCreate({
    projectKey: config.sonarProjectKey,
    targetRepoPath: config.targetRepoPath,
    model: config.model,
    dryRun: config.dryRun
  });
  const summary = formatSafeShiftSummary(state);
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

export function runRegenerateReport(shiftId: string, overrides: ConfigOverrides): string | undefined {
  const config = loadConfig(overrides);
  const store = new ShiftStore(config.runsDir, config.stateDir, shiftId);
  if (!store.exists()) {
    console.error(`Shift '${shiftId}' not found.`);
    process.exitCode = 1;
    return undefined;
  }
  const { state } = store.loadOrCreate({
    projectKey: config.sonarProjectKey,
    targetRepoPath: config.targetRepoPath,
    model: config.model,
    dryRun: config.dryRun
  });
  if (shiftId === "shift-nightshift-6h") throw new Error("Archived run is read-only");
  const report = generateMorningReport(state);
  writeMorningReportFiles(store.morningReportPath, store.morningReportJsonPath, report);
  console.log(`Morning Report written to ${store.morningReportPath}`);
  return store.morningReportPath;
}

export function formatHelpText(): string {
  return [
      "SonarShift — Overnight SonarQube & Security Remediation Crew",
      "",
      "Commands:",
      "  run [options]             Start a new overnight remediation shift",
      "  resume <shiftId> [opts]   Resume an interrupted shift from Omega SQLite checkpoints",
      "  schedule [options]        Run shifts automatically on a recurring UTC cron schedule (Recipe 41)",
      "  status <shiftId>          Inspect durable state for a shift",
      "  dashboard <shiftId>       Export live snapshot or replay to .nightshift/dashboards",
      "  report <shiftId>          Regenerate MORNING_REPORT.md for a shift",
      "  review-prs [--local] [--test]  Inspect automated PRs in a disposable repository",
      "  preflight                 Test the configured base branch and check live shift prerequisites",
      "  plug-test                 Run end-to-end crash recovery verification test (Linux/WSL only, never pushes)",
      "  doctor                    Verify Tirion, Vortex, Omega, GitHub, and SonarQube setup",
      "  diagram                   Export the live Omega workflow graph as Mermaid",
      "",
      "Options:",
      "  --cron <expr>             5-field UTC cron expression for schedule (default: '0 2 * * *')",
      "  --run-now                 Execute first scheduled shift immediately before waiting",
      "  --max-runs <n>            Maximum scheduled shifts to execute",
      "  --target-repo <path>      Target git repository path",
      "  --project-key <key>       SonarQube Cloud project key",
      "  --organization <org>      SonarQube Cloud organization",
      "  --model <provider:model>  Omega model spec (default: gemini:gemini-3.5-flash)",
      "  --duration-minutes <n>    Shift duration in minutes (default: 360 = 6h)",
      "  --poll-seconds <n>        Sleep interval between scan cycles (default: 300)",
      "  --max-prs <n>             Max PRs per shift guardrail (default: 10)",
      "  --max-cycles <n>          Stop after N polling cycles (0 on resume finishes only active work)",
      "  --pause-before-verify     Stop once after Tirion succeeds, before verification (run only, POSIX)",
      "  --review-idle [--test]    Review open automation PRs during idle cycles. Only test trusted code.",
      "  --issue-keys <k1,k2>      Restrict remediation & preflight to specific SonarQube issue keys",
      "  --dry-run                 Verify locally without pushing or opening PRs",
      "  --no-pr                   Commit verified fixes to isolated branches without opening PRs"
    ].join("\n");
}

function printHelp(): void {
  console.log(formatHelpText());
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv);
  const overrides = buildOverrides(parsed.flags);
  const pauseBeforeVerify = parsed.flags["pause-before-verify"];
  if (pauseBeforeVerify !== undefined &&
      (parsed.command !== "run" || pauseBeforeVerify !== true || process.platform === "win32")) {
    throw new Error("--pause-before-verify is a standalone flag for run on POSIX systems only.");
  }

  switch (parsed.command) {
    case "review-prs":
      console.log(await reviewPrs(loadConfig(overrides), parsed.flags.local === true, parsed.flags.test === true));
      return;
    case "preflight": {
      const results = await preflight(loadConfig(overrides));
      for (const check of results) {
        console.log(`[${check.ok ? "OK" : "FAIL"}] ${check.name}`, "detail" in check ? check.detail : "");
      }
      if (results.some(check => !check.ok)) process.exitCode = 1;
      return;
    }
    case "plug-test": {
      const ok = await runPlugTest({ config: loadConfig(overrides) });
      if (!ok) process.exitCode = 1;
      return;
    }
    case "doctor":
      await runDoctor(overrides);
      return;
    case "diagram":
      runDiagram(overrides);
      return;
    case "status": {
      const shiftId = parsed.positional[0];
      if (!shiftId) {
        console.error("Usage: nightshift status <shiftId>");
        process.exitCode = 2;
        return;
      }
      runStatus(shiftId, overrides);
      return;
    }
    case "dashboard": {
      const id = parsed.positional[0];
      if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Expected a shift ID");
      const config = loadConfig(overrides);
      if (!fs.existsSync(path.join(config.runsDir, id, "state.json"))) throw new Error("Unknown shift");
      const store = new ShiftStore(config.runsDir, config.stateDir, id);
      const render = () => exportDashboard(store, path.join(config.stateDir, "dashboards"));
      console.log(render());
      if (parsed.flags.watch === true) {
        const timer = setInterval(() => {
          try {
            render();
            const state = JSON.parse(fs.readFileSync(store.statePath, "utf8")) as ShiftState;
            if (state.status !== "running") clearInterval(timer);
          } catch {
            console.warn("Snapshot unavailable. Retrying on next refresh.");
          }
        }, 3000);
      }
      return;
    }
    case "report": {
      const shiftId = parsed.positional[0];
      if (!shiftId) {
        console.error("Usage: nightshift report <shiftId>");
        process.exitCode = 2;
        return;
      }
      runRegenerateReport(shiftId, overrides);
      return;
    }
    case "schedule": {
      const config = loadConfig(overrides);
      const cronExpression =
        typeof parsed.flags.cron === "string" ? parsed.flags.cron : "0 2 * * *";
      const runImmediately = parsed.flags["run-now"] === true;
      const maxRuns =
        typeof parsed.flags["max-runs"] === "string"
          ? Number(parsed.flags["max-runs"])
          : undefined;
      const maxCycles =
        typeof parsed.flags["max-cycles"] === "string"
          ? Number(parsed.flags["max-cycles"])
          : undefined;

      const controller = new AbortController();
      const handleSignal = (sig: NodeJS.Signals): void => {
        console.error(`\nReceived ${sig} — stopping nightly scheduler cleanly...`);
        controller.abort();
      };
      process.once("SIGINT", handleSignal);
      process.once("SIGTERM", handleSignal);

      const completedRuns = await runNightlySchedule({
        cronExpression,
        maxRuns,
        runImmediately,
        signal: controller.signal,
        onScheduledWait: (nextRunAt, waitMs) => {
          console.log(
            `Next scheduled night shift at ${nextRunAt.toISOString()} (sleeping ${Math.round(waitMs / 60_000)}m)`
          );
        },
        onExecute: async (runNumber, scheduledFor) => {
          console.log(
            `Launching scheduled shift #${runNumber} (${scheduledFor.toISOString()})...`
          );
          const result = await runNightShift(config, {
            maxCycles,
            signal: controller.signal
          });
          console.log(
            `Scheduled shift #${runNumber} (${result.shiftId}) finished: ${result.morningReportPath}`
          );
        }
      });
      console.log(`Nightly scheduler exited cleanly after ${completedRuns} shift(s).`);
      return;
    }
    case "run":
    case "resume": {
      const config = loadConfig(overrides);
      const shiftId =
        parsed.command === "resume"
          ? parsed.positional[0]
          : typeof parsed.flags["shift-id"] === "string"
            ? parsed.flags["shift-id"]
            : undefined;

      if (parsed.command === "resume" && !shiftId) {
        console.error("Usage: nightshift resume <shiftId>");
        process.exitCode = 2;
        return;
      }

      if (shiftId) {
        if (!/^[a-zA-Z0-9_-]+$/.test(shiftId)) throw new Error("Invalid shift ID");
        const exists = fs.existsSync(path.join(config.runsDir, shiftId, "state.json"));
        if (parsed.command === "resume" && !exists) throw new Error("Cannot resume an unknown shift.");
        if (parsed.command === "run" && exists) throw new Error("Existing shift ID. Use resume or a fresh ID.");
      }
      const maxCycles =
        typeof parsed.flags["max-cycles"] === "string"
          ? Number(parsed.flags["max-cycles"])
          : undefined;

      const controller = new AbortController();
      const handleSignal = (sig: NodeJS.Signals): void => {
        console.error(`\nReceived ${sig} — draining cleanly at next Omega superstep checkpoint...`);
        controller.abort();
      };
      process.once("SIGINT", handleSignal);
      process.once("SIGTERM", handleSignal);

      let result;
      try {
        result = await runNightShift(config, { shiftId, maxCycles, pauseBeforeVerify, signal: controller.signal });
      } finally {
        process.off("SIGINT", handleSignal);
        process.off("SIGTERM", handleSignal);
      }
      if (result.state.status === "failed" || result.state.reviewUnavailable) process.exitCode = 1;
      if (result.state.reviewUnavailable) console.error("Latest PR review unavailable. Check the shift log.");
      const review = result.state.review;
      if (review && !result.state.reviewUnavailable) {
        console.log(`Existing PRs: ${review.rows.length} reviewed, ${review.details.length} conflict pairs, test runs on last review: ${review.testsRun}.`);
      }
      console.log(`Shift ${result.shiftId} finished (${result.state.status}).`);
      console.log(`Morning Report: ${result.morningReportPath}`);
      console.log(`Run Log:        ${result.readableLogPath}`);
      return;
    }
    default:
      printHelp();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("cli.ts") || process.argv[1].endsWith("cli.js"));

if (isEntrypoint) {
  runCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
