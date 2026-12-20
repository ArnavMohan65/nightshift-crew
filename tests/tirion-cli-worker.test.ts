import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { TirionCliWorker, buildTirionRemediationPrompt } from "../src/integrations/tirion-worker.js";
import type { SonarIssue } from "../src/types.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeTirionBin(rootDir: string): string {
  const binPath = path.join(rootDir, "fake-tirion.sh");
  fs.writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "vortex" ]; then',
      '  if [ -n "$TIRION_VORTEX_TOKEN" ] && [ -n "$TIRION_VORTEX_PROJECT" ]; then',
      '    echo \'{"ready":true,"project":"\'$TIRION_VORTEX_PROJECT\'"}\'',
      "    exit 0",
      "  fi",
      '  echo \'{"ready":false}\'',
      "  exit 1",
      "fi",
      'if [ "$1" = "secrets" ] && [ "$2" = "scan" ]; then',
      '  echo "0 secrets detected"',
      "  exit 0",
      "fi",
      "# Headless --prompt invocation",
      "RESULT_FILE=''",
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--result-file" ]; then',
      "    shift",
      '    RESULT_FILE="$1"',
      "  fi",
      "  shift",
      "done",
      'echo \'{"event":"turn_started"}\'',
      'echo \'{"event":"turn_completed","vortex":true}\'',
      'if [ -n "$RESULT_FILE" ]; then',
      '  printf \'{"answer":"Replaced MD5 with SHA-256 and verified tests."}\' > "$RESULT_FILE"',
      "fi",
      "exit 0"
    ].join("\n"),
    { mode: 0o755 }
  );
  return binPath;
}

