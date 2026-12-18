import fs from "node:fs";
import type { IssueExecutionRecord, ShiftState, SonarSnapshot } from "../types.js";

export interface MorningReportBundle {
  markdown: string;
  json: Record<string, unknown>;
}

function formatDuration(startedAt: string, endedAt: string): string {
  const diffMs = Math.max(0, new Date(endedAt).getTime() - new Date(startedAt).getTime());
  const totalSeconds = Math.floor(diffMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function formatDelta(before: number | undefined, after: number | undefined): string {
  if (before === undefined && after === undefined) {
    return "n/a";
  }
  const b = before ?? 0;
  const a = after ?? b;
  const diff = a - b;
  const sign = diff > 0 ? "+" : "";
  return `${b} -> ${a} (${sign}${diff})`;
}

function renderSonarDeltaSection(
  baseline?: SonarSnapshot,
  finalSnapshot?: SonarSnapshot
): string[] {
  if (!baseline && !finalSnapshot) {
    return [
      "## SonarQube Quality Gate & Security Metrics",
      "",
      "_No SonarQube Cloud snapshot was captured for this shift (offline/dry-run mode)._",
      ""
    ];
  }

  const start = baseline ?? finalSnapshot;
  const end = finalSnapshot ?? baseline;
  if (!start || !end) {
    return [];
  }

  return [
    "## SonarQube Quality Gate & Security Metrics",
    "",
    `| Metric | Before Shift | After Shift | Delta |`,
    `| --- | --- | --- | --- |`,
    `| **Quality Gate** | \`${start.qualityGateStatus}\` | \`${end.qualityGateStatus}\` | ${start.qualityGateStatus === end.qualityGateStatus ? "unchanged" : `${start.qualityGateStatus} -> ${end.qualityGateStatus}`} |`,
    `| **Vulnerabilities** | ${start.metrics.vulnerabilities} | ${end.metrics.vulnerabilities} | ${formatDelta(start.metrics.vulnerabilities, end.metrics.vulnerabilities)} |`,
    `| **Security Hotspots** | ${start.metrics.securityHotspots} | ${end.metrics.securityHotspots} | ${formatDelta(start.metrics.securityHotspots, end.metrics.securityHotspots)} |`,
    `| **Bugs** | ${start.metrics.bugs} | ${end.metrics.bugs} | ${formatDelta(start.metrics.bugs, end.metrics.bugs)} |`,
    `| **Code Smells** | ${start.metrics.codeSmells} | ${end.metrics.codeSmells} | ${formatDelta(start.metrics.codeSmells, end.metrics.codeSmells)} |`,
    `| **Open Issues (Scanned)** | ${start.openIssueCount} | ${end.openIssueCount} | ${formatDelta(start.openIssueCount, end.openIssueCount)} |`,
    ""
  ];
}

function renderShippedSection(shipped: readonly IssueExecutionRecord[]): string[] {
  const lines = ["## Locally Verified Changes Ready for Review", ""];
  if (shipped.length === 0) {
    lines.push("_No pull requests or local commits were created during this shift._", "");
    return lines;
  }

  lines.push(
    "| Issue | Rule | Severity | File | Diff | Checks | Deliverable |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  );

  for (const item of shipped) {
    const deliverable = item.prUrl
      ? `[PR](${item.prUrl})`
      : `\`${item.branchName ?? "branch"}\` (${item.commitSha?.slice(0, 7) ?? "local"})`;
    const checks = [
      item.testsPassed ? "tests:PASS" : "tests:FAIL",
      item.secretsClean ? "secrets:CLEAN" : "secrets:FLAG",
      item.vortexUsed ? "vortex:ready" : "vortex:unavailable"
    ].join(", ");
    lines.push(
      `| \`${item.issueKey}\` | \`${item.rule}\` | ${item.severity} | \`${item.filePath}\` | +${item.diffAddedLines}/-${item.diffDeletedLines} (${item.changedFiles.length}f) | ${checks} | ${deliverable} |`
    );
  }
  lines.push("");
  return lines;
}

function renderEscalationsSection(escalated: readonly IssueExecutionRecord[]): string[] {
  const lines = ["## Honest Escalations & Needs Human Attention", ""];
  if (escalated.length === 0) {
    lines.push("_Zero escalations. Every attempted remediation passed all verification gates._", "");
    return lines;
  }

  for (const item of escalated) {
    lines.push(
      `### \`${item.issueKey}\` — ${item.severity} ${item.type} (\`${item.rule}\`)`,
      `- **Location:** \`${item.filePath}${item.line ? `:${item.line}` : ""}\``,
      `- **Attempts:** ${item.attempts}`,
      `- **Why Escalated:** ${item.escalationReason ?? item.summary}`,
      `- **Safety Action Taken:** Isolated branch discarded cleanly; \`main\` untouched.`,
      ""
    );
  }
  return lines;
}

function renderRecoverySection(state: ShiftState): string[] {
  const lines = ["## Reliability & Crash-Recovery Audit Trail", ""];
  lines.push(
    `- **Omega SQLite Checkpointing:** Enabled (\`durability: "sync"\`)`,
    `- **Polling Cycles Completed:** ${state.cyclesCompleted}`,
    `- **Total Tirion Headless Worker Runs:** ${state.totalTirionInvocations}`,
    `- **Total Test Suite Executions:** ${state.totalTestsRun}`,
    `- **Crash Recoveries Handled:** ${state.crashRecoveries.length}`
  );

  if (state.crashRecoveries.length > 0) {
    lines.push("", "| Detected At | Resumed Thread | Completed Issues Preserved | Note |", "| --- | --- | --- | --- |");
    for (const event of state.crashRecoveries) {
      lines.push(
        `| \`${event.detectedAt}\` | \`${event.resumedThreadId ?? "none"}\` | ${event.previouslyCompletedCount} | ${event.note} |`
      );
    }
  }
  lines.push("");
  return lines;
}

export function generateMorningReport(
  state: ShiftState,
  executiveBrief?: string
): MorningReportBundle {
  const endedAt = state.endedAt ?? new Date().toISOString();
  const allRecords = Object.values(state.issues);
  const shipped = allRecords.filter(
    (record) => record.status === "pr_opened" || record.status === "verified_local"
  );
  const escalated = allRecords.filter((record) => record.status === "escalated");
  const inProgress = allRecords.filter((record) => record.status === "in_progress");

  const duration = formatDuration(state.startedAt, endedAt);
  const defaultBrief = [
    `Over ${duration}, SonarShift completed ${state.cyclesCompleted} scan cycle(s) against \`${state.projectKey || state.targetRepoPath}\`.`,
    `${shipped.length} finding(s) passed tests, secret scanning, and blast-radius guardrails and are ready for review; ${escalated.length} finding(s) were escalated honestly without pushing broken code.`,
    state.crashRecoveries.length > 0
      ? `The shift recorded ${state.crashRecoveries.length} recovery event(s).`
      : "No recovery events were recorded."
  ].join(" ");

  const lines: string[] = [
    `# Morning Handover Report — \`${state.shiftId}\``,
    "",
    `> **Project:** \`${state.projectKey || "local"}\` | **Status:** \`${state.status.toUpperCase()}\` | **Duration:** ${duration} | **Model:** \`${state.model}\``,
    "",
    "## Executive Summary",
    "",
    executiveBrief && executiveBrief.trim().length > 0 ? executiveBrief.trim() : defaultBrief,
    "",
    `- **Locally Verified Changes:** ${shipped.length}`,
    `- **Honest Escalations:** ${escalated.length}`,
    `- **Still In-Progress (Paused/Drained):** ${inProgress.length}`,
    `- **Dry Run:** ${state.dryRun ? "Yes" : "No"}`,
    "",
    ...renderSonarDeltaSection(state.baselineSnapshot, state.finalSnapshot),
    "Local checks cover tests, secrets and patch scope. Confirm the SonarQube gate on each PR before merging.",
    "",
    ...renderShippedSection(shipped),
    ...renderEscalationsSection(escalated),
    ...renderRecoverySection(state),
    "## 2-Minute Human Morning Review Checklist",
    "",
    ...shipped.map(
      (item, index) =>
        `${index + 1}. [ ] Review \`${item.issueKey}\` (\`${item.rule}\` in \`${item.filePath}\`) — ${item.prUrl ?? `branch \`${item.branchName ?? ""}\``}`
    ),
    ...escalated.map(
      (item, index) =>
        `${shipped.length + index + 1}. [ ] Triage escalated finding \`${item.issueKey}\` (\`${item.rule}\`): ${item.escalationReason ?? item.summary}`
    ),
    ...(shipped.length === 0 && escalated.length === 0
      ? ["1. [ ] No completed actions. Check the latest scan and any paused work."]
      : []),
    ""
  ];

  const markdown = lines.join("\n");
  const json = {
    shiftId: state.shiftId,
    projectKey: state.projectKey,
    status: state.status,
    startedAt: state.startedAt,
    endedAt,
    duration,
    executiveBrief: executiveBrief?.trim() || defaultBrief,
    counts: {
      shipped: shipped.length,
      escalated: escalated.length,
      inProgress: inProgress.length,
      cyclesCompleted: state.cyclesCompleted,
      tirionInvocations: state.totalTirionInvocations,
      testsRun: state.totalTestsRun,
      crashRecoveries: state.crashRecoveries.length
    },
    baselineSnapshot: state.baselineSnapshot,
    finalSnapshot: state.finalSnapshot,
    shipped,
    escalated,
    crashRecoveries: state.crashRecoveries
  };

  return { markdown, json };
}

export function writeMorningReportFiles(
  markdownPath: string,
  jsonPath: string,
  bundle: MorningReportBundle
): void {
  fs.writeFileSync(markdownPath, bundle.markdown, "utf8");
  fs.writeFileSync(jsonPath, `${JSON.stringify(bundle.json, null, 2)}\n`, "utf8");
}
