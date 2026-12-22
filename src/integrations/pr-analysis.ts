import type { CloudPullRequest, SonarQubePort } from "./sonarqube.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { IssueExecutionRecord, ShiftState } from "../types.js";
import type { ShiftStore } from "../persistence/shift-store.js";

export interface PrAnalysis {
  status: "pending" | "passed" | "failed" | "unavailable" | "changed" | "closed";
  reason?: string;
  source?: "GitHub" | "SonarCloud";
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

const SONAR_SLUGS = new Set(["sonarcloud", "sonarqubecloud"]);

function matches(check: Check, project: string, number: string, sha: string) {
  if (check.head_sha !== sha || !check.app?.slug || !SONAR_SLUGS.has(check.app.slug)) return false;
  const url = URL.parse(check.details_url);
  return url?.origin === "https://sonarcloud.io" && url.searchParams.get("id") === project &&
    url.searchParams.get("pullRequest") === number;
}

type PrHead = Pick<IssueExecutionRecord, "prUrl" | "commitSha" | "branchName">;

type Lookup = () => Promise<CloudPullRequest[]>;

// Share one lookup only within this poll. Never reuse gate results across revisions or cycles.
export function createInspector(sonar: Pick<SonarQubePort, "pullRequests">, project: string, api = github) {
  let cached: Promise<CloudPullRequest[]> | undefined;
  const list = sonar.pullRequests?.bind(sonar);
  const lookup = list ? () => cached ??= list(project) : undefined;
  return (item: PrHead) => inspectPr(item, project, api, lookup);
}

type GateResult = Pick<PrAnalysis, "status" | "reason" | "source" | "details">;

async function cloudGate(item: PrHead, number: string, base: string, lookup?: Lookup): Promise<GateResult> {
  const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });
  if (!lookup) return unavailable("No matching GitHub check");
  const rows = await lookup().catch(() => undefined);
  if (!rows) return unavailable("SonarCloud PR list inaccessible");
  const matches = rows.filter(row => String(row.key) === number);
  if (matches.length !== 1) return unavailable("No unique SonarCloud analysis for PR");
  const row = matches[0]!;
  if (!base || row.base !== base || row.branch !== item.branchName || row.url !== item.prUrl) {
    return unavailable("SonarCloud PR identity mismatch");
  }
  if (!row.commit?.sha) return unavailable("SonarCloud omitted commit SHA");
  if (row.commit.sha !== item.commitSha) return unavailable("SonarCloud analysis is for a different commit");
  const gate = row.status?.qualityGateStatus;
  if (gate !== "OK" && gate !== "ERROR") return unavailable("No decisive Quality Gate");
  return { status: gate === "OK" ? "passed" : "failed", source: "SonarCloud", details: row.url };
}

export async function inspectPr(item: PrHead, project: string, api = github, lookup?: Lookup): Promise<PrAnalysis> {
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
  if (data.total_count > 100 || checks.length > 1) {
    return { ...stamp, status: "unavailable", reason: "Ambiguous or incomplete GitHub check list" };
  }
  const fallback = checks.length ? undefined : await cloudGate(item, number, pr.base?.ref, lookup);
  if (fallback?.status === "unavailable") return { ...stamp, ...fallback };
  const current = await api(endpoint);
  if (current.head.sha !== sha || current.head.ref !== item.branchName || current.base?.ref !== pr.base?.ref || current.state !== "open") return { ...stamp, status: "changed" };
  if (fallback) return { ...stamp, ...fallback };
  const check = checks[0]!;
  const result = { ...stamp, source: "GitHub" as const, details: check.details_url };
  if (["queued", "in_progress", "waiting", "pending", "requested"].includes(check.status)) {
    return { ...result, status: "pending" };
  }
  if (check.status !== "completed") return { ...result, status: "unavailable" };
  if (check.conclusion === "success") return { ...result, status: "passed" };
  return { ...result, status: check.conclusion === "failure" ? "failed" : "unavailable" };
}

export async function refreshChecks(state: ShiftState, store: ShiftStore,
  inspect: (item: IssueExecutionRecord, project: string) => Promise<PrAnalysis> = inspectPr, findings?: (project: string, number: string) => Promise<string[]>) {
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
