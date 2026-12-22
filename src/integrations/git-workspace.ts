import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sanitizeBranchSegment } from "../guardrails/policy.js";

const execFileAsync = promisify(execFile);

export function buildMinimalTestEnv(
  homeDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return {
    PATH: baseEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: homeDir,
    TMPDIR: homeDir,
    CI: "true",
    NODE_ENV: "test"
  };
}

export interface DiffStats {
  changedFiles: string[];
  added: number;
  deleted: number;
  diffPreview: string;
}

export interface PullRequestResult {
  branchName: string;
  commitSha: string;
  prUrl?: string;
  alreadyExisted: boolean;
}

export interface GitWorkspacePort {
  prepareWorktree(issueKey: string): Promise<{ worktreeDir: string; branchName: string }>;
  existingBranches(): Promise<Set<string>>;
  canRetry(branch: string, sha: string): Promise<boolean>;
  stageCandidate(worktreeDir: string): Promise<string>;
  reviewPatch(worktreeDir: string): Promise<string>;
  inspectDiff(worktreeDir: string): Promise<DiffStats>;
  runTests(worktreeDir: string, testCommand: string): Promise<{ passed: boolean; output: string }>;
  commitAndOpenPr(params: {
    worktreeDir: string;
    branchName: string;
    reviewedTree: string;
    commitMessage: string;
    prTitle: string;
    prBody: string;
    createPr: boolean;
  }): Promise<PullRequestResult>;
  cleanupWorktree(worktreeDir: string, branchName: string, deleteBranch: boolean): Promise<void>;
}

async function execGit(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    maxBuffer: 10 * 1024 * 1024
  });
  return stdout.trim();
}

export function parseNumstat(raw: string): { changedFiles: string[]; added: number; deleted: number } {
  const changedFiles: string[] = [];
  let added = 0;
  let deleted = 0;

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const parts = trimmed.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const [addStr, delStr, filePath] = parts;
    if (!filePath) {
      continue;
    }
    changedFiles.push(filePath);
    const parsedAdd = Number(addStr);
    const parsedDel = Number(delStr);
    if (Number.isFinite(parsedAdd)) {
      added += parsedAdd;
    }
    if (Number.isFinite(parsedDel)) {
      deleted += parsedDel;
    }
  }

  return { changedFiles, added, deleted };
}

export class GitWorktreeManager implements GitWorkspacePort {
  private readonly repoPath: string;
  private readonly baseBranch: string;
  private readonly worktreesRoot: string;

  constructor(repoPath: string, baseBranch: string, stateDir: string) {
    this.repoPath = repoPath;
    this.baseBranch = baseBranch;
    this.worktreesRoot = path.join(stateDir, "worktrees");
    fs.mkdirSync(this.worktreesRoot, { recursive: true });
  }

  async prepareWorktree(issueKey: string): Promise<{ worktreeDir: string; branchName: string }> {
    const segment = sanitizeBranchSegment(issueKey);
    const branchName = `nightshift/sonar-${segment}`;
    const worktreeDir = path.join(this.worktreesRoot, segment);

    if (fs.existsSync(worktreeDir)) {
      const active = await execGit(["branch", "--show-current"], worktreeDir);
      const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
      if (active !== branchName || await execGit(common, worktreeDir) !== await execGit(common, this.repoPath)) {
        throw new Error("Existing worktree does not belong to this branch and repository.");
      }
      return { worktreeDir, branchName };
    }

    const branchExists = await execGit(["branch", "--list", branchName], this.repoPath);
    if (branchExists.length > 0) {
      await execGit(["worktree", "add", worktreeDir, branchName], this.repoPath);
    } else {
      await execGit(["worktree", "add", "-b", branchName, worktreeDir, this.baseBranch], this.repoPath);
    }

    return { worktreeDir, branchName };
  }

