import { expect, it, vi } from "vitest";
import { createInspector, inspectPr, refreshChecks } from "../src/integrations/pr-analysis.js";
import type { IssueExecutionRecord, ShiftState } from "../src/types.js";
import type { ShiftStore } from "../src/persistence/shift-store.js";

const sha = "a".repeat(40);
const item = { issueKey: "x", status: "pr_opened", branchName: "fix", commitSha: sha,
  prUrl: "https://github.com/acme/demo/pull/4" } as IssueExecutionRecord;
const pr = { base: { ref: "main" }, state: "open", head: { ref: "fix", sha } };
const check = { app: { slug: "sonarcloud" }, head_sha: sha, status: "completed",
  conclusion: "success", details_url: "https://sonarcloud.io/dashboard?id=demo&pullRequest=4" };

it.each([
  [{ app: { slug: "sonarcloud" } }, "passed"],
  [{ app: { slug: "sonarcloud" }, conclusion: "failure" }, "failed"],
  [{ app: { slug: "sonarcloud" }, status: "queued" }, "pending"],
  [{ app: { slug: "sonarqubecloud" } }, "passed"],
  [{ app: { slug: "sonarqubecloud" }, conclusion: "failure" }, "failed"],
  [{ app: { slug: "sonarqubecloud" }, status: "queued" }, "pending"],
  [{ conclusion: "neutral" }, "unavailable"],
  [{ head_sha: "old" }, "unavailable"],
  [{ app: { slug: "other" } }, "unavailable"],
  [{ app: { slug: "sonarqubecloud-fake" } }, "unavailable"],
  [{ app: { slug: "SonarQubeCloud" } }, "unavailable"],
  [{ details_url: "https://example.org" }, "unavailable"]
])("checks Sonar identity and revision %j", async (delta, expected) => {
  const api = vi.fn().mockResolvedValueOnce(pr).mockResolvedValueOnce({ check_runs: [{ ...check, ...delta }] }).mockResolvedValueOnce(pr);
  expect((await inspectPr(item, "demo", api)).status).toBe(expected);
});

it("uses matching sonarqubecloud check without calling cloud fallback", async () => {
  const sqCheck = { ...check, app: { slug: "sonarqubecloud" } };
  const api = vi.fn().mockResolvedValueOnce(pr).mockResolvedValueOnce({ check_runs: [sqCheck] }).mockResolvedValueOnce(pr);
  const lookup = vi.fn();
  const res = await inspectPr(item, "demo", api, lookup);
  expect(res.status).toBe("passed");
  expect(res.source).toBe("GitHub");
  expect(lookup).not.toHaveBeenCalled();
});

it("returns unavailable when both sonarcloud and sonarqubecloud report matching checks", async () => {
  const check1 = { ...check, app: { slug: "sonarcloud" } };
  const check2 = { ...check, app: { slug: "sonarqubecloud" } };
  const api = vi.fn().mockResolvedValueOnce(pr).mockResolvedValueOnce({ check_runs: [check1, check2] });
  const res = await inspectPr(item, "demo", api);
  expect(res.status).toBe("unavailable");
  expect(res.reason).toBe("Ambiguous or incomplete GitHub check list");
});
it("rejects a changed head during verification", async () => {
  const api = vi.fn().mockResolvedValueOnce(pr).mockResolvedValueOnce({ check_runs: [check] }).mockResolvedValueOnce({ head: { sha: "changed" } });
  expect((await inspectPr(item, "demo", api)).status).toBe("changed");
});
it("persists findings and drops stale approvals on API errors", async () => {
  const state = { issues: { x: { ...item } }, projectKey: "demo" } as unknown as ShiftState;
  const store = { saveState: vi.fn(), log: vi.fn() } as unknown as ShiftStore;
  const inspect = vi.fn().mockResolvedValueOnce({ status: "passed", details: check.details_url }).mockRejectedValueOnce(new Error());
  await refreshChecks(state, store, inspect, async () => ["rule"]);
  expect(state.issues.x?.analysis?.findings).toEqual(["rule"]);
  await refreshChecks(state, store, inspect);
  expect(state.issues.x?.analysis?.status).toBe("unavailable");
});

const cloud = { key: "4", url: item.prUrl, branch: "fix", base: "main", commit: { sha },
  status: { qualityGateStatus: "OK" } };
it.each([
  [{}, "passed"], [{ status: { qualityGateStatus: "ERROR" } }, "failed"],
  [{ key: "5" }, "unavailable"], [{ commit: {} }, "unavailable"],
  [{ commit: { sha: "b".repeat(40) } }, "unavailable"], [{ base: "dev" }, "unavailable"],
  [{ url: "https://github.com/other/demo/pull/4" }, "unavailable"],
  [{ status: { qualityGateStatus: "NONE" } }, "unavailable"]
])("requires a matching SonarCloud PR and exact revision %j", async (delta, expected) => {
  const api = vi.fn().mockResolvedValueOnce(pr).mockResolvedValueOnce({ check_runs: [] }).mockResolvedValueOnce(pr);
  const result = await inspectPr(item, "demo", api, async () => [{ ...cloud, ...delta }]);
  expect(result.status).toBe(expected);
});
it("refreshes the SonarCloud list each poll and rejects a head change during lookup", async () => {
  const pullRequests = vi.fn().mockResolvedValue([cloud]);
  const api = vi.fn(async (endpoint: string) => endpoint.includes("check-runs") ? { check_runs: [] } : pr);
  const poll = createInspector({ pullRequests }, "demo", api);
  expect((await poll(item)).source).toBe("SonarCloud");
  await poll(item);
  expect(pullRequests).toHaveBeenCalledTimes(1);
  const next = createInspector({ pullRequests }, "demo", api);
  api.mockResolvedValueOnce(pr).mockResolvedValueOnce({ check_runs: [] })
    .mockResolvedValueOnce({ ...pr, head: { ...pr.head, sha: "different" } });
  expect((await next(item)).status).toBe("changed");
  expect(pullRequests).toHaveBeenCalledTimes(2);
});
