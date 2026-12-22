import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { NightShiftConfig } from "../config.js";
import { filterAllowedIssues, sanitizeBranchSegment } from "../guardrails/policy.js";
import { buildMinimalTestEnv, GitWorktreeManager } from "../integrations/git-workspace.js";
import { createInspector, inspectPr } from "../integrations/pr-analysis.js";
import { SonarQubeClient } from "../integrations/sonarqube.js";

const run = promisify(execFile);

export async function baseline(config: NightShiftConfig) {
  const cwd = config.targetRepoPath;
  const ref = "refs/heads/" + config.targetBaseBranch;
  const { stdout } = await run("git", ["rev-parse", "--verify", ref], { cwd });
  const sha = stdout.trim();
  const dir = await mkdtemp(path.join(os.tmpdir(), "shift-baseline-"));
  const checkout = path.join(dir, "checkout");
  try {
    await run("git", ["worktree", "add", "--detach", checkout, sha], { cwd });
    try {
      await run("sh", ["-c", config.targetTestCommand], {
        cwd: checkout, timeout: 180000,
        env: buildMinimalTestEnv(dir)
      });
      return sha;
    } finally {
      await run("git", ["worktree", "remove", "--force", checkout], { cwd });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function github(config: NightShiftConfig) {
  const cwd = config.targetRepoPath;
  const ref = "refs/heads/" + config.targetBaseBranch;
  const opts = { cwd, timeout: 15000 };
  const [remote, local, repo] = await Promise.all([
    run("git", ["ls-remote", "--exit-code", "origin", ref], {
      ...opts, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }
    }),
    run("git", ["rev-parse", "--verify", ref], opts),
    run("gh", ["repo", "view", "--json", "viewerPermission", "--jq", ".viewerPermission"], opts)
  ]);
  return remote.stdout.split("\t")[0] === local.stdout.trim() &&
    ["WRITE", "MAINTAIN", "ADMIN"].includes(repo.stdout.trim());
}

interface OpenPr {
  number: number;
  url: string;
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
}

export async function listOpenPrs(config: NightShiftConfig): Promise<OpenPr[]> {
  const { stdout } = await run("gh", [
    "pr", "list", "--state", "open", "--base", config.targetBaseBranch, "--limit", "100",
    "--json", "number,url,headRefName,headRefOid,isCrossRepository"
  ], { cwd: config.targetRepoPath, timeout: 15000 });
  return JSON.parse(stdout);
}

export async function auditBranches(config: NightShiftConfig, branches: Set<string>,
  list = listOpenPrs, inspect = inspectPr) {
  const prs = await list(config).catch(() => undefined);
  if (!prs) return "GitHub PR lookup unavailable. Existing branches remain protected.";
  const matched = prs.filter(pr => !pr.isCrossRepository && branches.has(pr.headRefName));
  const lines = [];
  for (const pr of matched.slice(0, 20)) {
    const head = { prUrl: pr.url, commitSha: pr.headRefOid, branchName: pr.headRefName };
    const check = await inspect(head, config.sonarProjectKey).catch(() => undefined);
    const note = check?.reason ?? check?.source ?? (check ? "" : "GitHub API unavailable");
    lines.push(`  #${pr.number} ${pr.headRefOid.slice(0, 8)} ${check?.status ?? "unavailable"} ${note}`.trimEnd());
  }
  const covered = new Set(matched.map(pr => pr.headRefName));
  const unmatched = [...branches].filter(branch => !covered.has(branch));
  return [
    matched.length + " matching open PRs (first 100 open PRs searched, up to 20 checks shown)",
    ...lines,
    ...unmatched.slice(0, 10).map(branch => "  No matching open PR found for " + branch)
  ].join("\n");
}

async function backlog(config: NightShiftConfig) {
  const client = new SonarQubeClient({ baseUrl: config.sonarBaseUrl, token: config.sonarToken,
    organization: config.sonarOrganization });
  const git = new GitWorktreeManager(config.targetRepoPath, config.targetBaseBranch, config.stateDir);
  const { snapshot, openIssues } = await client.fetchScan(config.sonarProjectKey, config.targetBaseBranch);
  const scopedIssues = filterAllowedIssues(openIssues, config.issueKeys);
  let branches: Set<string>;
  try {
    branches = await git.existingBranches();
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Could not list remote branches; no new work selected.";
    return { ok: false, detail };
  }
  const names = scopedIssues.map(issue => "nightshift/sonar-" + sanitizeBranchSegment(issue.key));
  const blocked = names.filter(name => branches.has(name));
  const count = names.length - blocked.length;
  const detail = [
    count + " eligible of " + names.length + " open, " + blocked.length + " deferred by existing branches",
    "hotspots " + (snapshot.hotspotsUnavailable ? "unavailable" : "checked")
  ].join(", ");
  if (count > 0) return { ok: !snapshot.hotspotsUnavailable, detail };
  const prs = await listOpenPrs(config).catch(() => undefined);
  if (!prs) return { ok: false, detail: detail + "\nGitHub PR lookup unavailable. Existing branches remain protected." };
  const matching = prs.filter(pr => !pr.isCrossRepository && pr.headRefName.startsWith("nightshift/sonar-"));
  const canReview = config.idleReview !== "off" && matching.length > 0;
  const targets = canReview ? matching.map(pr => pr.headRefName) : blocked;
  const audit = await auditBranches(config, new Set(targets),
    async () => prs,
    createInspector(client, config.sonarProjectKey));
  return { ok: canReview && !snapshot.hotspotsUnavailable,
    detail: detail + (canReview ? ". PR review available, no new fixes queued." : "") + "\n" + audit };
}

async function model(config: NightShiftConfig) {
  if (!config.model.startsWith("gemini:") || !config.geminiApiKey) return false;
  await lookup("generativelanguage.googleapis.com");
  return true;
}

const probes = { baseline, github, backlog, model,
  tirion: async (config: NightShiftConfig) => {
    await run(config.tirionBin, ["--version"], { timeout: 10000 });
    return true;
  }
};

export async function preflight(config: NightShiftConfig, checks = probes) {
  const tasks = [
    ["Target tests on " + config.targetBaseBranch, async () => ({ ok: true, detail: (await checks.baseline(config)).slice(0, 12) })],
    ["GitHub write access and matching origin branch", () => checks.github(config)],
    ["SonarQube backlog", () => checks.backlog(config)],
    ["Gemini key configured and DNS reachable", () => checks.model(config)],
    ["Tirion executable", () => checks.tirion(config)]
  ] as const;
  return Promise.all(tasks.map(async ([name, probe]) => {
    try {
      const result = await probe();
      return { name, ...(typeof result === "boolean" ? { ok: result } : result) };
    } catch {
      return { name, ok: false };
    }
  }));
}
