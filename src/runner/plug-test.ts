import { execFile, spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loadConfig, type NightShiftConfig } from "../config.js";
import type { ShiftLogEntry, ShiftState } from "../types.js";

export interface PlugTestCheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PlugTestBeforeState {
  threadId?: string;
  totalTirionInvocations: number;
  killedWithSigkill: boolean;
  issueKey: string;
  resumeExitCode: number | null;
}

interface PlugTestContext {
  shiftId: string;
  sonarProjectKey?: string;
  env: Record<string, string | undefined>;
  outFd: number;
  baseDir: string;
  runsDir: string;
  options: PlugTestOptions;
  log: (message: string) => void;
}

export interface PlugTestOptions {
  config?: NightShiftConfig;
  shiftId?: string;
  baseDir?: string;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    options: {
      env: Record<string, string | undefined>;
      cwd?: string;
      stdio?: StdioOptions;
    }
  ) => ChildProcess;
  execGit?: (args: readonly string[], cwd?: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  procStatusPath?: (pid: number) => string;
}

function evaluateKillCheck(before: PlugTestBeforeState): PlugTestCheckResult {
  return {
    name: "Process was killed with SIGKILL",
    ok: before.killedWithSigkill,
    detail: before.killedWithSigkill
      ? "Process terminated with SIGKILL as expected"
      : "Process was not killed with SIGKILL"
  };
}

function evaluateResumeCheck(
  before: PlugTestBeforeState,
  after: ShiftState
): PlugTestCheckResult {
  const recovery = after.crashRecoveries[0];
  const resumedThreadId = recovery?.resumedThreadId;
  const ok = Boolean(before.threadId && resumedThreadId && resumedThreadId === before.threadId);
  return {
    name: "Resumed the same job",
    ok,
    detail: ok
      ? `Resumed thread ${resumedThreadId}`
      : `Expected thread ${before.threadId ?? "none"}, got ${resumedThreadId ?? "none"}`
  };
}

function evaluateStepCheck(entries: readonly ShiftLogEntry[]): PlugTestCheckResult {
  const crashIdx = entries.findIndex(e => e.phase === "crash_recovery");
  const postCrash = crashIdx >= 0 ? entries.slice(crashIdx + 1) : [];
  const relevantPhases = new Set(["prepare_branch", "tirion_solver", "verify_gate"]);
  const firstEntry = postCrash.find(e => relevantPhases.has(e.phase));
  const firstPhase = firstEntry?.phase;
  const ok = firstPhase === "verify_gate";
  return {
    name: "Continued from the saved step",
    ok,
    detail: ok
      ? "First step after recovery was verify_gate"
      : `First step after recovery was ${firstPhase ?? "none"}`
  };
}

function evaluateRepeatCheck(
  before: PlugTestBeforeState,
  after: ShiftState,
  entries: readonly ShiftLogEntry[]
): PlugTestCheckResult {
  const crashIdx = entries.findIndex(e => e.phase === "crash_recovery");
  const postCrash = crashIdx >= 0 ? entries.slice(crashIdx + 1) : [];
  const firstVerifyIdx = postCrash.findIndex(e => e.phase === "verify_gate");
  const beforeVerify = firstVerifyIdx >= 0 ? postCrash.slice(0, firstVerifyIdx) : postCrash;
  const repeated = beforeVerify.some(e => e.phase === "tirion_solver");
  const ok = crashIdx >= 0 && firstVerifyIdx >= 0 && !repeated;
  return {
    name: "Finished Tirion work was not repeated",
    ok,
    detail: `Tirion count before: ${before.totalTirionInvocations}, after: ${after.totalTirionInvocations}. ${
      repeated ? "tirion_solver executed before verify_gate" : "No tirion_solver before verify_gate"
    }`
  };
}

function evaluateResultCheck(
  before: PlugTestBeforeState,
  after: ShiftState
): PlugTestCheckResult {
  if (before.resumeExitCode !== 0) {
    const detail =
      before.resumeExitCode === null
        ? "Resume process ended by a signal"
        : `Resume process failed with exit code ${before.resumeExitCode}`;
    return {
      name: "Job reached a final result",
      ok: false,
      detail
    };
  }

  const issue = after.issues[before.issueKey];
  const status = issue?.status;
  const ok = status !== undefined && status !== "in_progress";
  return {
    name: "Job reached a final result",
    ok,
    detail: status ? `Issue status: ${status}` : "No issue state found"
  };
}

export function evaluatePlugTest(
  before: PlugTestBeforeState,
  after: ShiftState,
  entries: readonly ShiftLogEntry[]
): PlugTestCheckResult[] {
  return [
    evaluateKillCheck(before),
    evaluateResumeCheck(before, after),
    evaluateStepCheck(entries),
    evaluateRepeatCheck(before, after, entries),
    evaluateResultCheck(before, after)
  ];
}

