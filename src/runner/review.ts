import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { NightShiftConfig } from "../config.js";
import { buildMinimalTestEnv } from "../integrations/git-workspace.js";
import { createInspector } from "../integrations/pr-analysis.js";
import { SonarQubeClient } from "../integrations/sonarqube.js";
import { listOpenPrs } from "./preflight.js";

const run = promisify(execFile);
const identity = ["-c", "user.name=SonarShift", "-c", "user.email=review@localhost"];

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run("git", [...identity, ...args], { cwd, timeout: 60000 });
  return stdout.trim();
}

interface Head {
  sha: string;
  label: string;
  gate: string;
}

async function liveHeads(config: NightShiftConfig, signal?: AbortSignal): Promise<Head[]> {
  const sonar = new SonarQubeClient({ baseUrl: config.sonarBaseUrl, token: config.sonarToken });
  const inspect = createInspector(sonar, config.sonarProjectKey);
  const heads: Head[] = [];
  for (const pr of await listOpenPrs(config)) {
    signal?.throwIfAborted();
    if (pr.isCrossRepository || !pr.headRefName.startsWith("nightshift/sonar-")) continue;
    const item = { prUrl: pr.url, branchName: pr.headRefName, commitSha: pr.headRefOid };
    const check = await inspect(item).catch(() => undefined);
    heads.push({ label: "#" + pr.number, sha: pr.headRefOid, gate: check?.status ?? "unavailable" });
  }
  return heads;
}

async function localHeads(repo: string): Promise<Head[]> {
  const refs = await git(repo, "for-each-ref", "--format=%(objectname)", "refs/remotes/origin/nightshift/sonar-*");
  return refs.split("\n").filter(Boolean).map(sha => ({ label: sha.slice(0, 8), sha, gate: "unchecked" }));
}

async function mergeTree(repo: string, base: string, head: string) {
  try {
    const tree = await git(repo, "merge-tree", "--write-tree", "--name-only", "--no-messages", base, head);
    return { tree, paths: [] as string[] };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string };
    if (failure.code !== 1 || !failure.stdout) throw error;
    const paths = failure.stdout.trim().split("\n").slice(1);
    return { tree: undefined, paths };
  }
}

async function testSnapshot(repo: string, commit: string, command: string) {
  const cwd = path.join(path.dirname(repo), commit);
  await git(repo, "worktree", "add", "--detach", cwd, commit);
  try {
    await run("sh", ["-c", command], { cwd, timeout: 180000,
      env: buildMinimalTestEnv(cwd) });
    return "pass";
  } catch {
    return "fail";
  }
}

function reviewFlags(diff: string) {
  const changed = diff.split("\n").filter(line => line.startsWith("+") || line.startsWith("-")).join("\n");
  const flags = [];
  if (/fee|price|\brate\b|commission/i.test(changed) || /\b0\.\d+/.test(changed)) flags.push("confirm pricing rules");
  if (/createCipheriv|createDecipheriv/.test(changed)) flags.push("review encryption format and compatibility");
  if (changed.includes("createHash(")) flags.push("check digest compatibility");
  if (changed.includes("https://") && diff.split("\n").some(line => !line.startsWith("-") && line.includes("rejectUnauthorized: false"))) flags.push("TLS verification disabled");
  return flags;
}

async function assess(repo: string, base: string, head: Head, command?: string) {
  const range = base + "..." + head.sha;
  const files = (await git(repo, "diff", "--name-only", "--no-renames", range)).split("\n").filter(Boolean);
  const flags = reviewFlags(await git(repo, "diff", "--no-ext-diff", "--no-textconv", "-U12", range, "--", "src"));
  const { tree, paths } = await mergeTree(repo, base, head.sha);
  if (paths.length) flags.push("Base conflict in " + paths.join(", "));
  const commit = tree ? await git(repo, "commit-tree", tree, "-p", base, "-m", head.sha) : undefined;
  const tests = commit && command ? await testSnapshot(repo, commit, command) : "not run";
  const hold = !commit || tests === "fail";
  return { ...head, commit, files, flags, tests, hold, conflicts: [] as string[], overlaps: [] as string[] };
}

type Result = Awaited<ReturnType<typeof assess>>;

async function compare(repo: string, rows: Result[], signal?: AbortSignal) {
  const details: string[] = [];
  for (const [index, a] of rows.entries()) {
    for (const b of rows.slice(index + 1)) {
      signal?.throwIfAborted();
      if (!a.commit || !b.commit) continue;
      const files = a.files.filter(file => b.files.includes(file));
      const { tree, paths } = await mergeTree(repo, a.commit, b.commit);
      if (tree && !files.length) continue;
      const field = tree ? "overlaps" : "conflicts";
      if (!tree) details.push(`- ${a.label} and ${b.label} conflict in ${paths.join(", ")}`);
      a[field].push(b.label);
      b[field].push(a.label);
    }
  }
  return details;
}

