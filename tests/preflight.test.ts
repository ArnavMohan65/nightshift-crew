import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { auditBranches, baseline, preflight } from "../src/runner/preflight.js";
import { commitFixture, runGit } from "./git-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("checks the committed base independently of local edits and rejects a failing baseline", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "preflight-repo-"));
  try {
    const file = path.join(dir, "test.js");
    await writeFile(file, "process.exit(0)");
    await commitFixture(dir);
    await writeFile(file, "process.exit(1)");
    const config = loadConfig({ targetRepoPath: dir, stateDir: path.join(dir, "state"), tirionBin: "node",
      sonarProjectKey: "fixture" }, { TARGET_TEST_COMMAND: "node test.js" });
    await runGit(dir, "remote", "add", "origin", dir);
    await writeFile(path.join(dir, "gh"), "#!/bin/sh\necho WRITE\n", { mode: 0o700 });
    vi.stubEnv("PATH", dir + path.delimiter + process.env.PATH);
    vi.stubGlobal("fetch", async (url: URL) => {
      if (url.pathname.includes("issues")) return Response.json({ issues: [{ key: "A", component: "fixture:a.js" }] });
      if (url.pathname.includes("hotspots")) return Response.json({ hotspots: [] });
      return Response.json({});
    });
    const results = await preflight(config);
    expect(results.map(result => result.ok)).toEqual([true, true, true, false, true]);
    await runGit(dir, "branch", "nightshift/sonar-a");
    const blocked = await preflight(config);
    expect(blocked[2]).toMatchObject({ ok: false, detail: expect.stringContaining("0 eligible of 1 open, 1 deferred") });
    expect(blocked[2]).toMatchObject({ detail: expect.stringContaining("PR lookup unavailable") });
    const existing = [{ number: 1, headRefName: "nightshift/sonar-a", headRefOid: "a".repeat(40),
      url: "https://github.com/demo/test/pull/1", isCrossRepository: false }];
    await writeFile(path.join(dir, "gh"), `#!/bin/sh
if [ "$1" = pr ]; then echo '${JSON.stringify(existing)}'; else echo WRITE; fi
`);
    expect((await preflight(config))[2]?.ok).toBe(false);
    const ready = await preflight({ ...config, idleReview: "test" });
    expect(ready[2]).toMatchObject({ ok: true, detail: expect.stringContaining("PR review available") });
    await runGit(dir, "commit", "-am", "break baseline");
    await expect(baseline(config)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("reports all blockers without printing subprocess errors or credentials", async () => {
  const fail = async (): Promise<never> => { throw new Error("private-data"); };
  const results = await preflight(loadConfig({}, {}), {
    baseline: fail, github: fail, backlog: fail, model: fail, tirion: fail
  });
  expect(results.filter(check => !check.ok)).toHaveLength(5);
  expect(JSON.stringify(results)).not.toContain("private-data");
});

it("audits current PR heads without treating forks or missing PRs as eligible work", async () => {
  const config = loadConfig({ sonarProjectKey: "demo" }, {});
  const head = { number: 3, headRefName: "nightshift/sonar-a", headRefOid: "a".repeat(40),
    url: "https://github.com/acme/demo/pull/3", isCrossRepository: false };
  const list = async () => [head, { ...head, headRefName: "nightshift/sonar-b", isCrossRepository: true }];
  const inspect = vi.fn().mockResolvedValue({ status: "passed" });
  const result = await auditBranches(config, new Set(["nightshift/sonar-a", "nightshift/sonar-b"]), list, inspect);
  expect(inspect).toHaveBeenCalledExactlyOnceWith({
    prUrl: head.url, commitSha: head.headRefOid, branchName: head.headRefName
  }, "demo");
  expect(result).toContain("#3 aaaaaaaa passed");
  expect(result).toContain("No matching open PR found for nightshift/sonar-b");
});

it("scopes preflight backlog strictly to configured issueKeys allowlist", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "preflight-allowlist-"));
  try {
    await writeFile(path.join(dir, "test.js"), "process.exit(0)");
    await commitFixture(dir);
    await runGit(dir, "remote", "add", "origin", dir);
    vi.stubGlobal("fetch", async (url: URL) => {
      if (url.pathname.includes("issues")) {
        return Response.json({
          issues: [
            { key: "ALLOW-1", component: "fixture:a.js" },
            { key: "SKIP-2", component: "fixture:b.js" }
          ]
        });
      }
      if (url.pathname.includes("hotspots")) return Response.json({ hotspots: [] });
      return Response.json({});
    });
    const base = loadConfig({
      targetRepoPath: dir,
      stateDir: path.join(dir, "state"),
      tirionBin: "node",
      sonarProjectKey: "fixture",
      issueKeys: ["ALLOW-1"]
    }, { TARGET_TEST_COMMAND: "node test.js" });
    const scoped = await preflight(base);
    expect(scoped[2]).toMatchObject({
      ok: true,
      detail: expect.stringContaining("1 eligible of 1 open, 0 deferred")
    });

    const empty = await preflight({ ...base, issueKeys: ["MISSING-9"] });
    expect(empty[2]).toMatchObject({
      ok: false,
      detail: expect.stringContaining("0 eligible of 0 open")
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
