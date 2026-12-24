import { describe, expect, it, vi } from "vitest";
import {
  applyMergeGate,
  createGitHubMergeGate,
  nextGateAction,
  type MergeGatePort
} from "../src/integrations/merge-gate.js";
import type { ShiftStore } from "../src/persistence/shift-store.js";
import type { IssueExecutionRecord, ShiftState } from "../src/types.js";

describe("nextGateAction pure decision function", () => {
  const baseItem: Partial<IssueExecutionRecord> = {
    status: "pr_opened",
    prUrl: "https://github.com/org/repo/pull/1",
    commitSha: "sha123",
    riskFlags: [],
    mergeGate: "draft",
    analysis: {
      status: "passed",
      sha: "sha123",
      checkedAt: "now"
    }
  };

  const cases: Array<{
    name: string;
    item: Partial<IssueExecutionRecord>;
    expected: "ready" | "draft" | "hold" | undefined;
  }> = [
    {
      name: "returns undefined when status is not pr_opened",
      item: { ...baseItem, status: "in_progress" },
      expected: undefined
    },
    {
      name: "returns undefined when prUrl is missing",
      item: { ...baseItem, prUrl: undefined },
      expected: undefined
    },
    {
      name: "returns hold when riskFlags present and mergeGate is draft",
      item: { ...baseItem, riskFlags: ["confirm pricing rules"], mergeGate: "draft" },
      expected: "hold"
    },
    {
      name: "returns hold when riskFlags present and mergeGate is ready",
      item: { ...baseItem, riskFlags: ["confirm pricing rules"], mergeGate: "ready" },
      expected: "hold"
    },
    {
      name: "returns undefined when riskFlags present and mergeGate is already hold",
      item: { ...baseItem, riskFlags: ["confirm pricing rules"], mergeGate: "hold" },
      expected: undefined
    },
    {
      name: "returns ready when no riskFlags, analysis passed and matches commitSha, and mergeGate is draft",
      item: { ...baseItem, mergeGate: "draft" },
      expected: "ready"
    },
    {
      name: "returns undefined when no riskFlags, analysis passed and matches commitSha, and mergeGate is already ready",
      item: { ...baseItem, mergeGate: "ready" },
      expected: undefined
    },
    {
      name: "returns draft when mergeGate is ready but analysis is failed",
      item: {
        ...baseItem,
        mergeGate: "ready",
        analysis: { status: "failed", sha: "sha123", checkedAt: "now" }
      },
      expected: "draft"
    },
    {
      name: "returns draft when mergeGate is ready but analysis sha differs from commitSha",
      item: {
        ...baseItem,
        mergeGate: "ready",
        analysis: { status: "passed", sha: "old_sha", checkedAt: "now" }
      },
      expected: "draft"
    },
    {
      name: "returns undefined when mergeGate is draft and analysis is pending or missing",
      item: { ...baseItem, mergeGate: "draft", analysis: undefined },
      expected: undefined
    }
  ];

  it.each(cases)("$name", ({ item, expected }) => {
    expect(nextGateAction(item)).toBe(expected);
  });
});

