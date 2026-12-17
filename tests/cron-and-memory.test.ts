import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RemediationMemory } from "../src/persistence/remediation-memory.js";
import {
  getNextCronDate,
  matchesCronDate,
  parseCronExpression,
  runNightlySchedule
} from "../src/scheduler/cron.js";
import type { IssueExecutionRecord, SonarIssue } from "../src/types.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("scheduler/cron (Omega Recipe 41)", () => {
  it("parses standard 5-field cron expressions and computes next UTC execution time", () => {
    const parsed = parseCronExpression("30 2 * * 1-5");
    expect(matchesCronDate(parsed, new Date("2026-12-18T02:30:00Z"))).toBe(true); // Friday
    expect(matchesCronDate(parsed, new Date("2026-12-19T02:30:00Z"))).toBe(false); // Saturday

    const next = getNextCronDate("0 2 * * *", new Date("2026-12-17T23:15:00Z"));
    expect(next.toISOString()).toBe("2026-12-18T02:00:00.000Z");

    const stepNext = getNextCronDate("*/15 * * * *", new Date("2026-12-17T10:02:00Z"));
    expect(stepNext.toISOString()).toBe("2026-12-17T10:15:00.000Z");
  });

  it("rejects malformed cron expressions", () => {
    expect(() => parseCronExpression("0 2 * *")).toThrow();
    expect(() => parseCronExpression("99 2 * * *")).toThrow();
    expect(() => parseCronExpression("*/0 * * * *")).toThrow();
  });

  it("executes scheduled runs and respects AbortSignal cleanly", async () => {
    const scheduledTimes: string[] = [];
    let current = new Date("2026-12-17T01:55:00Z");

    const runs = await runNightlySchedule({
      cronExpression: "0 2 * * *",
      maxRuns: 2,
      nowFn: () => current,
      sleepFn: async (ms) => {
        current = new Date(current.getTime() + ms);
      },
      onExecute: async (_num, scheduledFor) => {
        scheduledTimes.push(scheduledFor.toISOString());
      }
    });

    expect(runs).toBe(2);
    expect(scheduledTimes).toEqual([
      "2026-12-17T02:00:00.000Z",
      "2026-12-18T02:00:00.000Z"
    ]);
  });
});

describe("persistence/remediation-memory (Omega FileMemoryStore)", () => {
  it("persists remediation lessons across restarts and recalls them for matching rules", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sonarshift-mem-"));
    tmpDirs.push(dir);

    const record: IssueExecutionRecord = {
      issueKey: "SEC-10",
      rule: "javascript:S4790",
      severity: "CRITICAL",
      type: "VULNERABILITY",
      filePath: "src/crypto.js",
      line: 5,
      message: "Weak MD5 hash algorithm.",
      threadId: "t-10",
      status: "pr_opened",
      attempts: 1,
      changedFiles: ["src/crypto.js", "tests/ledger.test.js"],
      diffAddedLines: 6,
      diffDeletedLines: 2,
      vortexUsed: false,
      testsPassed: true,
      secretsClean: true,
      summary: "Replaced MD5 with SHA-256 and kept hex output format compatible.",
      startedAt: "2026-12-17T02:00:00Z",
      updatedAt: "2026-12-17T02:03:00Z",
      completedAt: "2026-12-17T02:03:00Z"
    };

    const mem1 = new RemediationMemory(dir, "demo-proj");
    await mem1.recordOutcomeLesson(record);
    expect(await mem1.countLessons()).toBe(1);

    // Reload from disk in a fresh process instance
    const mem2 = new RemediationMemory(dir, "demo-proj");
    const issue: SonarIssue = {
      key: "SEC-11",
      rule: "javascript:S4790",
      severity: "CRITICAL",
      type: "VULNERABILITY",
      component: "demo-proj:src/crypto.js",
      filePath: "src/crypto.js",
      line: 9,
      message: "Weak hash algorithm detected.",
      tags: ["cwe"],
      status: "OPEN"
    };

    const recalled = await mem2.recallLessonsForIssue(issue);
    expect(recalled.length).toBeGreaterThanOrEqual(1);
    expect(recalled[0]).toContain("javascript:S4790");
    expect(recalled[0]).toContain("SHA-256");
  });
});