  async existingBranches(): Promise<Set<string>> {
    const rawLocal = await execGit(
      ["for-each-ref", "--format=%(refname:short)", "refs/heads/nightshift", "refs/remotes/origin/nightshift"],
      this.repoPath
    );
    const branches = new Set(
      rawLocal.split("\n").map(name => name.replace(/^origin\//, "")).filter(name => name.length > 0)
    );

    const remotesRaw = await execGit(["remote"], this.repoPath);
    if (!remotesRaw.split("\n").map(r => r.trim()).includes("origin")) {
      return branches;
    }

    const remoteBranches = await this.liveRemoteBranches();
    for (const name of remoteBranches) {
      branches.add(name);
    }
    return branches;
  }

  private async liveRemoteBranches(): Promise<string[]> {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["ls-remote", "--heads", "origin", "refs/heads/nightshift/*"],
        { cwd: this.repoPath, timeout: 15000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }
      );
      const branches: string[] = [];
      for (const line of stdout.split("\n")) {
        const ref = line.trim().split("\t")[1];
        if (ref) {
          const name = ref.replace(/^refs\/heads\//, "");
          if (name.length > 0) {
            branches.push(name);
          }
        }
      }
      return branches;
    } catch {
      throw new Error("Could not list remote branches; no new work selected.");
    }
  }

  async canRetry(branch: string, sha: string): Promise<boolean> {
    if (!branch.startsWith("nightshift/sonar-")) return false;
    const local = await execGit(["rev-parse", "--verify", "refs/heads/" + branch], this.repoPath).catch(() => "");
    return local === sha;
  }

  async stageCandidate(worktreeDir: string): Promise<string> {
    await execGit(["add", "-A"], worktreeDir);
    return execGit(["write-tree"], worktreeDir);
  }

  async reviewPatch(worktreeDir: string): Promise<string> {
    const base = await execGit(["merge-base", this.baseBranch, "HEAD"], worktreeDir);
    return execGit(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=2", base], worktreeDir);
  }

  async inspectDiff(worktreeDir: string): Promise<DiffStats> {
    const base = await execGit(["merge-base", this.baseBranch, "HEAD"], worktreeDir);
    const trackedNumstat = await execGit(["diff", "--no-renames", "--numstat", base], worktreeDir);
    const parsed = parseNumstat(trackedNumstat);
    const pending = await execGit(["status", "--porcelain"], worktreeDir);
    if (!pending) return { changedFiles: [], added: 0, deleted: 0, diffPreview: "" };

    const untrackedRaw = await execGit(
      ["ls-files", "--others", "--exclude-standard"],
      worktreeDir
    );
    const untrackedFiles = untrackedRaw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    let extraAdded = 0;
    for (const file of untrackedFiles) {
      if (!parsed.changedFiles.includes(file)) {
        parsed.changedFiles.push(file);
        const fullPath = path.join(worktreeDir, file);
        if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          extraAdded += fs.readFileSync(fullPath, "utf8").split("\n").length;
        }
      }
    }

    const diffPreview = (await execGit(["diff", "--no-renames", "--stat", base], worktreeDir)).slice(0, 1500);
    return {
      changedFiles: parsed.changedFiles,
      added: parsed.added + extraAdded,
      deleted: parsed.deleted,
      diffPreview
    };
  }

  async runTests(
    worktreeDir: string,
    testCommand: string
  ): Promise<{ passed: boolean; output: string }> {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-test-"));
    try {
      const { stdout, stderr } = await execFileAsync("sh", ["-c", testCommand], {
        cwd: worktreeDir,
        timeout: 180_000,
        maxBuffer: 10 * 1024 * 1024,
        env: buildMinimalTestEnv(tempHome)
      });
      return {
        passed: true,
        output: `${stdout}\n${stderr}`.trim().slice(-2000)
      };
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string };
      const combined = `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err.message ?? ""}`.trim();
      return {
        passed: false,
        output: combined.slice(-2000)
      };
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  }

  async commitAndOpenPr(params: {
    worktreeDir: string;
    branchName: string;
    reviewedTree: string;
    commitMessage: string;
    prTitle: string;
    prBody: string;
    createPr: boolean;
  }): Promise<PullRequestResult> {
    const branch = await execGit(["branch", "--show-current"], params.worktreeDir);
    if (branch !== params.branchName || !branch.startsWith("nightshift/sonar-") || branch === this.baseBranch) {
      throw new Error("Refusing to publish from an unexpected branch.");
    }
    const tree = await execGit(["write-tree"], params.worktreeDir);
    if (tree !== params.reviewedTree) throw new Error("Staged patch changed after verification.");
    const headTree = await execGit(["rev-parse", "HEAD^{tree}"], params.worktreeDir);
    if (headTree !== tree) {
      await execGit(["commit", "-m", params.commitMessage], params.worktreeDir);
    }

    const commitSha = await execGit(["rev-parse", "HEAD"], params.worktreeDir);
    if (await execGit(["rev-parse", commitSha + "^{tree}"], params.worktreeDir) !== tree) {
      throw new Error("Commit differs from the reviewed patch.");
    }
    const remotes = params.createPr ? await execGit(["remote"], params.worktreeDir) : "";
    if (!remotes.split("\n").includes("origin")) {
      return {
        branchName: params.branchName,
        commitSha,
        alreadyExisted: false
      };
    }

    await execGit(["push", "origin", commitSha + ":refs/heads/" + params.branchName], params.worktreeDir);

    const existingPr = await this.findExistingPrUrl(params.worktreeDir, params.branchName);
    if (existingPr) {
      await execFileAsync("gh", ["pr", "ready", existingPr, "--undo"], { cwd: params.worktreeDir });
      return {
        branchName: params.branchName,
        commitSha,
        prUrl: existingPr,
        alreadyExisted: true
      };
    }

    const { stdout } = await execFileAsync(
      "gh",
      [
        "pr",
        "create",
        "--draft",
        "--base",
        this.baseBranch,
        "--head",
        params.branchName,
        "--title",
        params.prTitle,
        "--body",
        params.prBody
      ],
      { cwd: params.worktreeDir }
    );

    return {
      branchName: params.branchName,
      commitSha,
      prUrl: stdout.trim(),
      alreadyExisted: false
    };
  }

  private async findExistingPrUrl(
    worktreeDir: string,
    branchName: string
  ): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync(
        "gh",
        ["pr", "list", "--head", branchName, "--json", "url", "--limit", "1"],
        { cwd: worktreeDir }
      );
      const parsed = JSON.parse(stdout) as Array<{ url?: string }>;
      return parsed[0]?.url;
    } catch {
      return undefined;
    }
  }

  async cleanupWorktree(
    worktreeDir: string,
    branchName: string,
    deleteBranch: boolean
  ): Promise<void> {
    if (fs.existsSync(worktreeDir)) {
      await execGit(["worktree", "remove", "--force", worktreeDir], this.repoPath);
    }
    if (deleteBranch) {
      await execGit(["branch", "-D", branchName], this.repoPath).catch(() => undefined);
    }
  }
}
