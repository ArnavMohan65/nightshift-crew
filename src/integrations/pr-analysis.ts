import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { IssueExecutionRecord, ShiftState } from "../types.js";
import type { ShiftStore } from "../persistence/shift-store.js";

export interface PrAnalysis {
  status: "pending" | "passed" | "failed" | "unavailable" | "changed" | "closed";
  checkedAt: string;
  sha: string;
  details?: string;
  findings?: string[];
}

const run = promisify(execFile);
async function github(endpoint: string) {
  const { stdout } = await run("gh", ["api", endpoint], { timeout: 15000 });
  return JSON.parse(stdout);
}

interface Check {
  head_sha: string;
  app: { slug: string };
  details_url: string;
  status: string;
  conclusion: string;
}

function matches(check: Check, project: string, number: string, sha: string) {
  if (check.head_sha !== sha || check.app?.slug !== "sonarcloud") return false;
  const url = URL.parse(check.details_url);
  return url?.origin === "https://sonarcloud.io" && url.searchParams.get("id") === project &&
    url.searchParams.get("pullRequest") === number;
}

type PrHead = Pick<IssueExecutionRecord, "prUrl" | "commitSha" | "branchName">;

export async function inspectPr(item: PrHead, project: string, api = github): Promise<PrAnalysis> {
  const sha = item.commitSha ?? "";
  const stamp = { sha, checkedAt: new Date().toISOString() };
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(item.prUrl ?? "");
  if (!match || !/^[a-f0-9]{40}$/.test(sha)) return { ...stamp, status: "unavailable" };
  const repo = "repos/" + match[1];
  const number = match[2]!;
  const endpoint = repo + "/pulls/" + number;
  const pr = await api(endpoint);
  if (pr.state !== "open") return { ...stamp, status: "closed" };
  if (pr.head.sha !== sha || pr.head.ref !== item.branchName) return { ...stamp, status: "changed" };
  const data = await api(repo + "/commits/" + sha + "/check-runs?filter=latest&per_page=100");
  const checks: Check[] = data.check_runs.filter((c: Check) => matches(c, project, number, sha));
  if (!checks.length) return { ...stamp, status: "pending" };
  if (data.total_count > 100 || checks.length !== 1) return { ...stamp, status: "unavailable" };
  const check = checks[0]!;
  const current = await api(endpoint);
  if (current.head.sha !== sha || current.head.ref !== item.branchName || current.state !== "open") return { ...stamp, status: "changed" };
  const result = { ...stamp, details: check.details_url };
  if (check.status !== "completed") return { ...result, status: "pending" };
  if (check.conclusion === "success") return { ...result, status: "passed" };
  return { ...result, status: check.conclusion === "failure" ? "failed" : "unavailable" };
}

export async function refreshChecks(state: ShiftState, store: ShiftStore,
  inspect = inspectPr, findings?: (project: string, number: string) => Promise<string[]>) {
  for (const item of Object.values(state.issues)) {
    if (!item.prUrl || item.status !== "pr_opened") continue;
    const previous = item.analysis?.status;
    try {
      item.analysis = await inspect(item, state.projectKey);
      if (findings && item.analysis.details) {
        item.analysis.findings = await findings(state.projectKey, item.prUrl.split("/").at(-1)!).catch(() => undefined);
      }
    } catch {
      item.analysis = { status: "unavailable", sha: item.commitSha ?? "", checkedAt: new Date().toISOString() };
    }
    if (previous !== item.analysis.status) {
      store.log("INFO", "pr_analysis", "SonarQube PR check: " + item.analysis.status,
        { sha: item.analysis.sha, status: item.analysis.status }, { issueKey: item.issueKey });
    }
    store.saveState(state);
  }
}
