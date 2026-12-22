import { describe, expect, it } from "vitest";
import type { IssueExecutionRecord, ShiftState } from "../src/types.js";
import { renderShortVersion } from "../src/reporting/short-version.js";

function makeBaseState(overrides: Partial<ShiftState> = {}): ShiftState {
  return {
    shiftId: "shift-test",
    startedAt: "2026-12-18T00:00:00Z",
    endedAt: "2026-12-18T06:27:00Z",
    status: "completed",
    projectKey: "test-project",
    targetRepoPath: "/tmp/test",
    model: "gemini:gemini-3.5-flash",
    dryRun: false,
    issues: {},
    crashRecoveries: [],
    cyclesCompleted: 10,
    totalTirionInvocations: 5,
    totalTestsRun: 5,
    finalSnapshot: {
      capturedAt: "2026-12-18T06:27:00Z",
      projectKey: "test-project",
      qualityGateStatus: "OK",
      conditions: [],
      metrics: {
        bugs: 0,
        vulnerabilities: 0,
        securityHotspots: 0,
        codeSmells: 0
      },
      openIssueCount: 0
    },
    ...overrides
  };
}

function makeRecord(overrides: Partial<IssueExecutionRecord>): IssueExecutionRecord {
  return {
    issueKey: "ISSUE-1",
    rule: "typescript:S100",
    severity: "MAJOR",
    type: "CODE_SMELL",
    filePath: "src/foo.ts",
    message: "Fix code smell",
    threadId: "thread-1",
    status: "pr_opened",
    attempts: 1,
    changedFiles: ["src/foo.ts"],
    diffAddedLines: 5,
    diffDeletedLines: 1,
    vortexUsed: false,
    testsPassed: true,
    secretsClean: true,
    summary: "Fixed smell",
    startedAt: "2026-12-18T00:05:00Z",
    updatedAt: "2026-12-18T00:10:00Z",
    ...overrides
  };
}