export function readLogEntries(logPath: string): ShiftLogEntry[] {
  if (!fs.existsSync(logPath)) return [];
  const raw = fs.readFileSync(logPath, "utf8");
  const lines = raw.split("\n").filter(line => line.trim().length > 0);
  const entries: ShiftLogEntry[] = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line) as ShiftLogEntry);
    } catch {
      // ignore unparseable lines
    }
  }
  return entries;
}

export function readShiftState(statePath: string): ShiftState {
  if (!fs.existsSync(statePath)) {
    throw new Error(`Shift state file not found at ${statePath}`);
  }
  return JSON.parse(fs.readFileSync(statePath, "utf8")) as ShiftState;
}

async function defaultExecGit(args: readonly string[], cwd?: string): Promise<void> {
  await promisify(execFile)("git", [...args], { cwd });
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: {
    env: Record<string, string | undefined>;
    cwd?: string;
    stdio?: StdioOptions;
  }
): ChildProcess {
  return spawn(command, [...args], {
    env: options.env as NodeJS.ProcessEnv,
    cwd: options.cwd,
    stdio: options.stdio
  });
}

function checkProcStopped(pid: number, customPathFn?: (pid: number) => string): boolean {
  try {
    const statusPath = customPathFn ? customPathFn(pid) : `/proc/${pid}/status`;
    if (!fs.existsSync(statusPath)) return false;
    const content = fs.readFileSync(statusPath, "utf8");
    return content.includes("T (stopped)");
  } catch {
    return false;
  }
}

async function pollForPause(
  child: ChildProcess,
  logPath: string,
  childLogPath: string,
  options: {
    sleep: (ms: number) => Promise<void>;
    procStatusPath?: (pid: number) => string;
    timeoutMs?: number;
  }
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 900_000;
  const startTime = Date.now();
  let childExited = false;
  const onExit = () => {
    childExited = true;
  };
  child.once("exit", onExit);

  try {
    while (Date.now() - startTime < timeoutMs) {
      if (childExited || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `The run ended before Tirion finished, so there was nothing to interrupt. See ${childLogPath} for child output.`
        );
      }
      const isStopped = child.pid ? checkProcStopped(child.pid, options.procStatusPath) : false;
      const hasPause = readLogEntries(logPath).some(e => e.phase === "verification_pause");

      if (isStopped && hasPause) {
        return;
      }
      await options.sleep(1000);
    }
    throw new Error(`Timeout waiting for verification pause. See ${childLogPath} for child output.`);
  } finally {
    child.removeListener("exit", onExit);
  }
}

function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number
): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, signal: signal ? String(signal) : null });
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    child.on("exit", onExit);
    child.on("error", onError);

    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
      return;
    }

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child.kill("SIGKILL");
      } catch {
        // process already dead
      }
      reject(new Error("Process timed out waiting for exit"));
    }, timeoutMs);
  });
}

export function buildChildArgs(
  command: "run" | "resume",
  shiftId: string,
  sonarProjectKey?: string
): string[] {
  const rawScript = process.argv[1] ?? "dist/cli.js";
  const entryScript = path.resolve(rawScript);
  const args = [...process.execArgv, entryScript, command];

  if (command === "run") {
    args.push(
      "--shift-id", shiftId,
      "--max-cycles", "1",
      "--max-prs", "1",
      "--pause-before-verify",
      "--dry-run",
      "--no-pr"
    );
  } else {
    args.push(shiftId, "--max-cycles", "0", "--max-prs", "1", "--dry-run", "--no-pr");
  }

  if (sonarProjectKey) {
    args.push("--project-key", sonarProjectKey);
  }

  return args;
}

export async function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      if (child.pid) {
        process.kill(child.pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      // process already dead
    }
  }
}

async function recordBeforeAndKill(
  child: ChildProcess,
  statePath: string
): Promise<Omit<PlugTestBeforeState, "resumeExitCode">> {
  const state = readShiftState(statePath);
  const inProgress = Object.values(state.issues).find(i => i.status === "in_progress");
  if (!inProgress || !inProgress.threadId) {
    await killChild(child);
    throw new Error("No job was in progress, so there was nothing to interrupt.");
  }

  const threadId = inProgress.threadId;
  const issueKey = inProgress.issueKey;
  const totalTirionInvocations = state.totalTirionInvocations ?? 0;

  const exitPromise = waitForChildExit(child, 30_000);
  await killChild(child);

  const { signal } = await exitPromise;
  const killedWithSigkill = signal === "SIGKILL";

  return {
    threadId,
    issueKey,
    totalTirionInvocations,
    killedWithSigkill
  };
}

