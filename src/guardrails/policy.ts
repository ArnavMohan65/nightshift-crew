import type { GuardrailConfig } from "../config.js";
import type { IssueSeverity, IssueType, SonarIssue } from "../types.js";

const TYPE_WEIGHT: Record<IssueType, number> = {
  VULNERABILITY: 100,
  SECURITY_HOTSPOT: 80,
  BUG: 60,
  CODE_SMELL: 25
};

const SEVERITY_WEIGHT: Record<IssueSeverity, number> = {
  BLOCKER: 50,
  CRITICAL: 40,
  MAJOR: 25,
  MINOR: 10,
  INFO: 2
};

export function scoreIssuePriority(issue: SonarIssue): number {
  const baseScore = TYPE_WEIGHT[issue.type] + SEVERITY_WEIGHT[issue.severity];
  const securityTagBonus = issue.tags.some((tag) =>
    ["security", "cwe", "owasp", "injection", "xss", "sql"].some((keyword) =>
      tag.toLowerCase().includes(keyword)
    )
  )
    ? 15
    : 0;
  return baseScore + securityTagBonus;
}

export function filterAllowedIssues(
  issues: readonly SonarIssue[],
  allowlist?: readonly string[]
): SonarIssue[] {
  if (!allowlist || allowlist.length === 0) {
    return [...issues];
  }
  const allowed = new Set(allowlist);
  return issues.filter((issue) => allowed.has(issue.key));
}

export function rankIssuesForRemediation(
  issues: readonly SonarIssue[],
  excludeKeys: ReadonlySet<string>,
  allowlist?: readonly string[]
): SonarIssue[] {
  return filterAllowedIssues(issues, allowlist)
    .filter((issue) => !excludeKeys.has(issue.key))
    .slice()
    .sort((left, right) => {
      const scoreDiff = scoreIssuePriority(right) - scoreIssuePriority(left);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      return left.key.localeCompare(right.key);
    });
}

export interface BlastRadiusInput {
  changedFiles: readonly string[];
  diffAddedLines: number;
  diffDeletedLines: number;
  branchName: string;
  baseBranch: string;
}

export interface BlastRadiusCheckResult {
  ok: boolean;
  violations: string[];
}

export function evaluateBlastRadius(
  input: BlastRadiusInput,
  guardrails: GuardrailConfig
): BlastRadiusCheckResult {
  const violations: string[] = [];

  if (input.branchName === input.baseBranch || input.branchName === "main" || input.branchName === "master") {
    violations.push(`Direct edits on protected branch '${input.branchName}' are forbidden.`);
  }

  if (input.changedFiles.length === 0) {
    violations.push("No files were modified by the remediation attempt.");
  }

  if (input.changedFiles.length > guardrails.maxFilesPerPr) {
    violations.push(
      `Changed file count (${input.changedFiles.length}) exceeds maxFilesPerPr (${guardrails.maxFilesPerPr}).`
    );
  }

  const totalChangedLines = input.diffAddedLines + input.diffDeletedLines;
  if (totalChangedLines > guardrails.maxDiffLines) {
    violations.push(
      `Total diff size (${totalChangedLines} lines) exceeds maxDiffLines (${guardrails.maxDiffLines}).`
    );
  }

  for (const file of input.changedFiles) {
    const normalized = file.replaceAll("\\", "/");
    for (const forbidden of guardrails.forbiddenPaths) {
      if (normalized === forbidden || normalized.startsWith(forbidden) || normalized.endsWith(`/${forbidden}`)) {
        violations.push(`Modified forbidden path '${file}' (matched policy '${forbidden}').`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations
  };
}

export function sanitizeBranchSegment(issueKey: string): string {
  const cleaned = issueKey
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned.slice(0, 48) || "issue";
}
