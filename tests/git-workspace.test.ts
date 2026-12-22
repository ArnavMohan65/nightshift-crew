import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitWorktreeManager } from "../src/integrations/git-workspace.js";
import { commitFixture, runGit } from "./git-fixture.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitWorktreeManager.existingBranches", () => {
  it("returns a branch pushed to the bare origin by a second clone, with no fetch in the first clone", async () => {
    const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-bare-"));
    tmpDirs.push(bareDir);
    await runGit(bareDir, "init", "--bare", "-b", "main");

    const clone1Dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-clone1-"));
    tmpDirs.push(clone1Dir);
    fs.writeFileSync(path.join(clone1Dir, "README.md"), "# target\n");
    await commitFixture(clone1Dir);
    await runGit(clone1Dir, "remote", "add", "origin", bareDir);
    await runGit(clone1Dir, "push", "-u", "origin", "main");

    const clone2Dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-clone2-"));
    tmpDirs.push(clone2Dir);
    await runGit(clone2Dir, "clone", bareDir, ".");
    await runGit(clone2Dir, "config", "user.email", "test@example.com");
    await runGit(clone2Dir, "config", "user.name", "Test");
    await runGit(clone2Dir, "checkout", "-b", "nightshift/sonar-remote-issue");
    fs.writeFileSync(path.join(clone2Dir, "file.txt"), "hello");
    await runGit(clone2Dir, "add", "-A");
    await runGit(clone2Dir, "commit", "-m", "remote branch commit");
    await runGit(clone2Dir, "push", "origin", "nightshift/sonar-remote-issue");

    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-state-"));
    tmpDirs.push(stateDir);

    const manager = new GitWorktreeManager(clone1Dir, "main", stateDir);
    const branches = await manager.existingBranches();

    expect(branches.has("nightshift/sonar-remote-issue")).toBe(true);
    expect(branches.has("")).toBe(false);
  });

  it("returns only local branches when there is no origin remote", async () => {
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-local-"));
    tmpDirs.push(localDir);
    fs.writeFileSync(path.join(localDir, "README.md"), "# target\n");
    await commitFixture(localDir);
    await runGit(localDir, "branch", "nightshift/sonar-local-issue");

    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-state-"));
    tmpDirs.push(stateDir);

    const manager = new GitWorktreeManager(localDir, "main", stateDir);
    const branches = await manager.existingBranches();

    expect(branches.has("nightshift/sonar-local-issue")).toBe(true);
    expect(branches.has("")).toBe(false);
  });

  it("throws the exact message and does not contain the missing path when origin points to a missing path", async () => {
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-missing-origin-"));
    tmpDirs.push(localDir);
    fs.writeFileSync(path.join(localDir, "README.md"), "# target\n");
    await commitFixture(localDir);
    const missingPath = path.join(os.tmpdir(), "nonexistent-git-path-repo.git");
    await runGit(localDir, "remote", "add", "origin", missingPath);

    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-state-"));
    tmpDirs.push(stateDir);

    const manager = new GitWorktreeManager(localDir, "main", stateDir);

    let error: Error | undefined;
    try {
      await manager.existingBranches();
    } catch (err) {
      error = err as Error;
    }

    expect(error).toBeDefined();
    expect(error?.message).toBe("Could not list remote branches; no new work selected.");
    expect(error?.message).not.toContain(missingPath);
    expect(error?.message).not.toContain("nonexistent");
  });
});