async function prepareWorkspace(
  config: NightShiftConfig,
  options: PlugTestOptions,
  baseDir: string,
  log: (msg: string) => void
): Promise<{ targetDir: string; stateDir: string; runsDir: string }> {
  const targetDir = path.join(baseDir, "target");
  const stateDir = path.join(baseDir, "state");
  const runsDir = path.join(baseDir, "runs");

  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const execGitFn = options.execGit ?? defaultExecGit;
  log("1/4 Copying the target repository, without a remote, so nothing can be pushed");
  await execGitFn(["clone", "--quiet", "--no-local", config.targetRepoPath, targetDir]);
  await execGitFn(["remote", "remove", "origin"], targetDir);

  return { targetDir, stateDir, runsDir };
}

async function startAndInterruptRun(
  ctx: PlugTestContext
): Promise<Omit<PlugTestBeforeState, "resumeExitCode">> {
  ctx.log("2/4 Starting the crew. Waiting for Tirion to finish a fix (usually 1 to 3 minutes)");
  const spawnFn = ctx.options.spawnProcess ?? defaultSpawn;
  const runArgs = buildChildArgs("run", ctx.shiftId, ctx.sonarProjectKey);
  const runChild = spawnFn(process.execPath, runArgs, {
    env: ctx.env,
    cwd: process.cwd(),
    stdio: ["ignore", ctx.outFd, ctx.outFd]
  });

  const logPath = path.join(ctx.runsDir, ctx.shiftId, "run.jsonl");
  const statePath = path.join(ctx.runsDir, ctx.shiftId, "state.json");
  const childLogPath = path.join(ctx.baseDir, "child-output.log");

  try {
    await pollForPause(runChild, logPath, childLogPath, {
      sleep: ctx.options.sleep ?? (ms => new Promise(r => setTimeout(r, ms))),
      procStatusPath: ctx.options.procStatusPath
    });
    ctx.log("3/4 Pulling the plug: the crew is killed with SIGKILL");
    return await recordBeforeAndKill(runChild, statePath);
  } catch (err) {
    await killChild(runChild);
    throw err;
  }
}

async function resumeRun(
  ctx: PlugTestContext
): Promise<number | null> {
  ctx.log("4/4 Starting a new process on the same job");
  const spawnFn = ctx.options.spawnProcess ?? defaultSpawn;
  const resumeArgs = buildChildArgs("resume", ctx.shiftId, ctx.sonarProjectKey);
  const resumeChild = spawnFn(process.execPath, resumeArgs, {
    env: ctx.env,
    cwd: process.cwd(),
    stdio: ["ignore", ctx.outFd, ctx.outFd]
  });

  try {
    const { code } = await waitForChildExit(resumeChild, 900_000);
    return code;
  } catch (err) {
    await killChild(resumeChild);
    throw err;
  }
}

function evaluateAndReport(
  beforeState: PlugTestBeforeState,
  ctx: PlugTestContext
): boolean {
  const statePath = path.join(ctx.runsDir, ctx.shiftId, "state.json");
  const logPath = path.join(ctx.runsDir, ctx.shiftId, "run.jsonl");
  const afterState = readShiftState(statePath);
  const entries = readLogEntries(logPath);
  const results = evaluatePlugTest(beforeState, afterState, entries);

  for (const res of results) {
    ctx.log(`[${res.ok ? "PASS" : "FAIL"}] ${res.name} - ${res.detail}`);
  }
  ctx.log(`Evidence directory: ${ctx.baseDir}`);

  const allOk = results.every(r => r.ok);
  if (allOk) {
    ctx.log("Crash recovery works.");
  } else {
    ctx.log("Crash recovery FAILED.");
  }
  return allOk;
}

export async function runPlugTest(options: PlugTestOptions = {}): Promise<boolean> {
  if (process.platform !== "linux") {
    throw new Error("plug-test is supported on Linux/WSL systems only.");
  }

  const log = options.log ?? console.log;
  const config = options.config ?? loadConfig();
  const baseDir = options.baseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-plug-test-"));
  const shiftId = options.shiftId ?? "plug-test";
  const childLogPath = path.join(baseDir, "child-output.log");
  const outFd = fs.openSync(childLogPath, "a");

  try {
    const dirs = await prepareWorkspace(config, options, baseDir, log);
    const env: Record<string, string | undefined> = {
      ...process.env,
      TARGET_REPO_PATH: dirs.targetDir,
      NIGHTSHIFT_STATE_DIR: dirs.stateDir,
      NIGHTSHIFT_RUNS_DIR: dirs.runsDir
    };

    const ctx: PlugTestContext = {
      shiftId,
      sonarProjectKey: config.sonarProjectKey,
      env,
      outFd,
      baseDir,
      runsDir: dirs.runsDir,
      options,
      log
    };

    const initialBeforeState = await startAndInterruptRun(ctx);
    const resumeExitCode = await resumeRun(ctx);
    const beforeState: PlugTestBeforeState = {
      ...initialBeforeState,
      resumeExitCode
    };

    return evaluateAndReport(beforeState, ctx);
  } finally {
    fs.closeSync(outFd);
  }
}
