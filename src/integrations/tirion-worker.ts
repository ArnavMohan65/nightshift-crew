import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { NightShiftConfig } from "../config.js";
import type { SonarIssue, TirionRunResult } from "../types.js";

export interface TirionCommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface TirionWorkerPort {
  checkVortexStatus(worktreeDir: string): Promise<{ ready: boolean; detail: string }>;
  scanSecrets(worktreeDir: string): Promise<{ clean: boolean; output: string }>;
  remediateIssue(params: {
    worktreeDir: string;
    issue: SonarIssue;
    fixPlan: string;
    testCommand: string;
    verifierFeedback?: string;
    artifactDir: string;
    attempt: number;
    signal?: AbortSignal;
  }): Promise<TirionRunResult>;
}

function buildVortexEnv(config: NightShiftConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (config.sonarToken && config.sonarProjectKey) {
    env.TIRION_VORTEX_TOKEN = config.sonarToken;
    env.TIRION_VORTEX_PROJECT = config.sonarProjectKey;
    env.SONARQUBE_TOKEN = config.sonarToken;
    if (config.sonarOrganization) {
      env.TIRION_VORTEX_CLOUD = config.sonarCloudRegion;
      env.TIRION_VORTEX_ORGANIZATION = config.sonarOrganization;
      env.SONARQUBE_ORG = config.sonarOrganization;
    } else {
      env.TIRION_VORTEX_SERVER_URL = config.sonarBaseUrl;
      env.SONARQUBE_URL = config.sonarBaseUrl;
    }
  }
  return env;
}

export function buildTirionRemediationPrompt(params: {
  issue: SonarIssue;
  fixPlan: string;
  testCommand: string;
  verifierFeedback?: string;
  maxFilesPerPr: number;
}): string {
  const lines: string[] = [
    "You are acting as a headless SonarQube & security remediation worker inside an isolated git branch.",
    `Resolve the following SonarQube finding cleanly with minimal blast radius (touch at most ${params.maxFilesPerPr} files):`,
    "",
    `- Issue Key: ${params.issue.key}`,
    `- Type: ${params.issue.type}`,
    `- Severity: ${params.issue.severity}`,
    `- Rule: ${params.issue.rule}`,
    `- File: ${params.issue.filePath}${params.issue.line ? `:${params.issue.line}` : ""}`,
    `- Message: ${params.issue.message}`,
    "",
    "Planned Fix Strategy:",
    params.fixPlan,
    "",
    "Strict Requirements:",
    "1. Fix the root cause cleanly without suppressing or disabling SonarQube rules.",
    "2. Add or update focused regression tests proving the vulnerability/bug is fixed.",
    `3. Run \`${params.testCommand}\` and verify all tests pass.`,
    "4. Do NOT commit changes, do NOT push branches, and do NOT introduce hardcoded secrets or credentials.",
    "5. Keep your final response concise: state what you changed, which tests passed, and any Vortex/SonarQube check results."
  ];

  if (params.verifierFeedback && params.verifierFeedback.trim().length > 0) {
    lines.push(
      "",
      "Feedback from Previous Verification Attempt (MUST address every item):",
      params.verifierFeedback.trim()
    );
  }

  return lines.join("\n");
}

function runSubprocess(
  bin: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    onStdoutChunk?: (chunk: string) => void;
  }
): Promise<TirionCommandOutput> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(bin, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs);

    const onAbort = (): void => {
      child.kill("SIGTERM");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      options.onStdoutChunk?.(text);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err: Error) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        timedOut,
        durationMs: Date.now() - started
      });
    });

    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: code ?? (timedOut ? 143 : 1),
        stdout,
        stderr,
        timedOut: timedOut || code === 143,
        durationMs: Date.now() - started
      });
    });
  });
}

function extractSummaryFromResultFile(resultFilePath: string, fallbackStdout: string): string {
  if (fs.existsSync(resultFilePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(resultFilePath, "utf8")) as Record<string, unknown>;
      const candidates = [parsed.answer, parsed.final_answer, parsed.text, parsed.output];
      for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.trim().length > 0) {
          return candidate.trim().slice(0, 1200);
        }
      }
    } catch {
      // Fallback to stdout parsing below
    }
  }

  const lines = fallbackStdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.slice(-5).join("\n").slice(0, 1200) || "Tirion completed without textual summary.";
}

