import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { TirionCliWorker } from "../src/integrations/tirion-worker.js";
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
});
