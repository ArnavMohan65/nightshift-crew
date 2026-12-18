import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { baseline, preflight } from "../src/runner/preflight.js";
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