export class TirionCliWorker implements TirionWorkerPort {
  private readonly config: NightShiftConfig;
  private readonly diffInspector: (worktreeDir: string) => Promise<{
    changedFiles: string[];
    added: number;
    deleted: number;
  }>;

  constructor(
    config: NightShiftConfig,
    diffInspector: (worktreeDir: string) => Promise<{
      changedFiles: string[];
      added: number;
      deleted: number;
    }>
  ) {
    this.config = config;
    this.diffInspector = diffInspector;
  }

  async checkVortexStatus(worktreeDir: string): Promise<{ ready: boolean; detail: string }> {
    const env = buildVortexEnv(this.config);
    const result = await runSubprocess(
      this.config.tirionBin,
      ["vortex", "status", "--json"],
      {
        cwd: worktreeDir,
        env,
        timeoutMs: 15_000
      }
    );
    const combined = (result.stdout || result.stderr).trim();
    return {
      ready: result.exitCode === 0,
      detail: combined.slice(0, 400) || `vortex status exited with code ${result.exitCode}`
    };
  }

  async scanSecrets(worktreeDir: string): Promise<{ clean: boolean; output: string }> {
    const env = buildVortexEnv(this.config);
    const result = await runSubprocess(this.config.tirionBin, ["secrets", "scan", "."], {
      cwd: worktreeDir,
      env,
      timeoutMs: 30_000
    });
    const combined = `${result.stdout}\n${result.stderr}`.trim();
    return {
      clean: result.exitCode === 0,
      output: combined.slice(0, 600) || (result.exitCode === 0 ? "No secrets detected." : "Secret scan flagged findings.")
    };
  }

  async remediateIssue(params: {
    worktreeDir: string;
    issue: SonarIssue;
    fixPlan: string;
    testCommand: string;
    verifierFeedback?: string;
    artifactDir: string;
    attempt: number;
    signal?: AbortSignal;
  }): Promise<TirionRunResult> {
    fs.mkdirSync(params.artifactDir, { recursive: true });
    const safeKey = params.issue.key.replaceAll(/[^a-zA-Z0-9_-]/g, "_");
    const jsonlLogPath = path.join(params.artifactDir, `tirion-${safeKey}-attempt-${params.attempt}.jsonl`);
    const resultFilePath = path.join(params.artifactDir, `tirion-${safeKey}-attempt-${params.attempt}-result.json`);

    const prompt = buildTirionRemediationPrompt({
      issue: params.issue,
      fixPlan: params.fixPlan,
      testCommand: params.testCommand,
      verifierFeedback: params.verifierFeedback,
      maxFilesPerPr: this.config.guardrails.maxFilesPerPr
    });

    const env = buildVortexEnv(this.config);
    const vortexEnabled = Boolean(env.TIRION_VORTEX_TOKEN && env.TIRION_VORTEX_PROJECT);

    const args = ["-C", params.worktreeDir];
    if (this.config.tirionProviderProfile) {
      args.push("--build-provider-profile", this.config.tirionProviderProfile);
    }
    if (this.config.tirionBaseModel) {
      args.push("--build-base-model", this.config.tirionBaseModel);
    }
    args.push(
      "--mode",
      this.config.tirionMode,
      "--prompt-permission-mode",
      "auto-approve-ask",
      "--format",
      "jsonl",
      "--result-file",
      resultFilePath,
      "--timeout",
      String(this.config.tirionTimeoutSeconds),
      "--prompt",
      prompt
    );

    const stream = fs.createWriteStream(jsonlLogPath, { flags: "w" });
    const output = await runSubprocess(this.config.tirionBin, args, {
      cwd: params.worktreeDir,
      env,
      timeoutMs: (this.config.tirionTimeoutSeconds + 30) * 1000,
      signal: params.signal,
      onStdoutChunk: (chunk) => {
        stream.write(chunk);
      }
    });
    await new Promise<void>((resolve) => {
      stream.end(() => resolve());
    });

    const diff = await this.diffInspector(params.worktreeDir);
    const summary = extractSummaryFromResultFile(resultFilePath, output.stdout);

    return {
      exitCode: output.exitCode,
      timedOut: output.timedOut,
      durationMs: output.durationMs,
      summary,
      resultFilePath,
      jsonlLogPath,
      vortexEnabled,
      changedFiles: diff.changedFiles,
      diffAddedLines: diff.added,
      diffDeletedLines: diff.deleted,
      stderrSnippet: output.stderr.trim().slice(-600)
    };
  }
}
