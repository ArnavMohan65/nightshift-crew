import { commitFixture, runGit } from "./git-fixture.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { GitWorktreeManager } from "../src/integrations/git-workspace.js";
import { SonarQubeClient } from "../src/integrations/sonarqube.js";
import { generateMorningReport } from "../src/reporting/morning-report.js";
import { abortableSleep, runNightShift } from "../src/runner/night-shift.js";
import type { ShiftState, SonarSnapshot } from "../src/types.js";

const tmpDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("additional branch coverage for git-workspace, sonarqube, reporting, and night-shift", () => {
  it("covers all SonarQube severity/type mappings and hotspot failure fallback", async () => {
    const fetchFn = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/api/hotspots/search") {
        return new Response("forbidden", { status: 403 });
      }
      if (url.pathname === "/api/issues/search") {
        return new Response(
          JSON.stringify({
            issues: [
              { key: "1", rule: "r1", severity: "BLOCKER", type: "VULNERABILITY", component: "p:a.ts", message: "m1" },
              { key: "2", rule: "r2", severity: "CRITICAL", type: "BUG", component: "p:b.ts", message: "m2" },
              { key: "3", rule: "r3", severity: "MAJOR", type: "SECURITY_HOTSPOT", component: "other:c.ts", message: "m3" },
              { key: "4", rule: "r4", severity: "MINOR", type: "CODE_SMELL", component: "plain.ts", message: "m4" },
              { key: "5", rule: "r5", severity: "UNKNOWN", type: "OTHER", component: "p:e.ts", message: "m5" }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/qualitygates/project_status") {
        return new Response(JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ component: { measures: [] } }), { status: 200 });
    }) as typeof fetch;

    const client = new SonarQubeClient({
      baseUrl: "https://sonarcloud.io///",
      fetchFn
    });

    const issues = await client.fetchOpenIssues("p");
    expect(issues).toHaveLength(5);
    expect(issues.map((i) => i.severity)).toEqual(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]);
    expect(issues.map((i) => i.type)).toEqual([
      "VULNERABILITY",
      "BUG",
      "SECURITY_HOTSPOT",
      "CODE_SMELL",
      "CODE_SMELL"
    ]);
    expect(issues[2]?.filePath).toBe("c.ts");
    expect(issues[3]?.filePath).toBe("plain.ts");
  });

  it("handles worktree reuse, untracked files, failing tests, and cleanup cleanly", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-git-"));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-git-state-"));
    tmpDirs.push(repoDir, stateDir);

    fs.writeFileSync(path.join(repoDir, "index.js"), "export const x = 1;\n");
    await commitFixture(repoDir);

    const git = new GitWorktreeManager(repoDir, "main", stateDir);
    const first = await git.prepareWorktree("KEY-1");
    // Reuse existing worktree directory
    const second = await git.prepareWorktree("KEY-1");
    expect(second.worktreeDir).toBe(first.worktreeDir);

    fs.writeFileSync(path.join(first.worktreeDir, "staged.js"), "placeholder");
    await runGit(first.worktreeDir, "add", "staged.js");
    fs.writeFileSync(path.join(first.worktreeDir, "new-file.js"), "line1\nline2\n");
    const diff = await git.inspectDiff(first.worktreeDir);
    expect(diff.changedFiles).toEqual(["staged.js", "new-file.js"]);
    expect(diff.added).toBeGreaterThanOrEqual(2);

    // Verify failing test command capture and secret env isolation
    const failTest = await git.runTests(first.worktreeDir, "node -e 'process.exit(1)'");
    expect(failTest.passed).toBe(false);

    const prevGemini = process.env.GEMINI_API_KEY;
    const prevSonar = process.env.SONAR_TOKEN;
    process.env.GEMINI_API_KEY = "unit-test-gemini-marker";
    process.env.SONAR_TOKEN = "unit-test-sonar-marker";
    try {
      const envProbe = await git.runTests(
        first.worktreeDir,
        "node -e 'console.log(JSON.stringify({g: process.env.GEMINI_API_KEY ?? null, s: process.env.SONAR_TOKEN ?? null, h: process.env.HOME, ci: process.env.CI}))'"
      );
      expect(envProbe.passed).toBe(true);
      const observed = JSON.parse(envProbe.output) as { g: string | null; s: string | null; h: string; ci: string };
      expect(observed.g).toBeNull();
      expect(observed.s).toBeNull();
      expect(observed.ci).toBe("true");
      expect(observed.h).not.toBe(os.homedir());
      expect(fs.existsSync(observed.h)).toBe(false);
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevSonar === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = prevSonar;
    }

    // Commit locally with createPr=true on a repo without remote (safe fallback)
    const reviewedTree = await git.stageCandidate(first.worktreeDir);
    expect(await git.reviewPatch(first.worktreeDir)).toContain("+line1");
    const publish = () => git.commitAndOpenPr({
      reviewedTree,
      worktreeDir: first.worktreeDir,
      branchName: first.branchName,
      commitMessage: "test commit",
      prTitle: "test pr",
      prBody: "body",
      createPr: true
    });
    const staged = path.join(first.worktreeDir, "staged.js");
    fs.writeFileSync(staged, "unreviewed");
    await git.stageCandidate(first.worktreeDir);
    await expect(publish()).rejects.toThrow("changed after verification");
    fs.writeFileSync(staged, "placeholder");
    await git.stageCandidate(first.worktreeDir);
    const prRes = await publish();
    expect(prRes.commitSha.length).toBeGreaterThan(6);
    expect(prRes.prUrl).toBeUndefined();

    // Cleanup without deleting branch, then re-attach existing branch, then delete branch
    await git.cleanupWorktree(first.worktreeDir, first.branchName, false);
    const third = await git.prepareWorktree("KEY-1");
    expect(fs.existsSync(third.worktreeDir)).toBe(true);
    await git.cleanupWorktree(third.worktreeDir, third.branchName, true);
    expect(fs.existsSync(third.worktreeDir)).toBe(false);
  });

  it("pushes only the reviewed commit to a local remote and reuses the PR on resume", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "shift-remote-"));
    tmpDirs.push(root);
    const repo = path.join(root, "repo");
    const remote = path.join(root, "remote.git");
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, "index.js"), "original");
    await commitFixture(repo);
    await runGit(root, "init", "--bare", remote);
    await runGit(repo, "remote", "add", "origin", remote);
    const git = new GitWorktreeManager(repo, "main", root);
    const tree = await git.prepareWorktree("review");
    fs.writeFileSync(path.join(tree.worktreeDir, "index.js"), "reviewed");
    const reviewedTree = await git.stageCandidate(tree.worktreeDir);
    fs.writeFileSync(path.join(tree.worktreeDir, "index.js"), "unreviewed");
    const url = "https://github.com/acme/demo/pull/9";
    fs.writeFileSync(path.join(root, "gh"), [
      "#!/bin/sh",
      'if [ "$2" = list ]; then',
      `  if [ -f .published ]; then echo '[{"url":"${url}"}]'; else echo "[]"; fi`,
      'else',
      '  touch .published',
      '  echo ' + url,
      'fi'
    ].join("\n"), { mode: 0o700 });
    vi.stubEnv("PATH", root + path.delimiter + process.env.PATH);
    const params = { ...tree, reviewedTree, commitMessage: "fix", prTitle: "test", prBody: "body", createPr: true };
    const first = await git.commitAndOpenPr(params);
    expect(first).toMatchObject({ prUrl: url, alreadyExisted: false });
    await runGit(remote, "diff", "--exit-code", reviewedTree, tree.branchName);
    const second = await git.commitAndOpenPr(params);
    expect(second).toMatchObject({ commitSha: first.commitSha, alreadyExisted: true, prUrl: url });
  });

  it("formats offline/hours/seconds Morning Report and handles empty backlog + abortableSleep", async () => {
    const controller = new AbortController();
    const sleepPromise = abortableSleep(5000, controller.signal);
    controller.abort();
    await sleepPromise;
    await abortableSleep(0);

    const state: ShiftState = {
      shiftId: "shift-hours",
      startedAt: "2026-12-18T00:00:00Z",
      updatedAt: "2026-12-18T06:15:30Z",
      endedAt: "2026-12-18T06:15:30Z",
      status: "completed",
      projectKey: "demo",
      targetRepoPath: "/tmp/demo",
      model: "echo",
      dryRun: true,
      issues: {},
      crashRecoveries: [],
      cyclesCompleted: 12,
      totalTirionInvocations: 0,
      totalTestsRun: 0
    };

    const report = generateMorningReport(state);
    expect(report.markdown).toContain("6h 15m 30s");
    expect(report.markdown).toContain("No completed actions");
    expect(report.markdown).toContain("No SonarQube Cloud snapshot");

    // Empty backlog shift run with echo model
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-empty-"));
    tmpDirs.push(root);
    const config = loadConfig({
      targetRepoPath: root,
      sonarProjectKey: "demo",
      model: "echo",
      runsDir: path.join(root, "runs"),
      stateDir: path.join(root, "state"),
      durationMinutes: 1,
      pollIntervalSeconds: 1,
      createPullRequests: false
    });

    const emptySnap: SonarSnapshot = {
      capturedAt: new Date().toISOString(),
      projectKey: "demo",
      qualityGateStatus: "OK",
      conditions: [],
      metrics: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0 },
      openIssueCount: 0
    };

    let retried = false;
    const res = await runNightShift(config, {
      shiftId: "shift-empty",
      maxCycles: 2,
      sonarClient: {
        fetchScan: async () => {
          if (!retried) { retried = true; throw new Error("temporary outage"); }
          return { snapshot: emptySnap, openIssues: [] };
        },
        healthCheck: async () => ({ ok: true, detail: "ok" })
      },
      sleepFn: async () => undefined
    });
    expect(res.state.scanFailures).toBe(1);
    expect(res.state.cyclesCompleted).toBe(2);
    expect(res.state.status).toBe("completed");
  });
});

it("fails a full outage without inventing a successful scan or clean backlog", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shift-outage-"));
  tmpDirs.push(root);
  const config = loadConfig({ targetRepoPath: root, sonarProjectKey: "demo", model: "echo",
    runsDir: root, stateDir: root, dryRun: true }, {});
  const { state, morningReportPath } = await runNightShift(config, {
    maxCycles: 1,
    sonarClient: {
      fetchScan: async () => { throw new Error("offline"); },
      healthCheck: async () => ({ ok: false, detail: "offline" })
    }
  });
  expect(state.status).toBe("failed");
  expect(state.scanFailures).toBe(2);
  expect(state.totalTirionInvocations).toBe(0);
  expect(fs.readFileSync(morningReportPath, "utf8")).toContain("No SonarQube scan succeeded");
});