type ReviewRow = Omit<Result, "commit" | "files"> & { clean: boolean };

export interface ReviewSnapshot {
  base: string;
  testKey: string;
  checkedAt: string;
  rows: ReviewRow[];
  details: string[];
  testsRun: number;
  reused: boolean;
}

export function needsHold(row: ReviewRow) {
  return row.hold || row.tests === "not run" || !["passed", "unchecked"].includes(row.gate);
}

function priority(row: ReviewRow) {
  if (needsHold(row)) return 0;
  if (row.flags.length) return 1;
  if (row.conflicts.length) return 2;
  return 3;
}

export function formatReview(snapshot: ReviewSnapshot, local = false) {
  const { base, rows, details } = snapshot;
  return [
    "# SonarShift PR review",
    "",
    "Base `" + base + "` · " + (local ? "Local origin refs only. PR status and gates unchecked." : "GitHub open PRs and head checks."),
    "Tests cover individual merges. Pairwise checks detect Git conflicts, not runtime compatibility.",
    "",
    "| Head | Merge with base | Tests | Gate | Conflicts | Other overlaps | Review |",
    "|---|---|---|---|---|---|---|",
    ...rows.slice().sort((a,b) => priority(a) - priority(b)).map(row => {
      const label = local ? row.label : row.label + " " + row.sha.slice(0, 8);
      const action = ["Hold", "Risk review", "Coordinate", "Review"][priority(row)];
      return `| ${label} | ${row.clean ? "clean" : "conflict"} | ${row.tests} | ${row.gate} | ${row.conflicts.join(", ") || "—"} | ${row.overlaps.join(", ") || "—"} | ${[action, ...row.flags].join(" · ")} |`;
    }),
    "",
    ...details,
    "",
    "Review flags are heuristics. Recheck the current head and base before merging."
  ].join("\n");
}

async function remoteBase(config: NightShiftConfig) {
  const ref = "refs/heads/" + config.targetBaseBranch;
  const { stdout } = await run("git", ["ls-remote", "--exit-code", "origin", ref],
    { cwd: config.targetRepoPath, timeout: 15000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const sha = stdout.split("\t")[0]!;
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid remote base");
  return sha;
}

export async function collectReview(config: NightShiftConfig, local: boolean, test: boolean,
  previous?: ReviewSnapshot, signal?: AbortSignal, trackRemote = false): Promise<ReviewSnapshot> {
  const base = trackRemote ? await remoteBase(config)
    : await git(config.targetRepoPath, "rev-parse", "--verify", "refs/heads/" + config.targetBaseBranch);
  const heads = local ? await localHeads(config.targetRepoPath) : await liveHeads(config, signal);
  const testKey = test ? createHash("sha256").update(config.targetTestCommand).digest("hex") : "off";
  const checkedAt = new Date().toISOString();
  const sameBase = previous?.base === base && previous.testKey === testKey;
  const cached = new Map((sameBase ? previous.rows : []).map(row => [row.label, row]));
  if (sameBase && cached.size === heads.length && heads.every(h => cached.get(h.label)?.sha === h.sha)) {
    const rows = heads.map(head => ({ ...cached.get(head.label)!, gate: head.gate }));
    return { ...previous, rows, checkedAt, testsRun: 0, reused: true };
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "shift-review-"));
  const repo = path.join(dir, "mirror.git");
  try {
    await git(dir, "clone", "--mirror", "--no-local", config.targetRepoPath, repo);
    if (trackRemote) {
      const remote = await git(config.targetRepoPath, "remote", "get-url", "origin");
      await git(repo, "fetch", "--no-tags", "--", remote, base, ...heads.map(head => head.sha));
    }
    const results: Result[] = [];
    let testsRun = 0;
    for (const head of heads) {
      signal?.throwIfAborted();
      const old = cached.get(head.label);
      const reuse = old?.sha === head.sha;
      const result = await assess(repo, base, head, test && !reuse ? config.targetTestCommand : undefined);
      if (reuse) {
        result.tests = old.tests;
        result.hold = old.hold;
      } else if (result.tests !== "not run") testsRun++;
      results.push(result);
    }
    const details = await compare(repo, results, signal);
    const rows = results.map(({ commit, files: _files, ...row }) => ({ ...row, clean: Boolean(commit) }));
    return { base, testKey, rows, details, checkedAt, testsRun, reused: false };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function reviewPrs(config: NightShiftConfig, local: boolean, test: boolean) {
  return formatReview(await collectReview(config, local, test), local);
}