describe("short-version morning report section", () => {
  it("handles a clean night", () => {
    const state = makeBaseState();
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain("## The short version");
    expect(text).toContain(
      "The crew worked for 6h 27m 0s and left no pull requests for you. It merged nothing."
    );
    expect(text).toContain("### Needs you\n\nNothing. Enjoy your coffee.");
    expect(text).toContain("### What went wrong\n\nNothing that we recorded.");
  });

  it("handles a shift with no PRs", () => {
    const state = makeBaseState();
    const lines = renderShortVersion(state);
    expect(lines.join("\n")).toContain("left no pull requests for you");
  });

  it("handles one PR with singular phrasing", () => {
    const state = makeBaseState({
      issues: {
        "ISSUE-1": makeRecord({
          issueKey: "ISSUE-1",
          rule: "typescript:S100",
          filePath: "src/foo.ts",
          prUrl: "https://github.com/acme/repo/pull/1",
          analysis: { status: "passed", checkedAt: "2026-12-18T00:10:00Z" }
        })
      }
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain("left 1 pull request for you");
    expect(text).toContain(
      "- Review and merge if you agree: [S100 in src/foo.ts](https://github.com/acme/repo/pull/1)"
    );
  });

  it("renders hold, escalated, failed, pending and ready PRs in correct order without duplicates", () => {
    const state = makeBaseState({
      issues: {
        "ISSUE-READY": makeRecord({
          issueKey: "ISSUE-READY",
          rule: "typescript:S101",
          filePath: "src/ready.ts",
          severity: "MINOR",
          prUrl: "https://github.com/acme/repo/pull/1",
          analysis: { status: "passed" }
        }),
        "ISSUE-HOLD": makeRecord({
          issueKey: "ISSUE-HOLD",
          rule: "typescript:S102",
          filePath: "src/hold.ts",
          severity: "BLOCKER",
          prUrl: "https://github.com/acme/repo/pull/2",
          mergeGate: "hold",
          riskFlags: ["pricing risk"]
        }),
        "ISSUE-ESCALATED": makeRecord({
          issueKey: "ISSUE-ESCALATED",
          rule: "typescript:S103",
          filePath: "src/esc.ts",
          severity: "CRITICAL",
          status: "escalated",
          escalationReason: "Could not solve"
        }),
        "ISSUE-FAILED": makeRecord({
          issueKey: "ISSUE-FAILED",
          rule: "typescript:S104",
          filePath: "src/failed.ts",
          severity: "MAJOR",
          prUrl: "https://github.com/acme/repo/pull/3",
          analysis: { status: "failed" }
        }),
        "ISSUE-PENDING": makeRecord({
          issueKey: "ISSUE-PENDING",
          rule: "typescript:S105",
          filePath: "src/pending.ts",
          severity: "MAJOR",
          prUrl: "https://github.com/acme/repo/pull/4",
          analysis: { status: "pending" }
        })
      }
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");

    const idxHold = text.indexOf("Decide: [S102 in src/hold.ts]");
    const idxEscalated = text.indexOf("Look at S103 in src/esc.ts");
    const idxFailed = text.indexOf("Wait for or check SonarQube: [S104 in src/failed.ts]");
    const idxPending = text.indexOf("Wait for or check SonarQube: [S105 in src/pending.ts]");
    const idxReady = text.indexOf("Review and merge if you agree: [S101 in src/ready.ts]");

    expect(idxHold).toBeGreaterThan(-1);
    expect(idxEscalated).toBeGreaterThan(-1);
    expect(idxFailed).toBeGreaterThan(-1);
    expect(idxPending).toBeGreaterThan(-1);
    expect(idxReady).toBeGreaterThan(-1);

    expect(idxHold).toBeLessThan(idxEscalated);
    expect(idxEscalated).toBeLessThan(idxFailed);
    expect(idxFailed).toBeLessThan(idxReady);

    const needsYouSection = text.slice(
      text.indexOf("### Needs you"),
      text.indexOf("### What went wrong")
    );
    expect(needsYouSection.match(/S102 in src\/hold\.ts/g)?.length).toBe(1);
    expect(needsYouSection.match(/S103 in src\/esc\.ts/g)?.length).toBe(1);
    expect(needsYouSection.match(/S104 in src\/failed\.ts/g)?.length).toBe(1);
    expect(needsYouSection.match(/S105 in src\/pending\.ts/g)?.length).toBe(1);
    expect(needsYouSection.match(/S101 in src\/ready\.ts/g)?.length).toBe(1);
  });

  it("caps Needs You at 5 items and appends 'and N more below'", () => {
    const issues: Record<string, IssueExecutionRecord> = {};
    for (let i = 1; i <= 7; i++) {
      const key = `ISSUE-${i}`;
      issues[key] = makeRecord({
        issueKey: key,
        rule: `typescript:S10${i}`,
        filePath: `src/item${i}.ts`,
        prUrl: `https://github.com/acme/repo/pull/${i}`,
        analysis: { status: "passed" }
      });
    }
    const state = makeBaseState({ issues });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain("- and 2 more below");
    const needsYouSection = text.slice(
      text.indexOf("### Needs you"),
      text.indexOf("### What went wrong")
    );
    expect(needsYouSection).toContain("S101 in src/item1.ts");
    expect(needsYouSection).toContain("S105 in src/item5.ts");
    expect(needsYouSection).not.toContain("S106 in src/item6.ts");
  });

  it("notes dry run status", () => {
    const state = makeBaseState({ dryRun: true });
    const lines = renderShortVersion(state);
    expect(lines.join("\n")).toContain("This was a dry run, so nothing was pushed.");
  });

  it("notes failed shift status and does not say 'Nothing. Enjoy your coffee.'", () => {
    const state = makeBaseState({ status: "failed" });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain(
      "No SonarQube scan succeeded, so nobody should conclude that the code is clean."
    );
    expect(text).toContain(
      "- Restore the connection to SonarQube and run the shift again. The state of the code is unknown."
    );
    expect(text).not.toContain("Nothing. Enjoy your coffee.");
  });

  it("notes drained shift status and in-progress issue", () => {
    const state = makeBaseState({
      status: "drained",
      issues: {
        "ISSUE-1": makeRecord({
          issueKey: "ISSUE-1",
          rule: "typescript:S4790",
          filePath: "src/crypto.js",
          status: "in_progress"
        })
      }
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain("The shift was stopped early.");
    expect(text).toContain("- Resume the shift to finish S4790 in src/crypto.js");
    expect(text).not.toContain("Nothing. Enjoy your coffee.");
  });

  it("handles state.review with held PRs and conflict pairs", () => {
    const state = makeBaseState({
      review: {
        base: "main",
        testKey: "off",
        checkedAt: "2026-12-18T06:00:00Z",
        rows: [
          {
            label: "#1",
            sha: "12345678",
            gate: "passed",
            tests: "pass",
            hold: true,
            flags: [],
            conflicts: [],
            overlaps: [],
            clean: true
          },
          {
            label: "#2",
            sha: "87654321",
            gate: "passed",
            tests: "pass",
            hold: true,
            flags: [],
            conflicts: [],
            overlaps: [],
            clean: true
          }
        ],
        details: [
          "- #1 and #2 conflict in file1.ts",
          "- #2 and #3 conflict in file2.ts"
        ],
        testsRun: 0,
        reused: false
      }
    });

    const lines = renderShortVersion(state);
    const text = lines.join("\n");

    expect(text).not.toContain("Nothing. Enjoy your coffee.");
    expect(text).toContain("- Decide: 2 older pull requests need a decision (#1, #2).");
    expect(text).toContain("- Resolve 2 conflicting pairs among older pull requests.");
  });

  it("handles state.reviewUnavailable warning", () => {
    const state = makeBaseState({
      reviewUnavailable: true,
      review: {
        base: "main",
        testKey: "off",
        checkedAt: "2026-12-18T06:00:00Z",
        rows: [
          {
            label: "#1",
            sha: "12345678",
            gate: "passed",
            tests: "pass",
            hold: true,
            flags: [],
            conflicts: [],
            overlaps: [],
            clean: true
          }
        ],
        details: [],
        testsRun: 0,
        reused: false
      }
    });

    const lines = renderShortVersion(state);
    const text = lines.join("\n");

    expect(text).toContain(
      "- Decide: 1 older pull request needs a decision (#1) (this information is out of date)."
    );
  });

  it("renders verified_local status for dry run or local fixes", () => {
    const state = makeBaseState({
      issues: {
        "ISSUE-1": makeRecord({
          issueKey: "ISSUE-1",
          rule: "typescript:S200",
          filePath: "src/local.ts",
          status: "verified_local",
          branchName: "nightshift/sonar-s200"
        })
      }
    });

    const lines = renderShortVersion(state);
    const text = lines.join("\n");

    expect(text).toContain(
      "- Review the local branch `nightshift/sonar-s200`: S200 in src/local.ts"
    );
  });

  it("renders every kind of 'went wrong' line", () => {
    const state = makeBaseState({
      scanFailures: 2,
      reviewFailures: 1,
      crashRecoveries: [
        {
          detectedAt: "2026-12-18T02:00:00Z",
          resumedThreadId: "thread-1",
          previouslyCompletedCount: 1,
          note: "recovered"
        }
      ],
      finalSnapshot: {
        capturedAt: "2026-12-18T06:00:00Z",
        projectKey: "test",
        qualityGateStatus: "ERROR",
        conditions: [],
        metrics: { bugs: 1, vulnerabilities: 1, securityHotspots: 1, codeSmells: 1 },
        openIssueCount: 4,
        hotspotsUnavailable: true
      },
      issues: {
        "ISSUE-ESC": makeRecord({
          issueKey: "ISSUE-ESC",
          rule: "typescript:S100",
          filePath: "src/foo.ts",
          status: "escalated",
          escalationReason: "Failed to solve"
        }),
        "ISSUE-FAIL": makeRecord({
          issueKey: "ISSUE-FAIL",
          rule: "typescript:S100",
          filePath: "src/foo.ts",
          prUrl: "https://github.com/acme/repo/pull/10",
          analysis: { status: "failed" }
        }),
        "ISSUE-HOLD": makeRecord({
          issueKey: "ISSUE-HOLD",
          rule: "typescript:S100",
          filePath: "src/foo.ts",
          prUrl: "https://github.com/acme/repo/pull/11",
          mergeGate: "hold",
          riskFlags: ["TLS change"]
        }),
        "ISSUE-RETRY": makeRecord({
          issueKey: "ISSUE-RETRY",
          rule: "typescript:S100",
          filePath: "src/foo.ts",
          attempts: 3
        })
      }
    });

    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain("- Escalated S100 in src/foo.ts: Failed to solve");
    expect(text).toContain("- 1 pull request failed SonarQube.");
    expect(text).toContain(
      "- 1 pull request was held for risk: [S100 in src/foo.ts](https://github.com/acme/repo/pull/11) (TLS change)."
    );
    expect(text).toContain("- 1 finding needed more than one attempt: S100 in src/foo.ts.");
    expect(text).toContain("- 2 SonarQube scans failed.");
    expect(text).toContain("- 1 PR review failed.");
    expect(text).toContain("- The crew was interrupted 1 time and resumed.");
    expect(text).toContain(
      "- Security hotspot search was incomplete, so hotspots need a manual check."
    );
  });

  it("flattens multi-line reasons and caps them at 200 chars ending with …", () => {
    const longReason = "First line\nSecond line\n" + "X".repeat(300);
    const state = makeBaseState({
      issues: {
        "ISSUE-1": makeRecord({
          issueKey: "ISSUE-1",
          rule: "typescript:S100",
          filePath: "src/foo.ts",
          status: "escalated",
          escalationReason: longReason
        })
      }
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).not.toContain("\nSecond line\n");
    expect(text).toContain("First line Second line…");
    const escalationLine = lines.find((l) => l.includes("Look at S100 in src/foo.ts")) ?? "";
    const reasonText = escalationLine.split("— ")[1] ?? "";
    expect(reasonText.length).toBeLessThanOrEqual(200);
    expect(reasonText.endsWith("…")).toBe(true);
  });

  it("reports failing gate with mixed counts in Needs You", () => {
    const state = makeBaseState({
      finalSnapshot: {
        capturedAt: "2026-12-18T06:27:00Z",
        projectKey: "test-project",
        qualityGateStatus: "ERROR",
        conditions: [],
        metrics: {
          bugs: 1,
          vulnerabilities: 5,
          securityHotspots: 2,
          codeSmells: 3
        },
        openIssueCount: 11
      }
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain(
      "- SonarQube's gate is failing. Still open: 1 bug, 5 vulnerabilities, 2 hotspots to review and 3 code smells."
    );
    expect(text).not.toContain("Nothing. Enjoy your coffee.");
  });

  it("reports failing gate with a single bug", () => {
    const state = makeBaseState({
      finalSnapshot: {
        capturedAt: "2026-12-18T06:27:00Z",
        projectKey: "test-project",
        qualityGateStatus: "ERROR",
        conditions: [],
        metrics: {
          bugs: 1,
          vulnerabilities: 0,
          securityHotspots: 0,
          codeSmells: 0
        },
        openIssueCount: 1
      }
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain("- SonarQube's gate is failing. Still open: 1 bug.");
  });

  it("reports failing gate when all snapshot metrics are zero", () => {
    const state = makeBaseState({
      finalSnapshot: {
        capturedAt: "2026-12-18T06:27:00Z",
        projectKey: "test-project",
        qualityGateStatus: "ERROR",
        conditions: [],
        metrics: {
          bugs: 0,
          vulnerabilities: 0,
          securityHotspots: 0,
          codeSmells: 0
        },
        openIssueCount: 0
      }
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain("- SonarQube's gate is failing. Check its conditions.");
  });

  it("does not report failing gate when status is OK even with open findings", () => {
    const state = makeBaseState({
      finalSnapshot: {
        capturedAt: "2026-12-18T06:27:00Z",
        projectKey: "test-project",
        qualityGateStatus: "OK",
        conditions: [],
        metrics: {
          bugs: 2,
          vulnerabilities: 1,
          securityHotspots: 0,
          codeSmells: 4
        },
        openIssueCount: 7
      }
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).not.toContain("gate is failing");
  });

  it("reports unknown state when finalSnapshot is missing for a non-failed shift", () => {
    const state = makeBaseState({
      finalSnapshot: undefined
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain(
      "- SonarQube could not be read, so the state of the code is unknown."
    );
    expect(text).not.toContain("Nothing. Enjoy your coffee.");
  });

  it("keeps failing gate line among the 5 shown when there are more than 5 items", () => {
    const issues: Record<string, IssueExecutionRecord> = {};
    for (let i = 1; i <= 6; i++) {
      const key = `ISSUE-${i}`;
      issues[key] = makeRecord({
        issueKey: key,
        rule: `typescript:S10${i}`,
        filePath: `src/hold${i}.ts`,
        mergeGate: "hold",
        riskFlags: ["risk flag"]
      });
    }
    const state = makeBaseState({
      issues,
      finalSnapshot: {
        capturedAt: "2026-12-18T06:27:00Z",
        projectKey: "test-project",
        qualityGateStatus: "ERROR",
        conditions: [],
        metrics: {
          bugs: 1,
          vulnerabilities: 5,
          securityHotspots: 0,
          codeSmells: 0
        },
        openIssueCount: 6
      }
    });
    const lines = renderShortVersion(state);
    const text = lines.join("\n");
    expect(text).toContain("- and 2 more below");
    const needsYouSection = text.slice(
      text.indexOf("### Needs you"),
      text.indexOf("### What went wrong")
    );
    expect(needsYouSection).toContain(
      "- SonarQube's gate is failing. Still open: 1 bug and 5 vulnerabilities."
    );
  });
});
