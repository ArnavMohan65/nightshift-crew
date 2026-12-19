import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { runNightShift } from "../src/runner/night-shift.js";
import { createDeterministicProvider, createFakeSonar } from "./workflow-fixture.js";

const [, , dir, repo, phase] = process.argv;
if (!dir || !repo || !phase) throw new Error("Expected temporary test workspace");
const config = loadConfig({ targetRepoPath: repo, runsDir: dir, stateDir: dir,
  sonarProjectKey: "demo-target", createPullRequests: false, dryRun: true });
await runNightShift(config, {
  shiftId: "kill-test", maxCycles: phase === "recover" ? 0 : 1,
  pauseBeforeVerify: phase === "pause", modelProvider: createDeterministicProvider(),
  sonarClient: createFakeSonar([{ key: "KILL", rule: "js:S1", severity: "MAJOR", type: "BUG",
    component: "demo:src/hash.mjs", filePath: "src/hash.mjs", message: "Test fixture", tags: [], status: "OPEN" }]),
  tirionWorker: {
    checkVortexStatus: async () => ({ ready: false, detail: "offline" }),
    scanSecrets: async () => {
      if (phase === "interrupt") process.kill(process.pid, "SIGKILL");
      return { clean: true, output: "clean" };
    },
    remediateIssue: async ({ worktreeDir }) => {
      fs.appendFileSync(path.join(dir, "calls"), "1");
      fs.writeFileSync(path.join(worktreeDir, "src/hash.mjs"), "export const updated = true;");
      return { exitCode: 0, timedOut: false, durationMs: 1, summary: "fixture", vortexEnabled: false,
        changedFiles: ["src/hash.mjs"], diffAddedLines: 1, diffDeletedLines: 1, stderrSnippet: "" };
    }
  }
});