describe("applyMergeGate execution and state transitions", () => {
  it("returns a ready PR with risk flags to draft before holding it", async () => {
    const state: ShiftState = {
      shiftId: "test-shift",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "running",
      projectKey: "test",
      targetRepoPath: "/tmp",
      model: "echo",
      dryRun: false,
      issues: {
        "ISSUE-1": {
          issueKey: "ISSUE-1",
          rule: "rule1",
          severity: "MAJOR",
          type: "BUG",
          filePath: "src/a.ts",
          message: "msg",
          threadId: "t1",
          status: "pr_opened",
          prUrl: "https://github.com/org/repo/pull/1",
          commitSha: "sha1",
          riskFlags: ["pricing risk"],
          mergeGate: "ready",
          analysis: { status: "passed", sha: "sha1", checkedAt: "now" },
          attempts: 1,
          changedFiles: ["src/a.ts"],
          diffAddedLines: 1,
          diffDeletedLines: 0,
          vortexUsed: false,
          testsPassed: true,
          secretsClean: true,
          summary: "summary",
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      },
      crashRecoveries: [],
      cyclesCompleted: 1,
      totalTirionInvocations: 1,
      totalTestsRun: 1
    };

    const store = {
      saveState: vi.fn(),
      log: vi.fn()
    } as unknown as ShiftStore;

    const callOrder: string[] = [];
    const gate: MergeGatePort = {
      markReady: vi.fn(),
      markDraft: vi.fn().mockImplementation(async () => {
        callOrder.push("markDraft");
      }),
      hold: vi.fn().mockImplementation(async () => {
        callOrder.push("hold");
      })
    };

    await applyMergeGate(state, store, gate);

    expect(gate.markDraft).toHaveBeenCalledWith("https://github.com/org/repo/pull/1");
    expect(gate.hold).toHaveBeenCalledWith("https://github.com/org/repo/pull/1", ["pricing risk"]);
    expect(callOrder).toEqual(["markDraft", "hold"]);
    expect(state.issues["ISSUE-1"]?.mergeGate).toBe("hold");
  });

  it("returns a ready PR whose analysis fails to draft", async () => {
    const state: ShiftState = {
      shiftId: "test-shift",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "running",
      projectKey: "test",
      targetRepoPath: "/tmp",
      model: "echo",
      dryRun: false,
      issues: {
        "ISSUE-1": {
          issueKey: "ISSUE-1",
          rule: "rule1",
          severity: "MAJOR",
          type: "BUG",
          filePath: "src/a.ts",
          message: "msg",
          threadId: "t1",
          status: "pr_opened",
          prUrl: "https://github.com/org/repo/pull/1",
          commitSha: "sha1",
          riskFlags: [],
          mergeGate: "ready",
          analysis: { status: "failed", sha: "sha1", checkedAt: "now" },
          attempts: 1,
          changedFiles: ["src/a.ts"],
          diffAddedLines: 1,
          diffDeletedLines: 0,
          vortexUsed: false,
          testsPassed: true,
          secretsClean: true,
          summary: "summary",
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      },
      crashRecoveries: [],
      cyclesCompleted: 1,
      totalTirionInvocations: 1,
      totalTestsRun: 1
    };

    const store = {
      saveState: vi.fn(),
      log: vi.fn()
    } as unknown as ShiftStore;

    const gate: MergeGatePort = {
      markReady: vi.fn(),
      markDraft: vi.fn(),
      hold: vi.fn()
    };

    await applyMergeGate(state, store, gate);

    expect(gate.markDraft).toHaveBeenCalledWith("https://github.com/org/repo/pull/1");
    expect(gate.hold).not.toHaveBeenCalled();
    expect(gate.markReady).not.toHaveBeenCalled();
    expect(state.issues["ISSUE-1"]?.mergeGate).toBe("draft");
  });

  it("retries after a thrown error and continues with other issues", async () => {
    const state: ShiftState = {
      shiftId: "test-shift",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "running",
      projectKey: "test",
      targetRepoPath: "/tmp",
      model: "echo",
      dryRun: false,
      issues: {
        "ISSUE-1": {
          issueKey: "ISSUE-1",
          rule: "rule1",
          severity: "MAJOR",
          type: "BUG",
          filePath: "src/a.ts",
          message: "msg",
          threadId: "t1",
          status: "pr_opened",
          prUrl: "https://github.com/org/repo/pull/1",
          commitSha: "sha1",
          mergeGate: "draft",
          analysis: { status: "passed", sha: "sha1", checkedAt: "now" },
          attempts: 1,
          changedFiles: ["src/a.ts"],
          diffAddedLines: 1,
          diffDeletedLines: 0,
          vortexUsed: false,
          testsPassed: true,
          secretsClean: true,
          summary: "summary",
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        "ISSUE-2": {
          issueKey: "ISSUE-2",
          rule: "rule2",
          severity: "MAJOR",
          type: "BUG",
          filePath: "src/b.ts",
          message: "msg",
          threadId: "t2",
          status: "pr_opened",
          prUrl: "https://github.com/org/repo/pull/2",
          commitSha: "sha2",
          mergeGate: "draft",
          analysis: { status: "passed", sha: "sha2", checkedAt: "now" },
          attempts: 1,
          changedFiles: ["src/b.ts"],
          diffAddedLines: 1,
          diffDeletedLines: 0,
          vortexUsed: false,
          testsPassed: true,
          secretsClean: true,
          summary: "summary",
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      },
      crashRecoveries: [],
      cyclesCompleted: 1,
      totalTirionInvocations: 1,
      totalTestsRun: 1
    };

    const savedStates: ShiftState[] = [];
    const logs: Array<{ level: string; phase: string; issueKey?: string }> = [];

    const store = {
      saveState: (s: ShiftState) => savedStates.push(JSON.parse(JSON.stringify(s))),
      log: (level: string, phase: string, message: string, data?: Record<string, unknown>, opts?: { issueKey?: string }) => {
        logs.push({ level, phase, issueKey: opts?.issueKey });
      }
    } as unknown as ShiftStore;

    const gate: MergeGatePort = {
      markReady: vi.fn().mockImplementation((url: string) => {
        if (url.includes("/pull/1")) {
          throw new Error("GitHub API rate limit exceeded");
        }
        return Promise.resolve();
      }),
      markDraft: vi.fn(),
      hold: vi.fn()
    };

    await applyMergeGate(state, store, gate);

    // ISSUE-1 failed, so its mergeGate remains "draft"
    expect(state.issues["ISSUE-1"]?.mergeGate).toBe("draft");
    // ISSUE-2 succeeded, so its mergeGate is updated to "ready"
    expect(state.issues["ISSUE-2"]?.mergeGate).toBe("ready");

    // Check logs: ISSUE-1 should have a WARN phase merge_gate_failed
    const issue1Logs = logs.filter((l) => l.issueKey === "ISSUE-1");
    expect(issue1Logs).toContainEqual(expect.objectContaining({ level: "WARN", phase: "merge_gate_failed" }));

    // ISSUE-2 should have an INFO phase merge_gate
    const issue2Logs = logs.filter((l) => l.issueKey === "ISSUE-2");
    expect(issue2Logs).toContainEqual(expect.objectContaining({ level: "INFO", phase: "merge_gate" }));
  });
});

describe("createGitHubMergeGate CLI wrapper and URL validation", () => {
  it("uses argument arrays and 15s timeout for valid GitHub PR URLs", async () => {
    const calls: Array<{ file: string; args: readonly string[]; options?: { timeout?: number } }> = [];
    const mockRun = async (file: string, args: readonly string[], options?: { timeout?: number }) => {
      calls.push({ file, args, options });
      return { stdout: "", stderr: "" };
    };

    const gate = createGitHubMergeGate(mockRun);
    const validUrl = "https://github.com/org/repo/pull/42";

    await gate.markReady(validUrl);
    expect(calls[0]).toEqual({
      file: "gh",
      args: ["pr", "ready", validUrl],
      options: { timeout: 15000 }
    });

    await gate.markDraft(validUrl);
    expect(calls[1]).toEqual({
      file: "gh",
      args: ["pr", "ready", validUrl, "--undo"],
      options: { timeout: 15000 }
    });

    await gate.hold(validUrl, ["confirm pricing rules"]);
    expect(calls[2]?.file).toBe("gh");
    expect(calls[2]?.args[0]).toBe("pr");
    expect(calls[2]?.args[1]).toBe("comment");
    expect(calls[2]?.args[2]).toBe(validUrl);
    expect(calls[2]?.args[3]).toBe("--body");
    expect(calls[2]?.args[4]).toContain("confirm pricing rules");
    expect(calls[2]?.options).toEqual({ timeout: 15000 });
  });

  it("rejects invalid URLs that do not match the GitHub PR URL pattern", async () => {
    const mockRun = vi.fn();
    const gate = createGitHubMergeGate(mockRun);

    const invalidUrls = [
      "http://github.com/org/repo/pull/42",
      "https://github.com/org/repo/pull/abc",
      "https://evil.com/github.com/org/repo/pull/42",
      "javascript:alert(1)"
    ];

    for (const invalidUrl of invalidUrls) {
      await expect(gate.markReady(invalidUrl)).rejects.toThrow(/Invalid GitHub PR URL/);
      await expect(gate.markDraft(invalidUrl)).rejects.toThrow(/Invalid GitHub PR URL/);
      await expect(gate.hold(invalidUrl, ["reason"])).rejects.toThrow(/Invalid GitHub PR URL/);
    }

    expect(mockRun).not.toHaveBeenCalled();
  });
});
