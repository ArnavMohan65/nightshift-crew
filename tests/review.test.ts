import { ShiftStore } from "../src/persistence/shift-store.js";
import { exportDashboard } from "../src/reporting/dashboard.js";
import { runNightShift } from "../src/runner/night-shift.js";
import { createFakeSonar } from "./workflow-fixture.js";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as preflight from "../src/runner/preflight.js";
import * as analysis from "../src/integrations/pr-analysis.js";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { reviewPrs } from "../src/runner/review.js";
import { commitFixture, runGit } from "./git-fixture.js";

it("tests individual snapshots and finds pairwise conflicts without touching the checkout", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "review-fixture-"));
  const file = path.join(dir, "src/order.js");
  try {
    await mkdir(path.dirname(file));
    await writeFile(file, "const fee = 0.03;\n");
    await commitFixture(dir);
    for (const [name, value] of [["a", "0.01"], ["b", "0.02"], ["c", "invalid !"]]) {
      await runGit(dir, "switch", "-c", name, "main");
      await writeFile(file, "const fee = " + value + ";\n");
      await runGit(dir, "commit", "-am", name);
      await runGit(dir, "update-ref", "refs/remotes/origin/nightshift/sonar-" + name, "HEAD");
    }
    await runGit(dir, "switch", "main");
    await writeFile(file, "uncommitted");
    const config = loadConfig({ targetRepoPath: dir }, { TARGET_TEST_COMMAND: "node --check src/order.js" });
    const report = await reviewPrs(config, true, true);
    expect(report.match(/clean \| pass/g)).toHaveLength(2);
    expect(report).toContain("clean | fail");
    expect(report).toContain("Hold");
    expect(report).toContain("confirm pricing rules");
    expect(report.match(/conflict in src\/order.js/g)).toHaveLength(3);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runCli(["review-prs", "--local", "--target-repo", dir]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("not run"));
    const sha = (await readFile(path.join(dir, ".git/refs/heads/a"), "utf8")).trim();
    const head = { number: 7, url: "https://github.com/demo/test/pull/7", headRefName: "nightshift/sonar-a",
      headRefOid: sha, isCrossRepository: false };
    vi.spyOn(preflight, "listOpenPrs").mockResolvedValue([head, { ...head, number: 8, isCrossRepository: true }]);
    vi.spyOn(analysis, "createInspector").mockReturnValue(async () => ({
      status: "failed", checkedAt: "now", sha
    }));
    const live = await reviewPrs(config, false, false);
    expect(live).toContain("#7 " + sha.slice(0, 8));
    expect(live).not.toContain("#8 ");
    expect(live).toContain("failed | — | — | Hold");
    expect(await readFile(file, "utf8")).toBe("uncommitted");
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

it("reviews idle cycles, refreshes gates and reuses tests across restart until the head or base changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "shift-idle-"));
  const repo = path.join(root, "target");
  const file = path.join(repo, "item.js");
  try {
    await mkdir(repo);
    await writeFile(file, "const cost = 2;");
    await commitFixture(repo);
    await runGit(repo, "remote", "add", "origin", repo);
    await runGit(repo, "switch", "-c", "nightshift/sonar-a");
    const commit = async (value: number) => {
      await writeFile(file, "const cost = " + value + ";");
      await runGit(repo, "commit", "-am", "change");
      return (await readFile(path.join(repo, ".git/refs/heads/nightshift/sonar-a"), "utf8")).trim();
    };
    const head = { number: 7, url: "https://github.com/demo/test/pull/7", headRefName: "nightshift/sonar-a",
      headRefOid: await commit(3), isCrossRepository: false };
    const list = vi.spyOn(preflight, "listOpenPrs").mockResolvedValue([head]);
    let failed = false;
    const inspect = vi.fn(async () => ({ status: failed ? "failed" as const : "passed" as const,
      checkedAt: "now", sha: head.headRefOid }));
    vi.spyOn(analysis, "createInspector").mockReturnValue(inspect);
    const config = loadConfig({ targetRepoPath: repo, stateDir: path.join(root, "state"),
      runsDir: path.join(root, "runs"), sonarProjectKey: "demo-target", idleReview: "test", model: "echo",
      createPullRequests: false }, { TARGET_TEST_COMMAND: "node --check item.js" });
    const options = { shiftId: "idle", sonarClient: createFakeSonar([]) };
    const controller = new AbortController();
    const first = await runNightShift(config, { ...options, signal: controller.signal,
      sleepFn: async () => controller.abort() });
    expect(first.state.review?.testsRun).toBe(1);
    expect(first.state.review?.rows[0]?.tests).toBe("pass");
    expect(first.state.status).toBe("drained");
    failed = true;
    let cycle = 0;
    const resumed = await runNightShift(config, { ...options, maxCycles: 4, sleepFn: async () => {
      cycle++;
      if (cycle === 1) head.headRefOid = await commit(4);
      if (cycle === 2) {
        await runGit(repo, "switch", "main");
        await writeFile(path.join(repo, "new.js"), "export const value = 1;");
        await runGit(repo, "add", "new.js");
        await runGit(repo, "commit", "-m", "advance base");
      }
      if (cycle === 3) list.mockRejectedValueOnce(new Error("offline"));
    } });
    expect(inspect).toHaveBeenCalledTimes(4);
    expect(resumed.state.totalTestsRun).toBe(3);
    expect(resumed.state.totalTirionInvocations).toBe(0);
    expect(resumed.state.reviewUnavailable).toBe(true);
    expect(resumed.state.review?.rows[0]?.gate).toBe("failed");
    const report = await readFile(resumed.morningReportPath, "utf8");
    expect(report).toContain("results below are stale");
    expect(report).toContain("0 of 1 passed (stale)");
    expect(report).toContain("failed | — | — | Hold");
    expect(JSON.parse(await readFile(resumed.morningReportJsonPath, "utf8")).counts)
      .toMatchObject({ reviewedPrs: 1, shipped: 0, reviewFailures: 1 });
    const store = new ShiftStore(config.runsDir, config.stateDir, options.shiftId);
    const page = await readFile(exportDashboard(store, root), "utf8");
    expect(page).toContain('"reviewUnavailable":true');
    expect(page).toContain('"label":"#7"');
    expect(page).not.toContain(config.targetTestCommand);
    expect(await readFile(resumed.jsonlLogPath, "utf8")).toContain('"reused":true');
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it("runs an opt-in maintenance cycle through the CLI without publishing changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "shift-review-cli-"));
  const repo = path.join(root, "repo");
  try {
    await mkdir(repo);
    await writeFile(path.join(repo, "test.js"), "process.exit(0)");
    await commitFixture(repo);
    await runGit(repo, "remote", "add", "origin", repo);
    await runGit(repo, "switch", "-c", "nightshift/sonar-a");
    await writeFile(path.join(repo, "test.js"), "process.exitCode = 0;");
    await runGit(repo, "commit", "-am", "fix");
    const sha = (await readFile(path.join(repo, ".git/refs/heads/nightshift/sonar-a"), "utf8")).trim();
    vi.spyOn(preflight, "listOpenPrs").mockResolvedValue([{ number: 1, url: "https://github.com/demo/test/pull/1",
      headRefName: "nightshift/sonar-a", headRefOid: sha, isCrossRepository: false }]);
    vi.spyOn(analysis, "createInspector").mockReturnValue(async () => ({ status: "passed", sha, checkedAt: "now" }));
    vi.stubGlobal("fetch", async () => Response.json({ issues: [], hotspots: [] }));
    vi.stubEnv("NIGHTSHIFT_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("NIGHTSHIFT_RUNS_DIR", path.join(root, "runs"));
    vi.stubEnv("TARGET_TEST_COMMAND", "node test.js");
    vi.stubEnv("TARGET_BASE_BRANCH", "main");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runCli(["run", "--shift-id", "demo", "--target-repo", repo, "--model", "echo", "--max-cycles", "1",
      "--review-idle", "--test", "--dry-run", "--no-pr"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("1 reviewed, 0 conflict pairs, test runs on last review: 1"));
    const state = JSON.parse(await readFile(path.join(root, "runs/demo/state.json"), "utf8"));
    expect(state.review.rows[0]).toMatchObject({ label: "#1", tests: "pass", gate: "passed" });
    expect(state.issues).toEqual({});
    const report = await readFile(path.join(root, "runs/demo/MORNING_REPORT.md"), "utf8");
    expect(report).toContain("SonarQube checks for reviewed PRs:** 1 of 1 passed");
    expect(report).not.toContain("0 of 0");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
