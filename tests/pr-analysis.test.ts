import { expect, it, vi } from "vitest";
import { inspectPr, refreshChecks } from "../src/integrations/pr-analysis.js";
import type { IssueExecutionRecord, ShiftState } from "../src/types.js";
import type { ShiftStore } from "../src/persistence/shift-store.js";

const sha = "a".repeat(40);
const item = { issueKey: "x", status: "pr_opened", branchName: "fix", commitSha: sha,
  prUrl: "https://github.com/acme/demo/pull/4" } as IssueExecutionRecord;
const pr = { state: "open", head: { ref: "fix", sha } };
const check = { app: { slug: "sonarcloud" }, head_sha: sha, status: "completed",
  conclusion: "success", details_url: "https://sonarcloud.io/dashboard?id=demo&pullRequest=4" };

it.each([
  [{}, "passed"], [{ conclusion: "failure" }, "failed"], [{ status: "queued" }, "pending"],
  [{ conclusion: "neutral" }, "unavailable"], [{ head_sha: "old" }, "pending"],
  [{ app: { slug: "other" } }, "pending"], [{ details_url: "https://example.org" }, "pending"]
])("checks Sonar identity and revision %j", async (delta, expected) => {
  const api = vi.fn().mockResolvedValueOnce(pr).mockResolvedValueOnce({ check_runs: [{ ...check, ...delta }] }).mockResolvedValueOnce(pr);
  expect((await inspectPr(item, "demo", api)).status).toBe(expected);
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