describe("integrations/tirion-worker & config", () => {
  it("parses env booleans, numbers, and US cloud region cleanly", () => {
    const config = loadConfig(
      {},
      {
        SONAR_CLOUD_REGION: "us",
        NIGHTSHIFT_DRY_RUN: "true",
        NIGHTSHIFT_CREATE_PRS: "false",
        NIGHTSHIFT_DURATION_MINUTES: "420",
        TIRION_TIMEOUT_SECONDS: "180",
        TIRION_MODE: "plan"
      }
    );
    expect(config.sonarBaseUrl).toBe("https://sonarqube.us");
    expect(config.dryRun).toBe(true);
    expect(config.createPullRequests).toBe(false);
    expect(config.durationMinutes).toBe(420);
    expect(config.tirionMode).toBe("plan");
  });

  it("invokes Tirion CLI headlessly with Vortex env vars, captures JSONL, and reads result file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-tirion-"));
    tmpDirs.push(root);

    const fakeBin = createFakeTirionBin(root);
    const config = loadConfig(
      {
        targetRepoPath: root,
        sonarProjectKey: "acme_ledger",
        sonarOrganization: "acme",
        tirionBin: fakeBin
      },
      {
        SONAR_TOKEN: "vortex-test-token",
        SONAR_CLOUD_REGION: "eu"
      }
    );

    const worker = new TirionCliWorker(config, async () => ({
      changedFiles: ["src/hash.ts"],
      added: 8,
      deleted: 2
    }));

    const vortex = await worker.checkVortexStatus(root);
    expect(vortex.ready).toBe(true);

    const secrets = await worker.scanSecrets(root);
    expect(secrets.clean).toBe(true);

    const issue: SonarIssue = {
      key: "VULN-7",
      rule: "typescript:S4790",
      severity: "CRITICAL",
      type: "VULNERABILITY",
      component: "acme_ledger:src/hash.ts",
      filePath: "src/hash.ts",
      line: 12,
      message: "Use strong hash algorithm.",
      tags: ["cwe"],
      status: "OPEN"
    };

    const result = await worker.remediateIssue({
      worktreeDir: root,
      issue,
      fixPlan: "Use sha256 instead of md5.",
      testCommand: "npm test",
      artifactDir: path.join(root, "artifacts"),
      attempt: 1
    });

    expect(result.exitCode).toBe(0);
    expect(result.vortexEnabled).toBe(true);
    expect(result.summary).toContain("SHA-256");
    expect(result.changedFiles).toEqual(["src/hash.ts"]);
    expect(result.jsonlLogPath && fs.existsSync(result.jsonlLogPath)).toBe(true);
    expect(result.resultFilePath && fs.existsSync(result.resultFilePath)).toBe(true);
  });

  it("handles missing or non-existent tirionBin in checkVortexStatus and scanSecrets without throwing", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-tirion-missing-"));
    tmpDirs.push(root);

    const config = loadConfig(
      {
        targetRepoPath: root,
        tirionBin: "/nonexistent/path/to/binary-12345"
      },
      {}
    );

    const worker = new TirionCliWorker(config, async () => ({
      changedFiles: [],
      added: 0,
      deleted: 0
    }));

    const vortexResult = await worker.checkVortexStatus(root);
    expect(vortexResult.ready).toBe(false);
    expect(vortexResult.detail).toMatch(/ENOENT|nonexistent/i);

    const secretsResult = await worker.scanSecrets(root);
    expect(secretsResult.clean).toBe(false);
    expect(secretsResult.output).toMatch(/ENOENT|nonexistent/i);
  });

  it("extracts summary from stdout when result file is missing or contains invalid JSON", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-tirion-fallback-"));
    tmpDirs.push(root);

    const dummyIssue: SonarIssue = {
      key: "BUG-1",
      rule: "typescript:S100",
      severity: "MAJOR",
      type: "BUG",
      component: "src/index.ts",
      filePath: "src/index.ts",
      line: 1,
      message: "Rename function.",
      tags: [],
      status: "OPEN"
    };

    // Case 2a: missing result file
    const binNoResult = path.join(root, "no-result.sh");
    fs.writeFileSync(
      binNoResult,
      [
        "#!/bin/sh",
        'echo "Line 1 output"',
        'echo "Line 2 output"',
        'echo "Line 3 stdout summary text"',
        "exit 0"
      ].join("\n"),
      { mode: 0o755 }
    );

    const config1 = loadConfig(
      {
        targetRepoPath: root,
        tirionBin: binNoResult
      },
      {}
    );

    const worker1 = new TirionCliWorker(config1, async () => ({
      changedFiles: [],
      added: 0,
      deleted: 0
    }));

    const res1 = await worker1.remediateIssue({
      worktreeDir: root,
      issue: dummyIssue,
      fixPlan: "Rename function to camelCase",
      testCommand: "npm test",
      artifactDir: path.join(root, "artifacts1"),
      attempt: 1
    });

    expect(res1.summary).toContain("Line 3 stdout summary text");

    // Case 2b: invalid JSON result file
    const binInvalidJson = path.join(root, "invalid-json.sh");
    fs.writeFileSync(
      binInvalidJson,
      [
        "#!/bin/sh",
        "RESULT_FILE=''",
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--result-file" ]; then',
        "    shift",
        '    RESULT_FILE="$1"',
        "  fi",
        "  shift",
        "done",
        'if [ -n "$RESULT_FILE" ]; then',
        '  echo "{ not valid json" > "$RESULT_FILE"',
        "fi",
        'echo "Fallback line from stdout"',
        "exit 0"
      ].join("\n"),
      { mode: 0o755 }
    );

    const config2 = loadConfig(
      {
        targetRepoPath: root,
        tirionBin: binInvalidJson
      },
      {}
    );

    const worker2 = new TirionCliWorker(config2, async () => ({
      changedFiles: [],
      added: 0,
      deleted: 0
    }));

    const res2 = await worker2.remediateIssue({
      worktreeDir: root,
      issue: dummyIssue,
      fixPlan: "Rename function to camelCase",
      testCommand: "npm test",
      artifactDir: path.join(root, "artifacts2"),
      attempt: 1
    });

    expect(res2.summary).toContain("Fallback line from stdout");
  });

  it("buildTirionRemediationPrompt includes verifierFeedback when provided", () => {
    const issue: SonarIssue = {
      key: "SMELL-1",
      rule: "typescript:S1488",
      severity: "MINOR",
      type: "CODE_SMELL",
      component: "src/util.ts",
      filePath: "src/util.ts",
      line: 10,
      message: "Remove redundant variable.",
      tags: [],
      status: "OPEN"
    };

    const promptWithoutFeedback = buildTirionRemediationPrompt({
      issue,
      fixPlan: "Inline return value.",
      testCommand: "npm test",
      maxFilesPerPr: 3
    });
    expect(promptWithoutFeedback).not.toContain("Feedback from Previous Verification Attempt");

    const promptWithFeedback = buildTirionRemediationPrompt({
      issue,
      fixPlan: "Inline return value.",
      testCommand: "npm test",
      verifierFeedback: "The previous fix broke edge case handling in tests.",
      maxFilesPerPr: 3
    });
    expect(promptWithFeedback).toContain("Feedback from Previous Verification Attempt (MUST address every item):");
    expect(promptWithFeedback).toContain("The previous fix broke edge case handling in tests.");
  });

  it("configures self-hosted server URL env vars when sonarOrganization is empty", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-tirion-selfhosted-"));
    tmpDirs.push(root);

    const binPrintEnv = path.join(root, "print-env.sh");
    fs.writeFileSync(
      binPrintEnv,
      [
        "#!/bin/sh",
        'echo "TIRION_VORTEX_SERVER_URL=$TIRION_VORTEX_SERVER_URL"',
        'echo "SONARQUBE_URL=$SONARQUBE_URL"',
        'echo "TIRION_VORTEX_ORGANIZATION=$TIRION_VORTEX_ORGANIZATION"',
        'echo "SONARQUBE_ORG=$SONARQUBE_ORG"',
        "exit 0"
      ].join("\n"),
      { mode: 0o755 }
    );

    const config = loadConfig(
      {
        targetRepoPath: root,
        sonarProjectKey: "internal_project",
        sonarOrganization: "",
        tirionBin: binPrintEnv
      },
      {
        SONAR_TOKEN: "internal-token",
        SONAR_BASE_URL: "https://sonarqube.internal.example.com"
      }
    );

    const worker = new TirionCliWorker(config, async () => ({
      changedFiles: [],
      added: 0,
      deleted: 0
    }));

    const status = await worker.checkVortexStatus(root);
    expect(status.detail).toContain("TIRION_VORTEX_SERVER_URL=https://sonarqube.internal.example.com");
    expect(status.detail).toContain("SONARQUBE_URL=https://sonarqube.internal.example.com");
    expect(status.detail).toContain("TIRION_VORTEX_ORGANIZATION=");
    expect(status.detail).toContain("SONARQUBE_ORG=");
  });
});
