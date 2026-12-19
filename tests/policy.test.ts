import { describe, expect, it } from "vitest";
import { GuardrailConfigSchema } from "../src/config.js";
import {
  evaluateBlastRadius,
  filterAllowedIssues,
  rankIssuesForRemediation,
  sanitizeBranchSegment,
  scoreIssuePriority
} from "../src/guardrails/policy.js";
import type { SonarIssue } from "../src/types.js";

const BASE_ISSUE: SonarIssue = {
  key: "AY-1",
  rule: "typescript:S2077",
  severity: "CRITICAL",
  type: "VULNERABILITY",
  component: "demo:src/db.ts",
  filePath: "src/db.ts",
  line: 42,
  message: "Avoid SQL string concatenation.",
  tags: ["cwe", "sql"],
  status: "OPEN"
};

describe("guardrails/policy", () => {
  it("prioritizes security vulnerabilities over bugs and code smells", () => {
    const smell: SonarIssue = {
      ...BASE_ISSUE,
      key: "AY-2",
      type: "CODE_SMELL",
      severity: "MAJOR",
      tags: ["maintainability"]
    };
    const bug: SonarIssue = {
      ...BASE_ISSUE,
      key: "AY-3",
      type: "BUG",
      severity: "BLOCKER",
      tags: []
    };

    expect(scoreIssuePriority(BASE_ISSUE)).toBeGreaterThan(scoreIssuePriority(bug));
    expect(scoreIssuePriority(bug)).toBeGreaterThan(scoreIssuePriority(smell));

    const ranked = rankIssuesForRemediation([smell, bug, BASE_ISSUE], new Set(["AY-3"]));
    expect(ranked.map((item) => item.key)).toEqual(["AY-1", "AY-2"]);
  });

  it("enforces blast-radius limits and blocks protected branches and forbidden paths", () => {
    const guardrails = GuardrailConfigSchema.parse({
      maxFilesPerPr: 2,
      maxDiffLines: 40
    });

    const okResult = evaluateBlastRadius(
      {
        changedFiles: ["src/db.ts", "tests/db.test.ts"],
        diffAddedLines: 20,
        diffDeletedLines: 10,
        branchName: "nightshift/sonar-ay-1",
        baseBranch: "main"
      },
      guardrails
    );
    expect(okResult.ok).toBe(true);
    expect(okResult.violations).toEqual([]);

    const badResult = evaluateBlastRadius(
      {
        changedFiles: ["src/a.ts", "src/b.ts", ".github/workflows/ci.yml"],
        diffAddedLines: 30,
        diffDeletedLines: 25,
        branchName: "main",
        baseBranch: "main"
      },
      guardrails
    );
    expect(badResult.ok).toBe(false);
    expect(badResult.violations.length).toBeGreaterThanOrEqual(4);
  });

  it("rejects empty diffs and sanitizes branch names safely", () => {
    const guardrails = GuardrailConfigSchema.parse({});
    const emptyDiff = evaluateBlastRadius(
      {
        changedFiles: [],
        diffAddedLines: 0,
        diffDeletedLines: 0,
        branchName: "nightshift/sonar-test",
        baseBranch: "main"
      },
      guardrails
    );
    expect(emptyDiff.ok).toBe(false);
    expect(sanitizeBranchSegment("AY_123/Strange Key!!")).toBe("ay_123-strange-key");
  });

  it("filters and ranks issues strictly when an allowlist is supplied", () => {
    const smell: SonarIssue = { ...BASE_ISSUE, key: "AY-2", type: "CODE_SMELL", severity: "MINOR", tags: [] };
    const bug: SonarIssue = { ...BASE_ISSUE, key: "AY-3", type: "BUG", severity: "MAJOR", tags: [] };

    expect(filterAllowedIssues([BASE_ISSUE, smell, bug]).map((i) => i.key)).toEqual(["AY-1", "AY-2", "AY-3"]);
    expect(filterAllowedIssues([BASE_ISSUE, smell, bug], []).map((i) => i.key)).toEqual(["AY-1", "AY-2", "AY-3"]);
    expect(rankIssuesForRemediation([smell, bug, BASE_ISSUE], new Set(), ["AY-2", "AY-3"]).map((i) => i.key)).toEqual([
      "AY-3",
      "AY-2"
    ]);
    expect(rankIssuesForRemediation([smell, bug, BASE_ISSUE], new Set(), ["UNKNOWN"])).toEqual([]);
  });
});
