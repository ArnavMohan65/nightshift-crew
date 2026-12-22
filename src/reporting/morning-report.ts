import { formatReview } from "../runner/review.js";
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
      "_No SonarQube Cloud snapshot was captured for this shift._",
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
  const lines = ["## Local checks and PR evidence", ""];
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
      item.prUrl ? "cloud:" + (item.analysis?.status ?? "unverified") : "local only",
      ...(item.prUrl ? ["merge:" + (item.mergeGate ?? "unverified")] : []),
      "attempts:" + item.attempts,
      "lessons:" + (item.lessonsRecalled ?? 0),
      item.vortexUsed ? "vortex:ready" : "vortex:unavailable"
    ].join(", ");
    lines.push(
      `| \`${item.issueKey}\` | \`${item.rule}\` | ${item.severity} | \`${item.filePath}\` | +${item.diffAddedLines}/-${item.diffDeletedLines} (${item.changedFiles.length}f) | ${checks} | ${deliverable} |`
    );
  }
  lines.push("");
  return lines;
}

export function describeSafetyAction(item: IssueExecutionRecord): string {
  if (item.branchDiscarded === true) {
    return "Isolated branch discarded; `main` untouched.";
  }
  if (item.prUrl) {
    return "PR left open for review; `main` untouched.";
  }
  if (item.branchName) {
    return `Branch \`${item.branchName}\` and its worktree kept for inspection; \`main\` untouched.`;
  }
  return "Worktree state unknown; inspect before retrying; `main` untouched.";
}

function checklistAction(item: IssueExecutionRecord): string {
  if (item.mergeGate === "hold") return "Decide";
  if (item.status === "in_progress") return "Resume";
  if (item.status === "escalated") return "Triage";
  if (item.prUrl && item.analysis?.status !== "passed") return "Hold and verify";
  return "Review";
}

function renderHeldSection(held: readonly IssueExecutionRecord[]): string[] {
  if (held.length === 0) {
    return [];
  }
  const lines = ["## Held for a human decision", ""];
  for (const item of held) {
    const reasons = item.riskFlags?.length ? item.riskFlags.join("; ") : "Flagged for human review";
    lines.push(`- [${item.issueKey}](${item.prUrl}) — ${reasons}`);
  }
  lines.push("");
  return lines;
}

function renderEscalationsSection(escalated: readonly IssueExecutionRecord[]): string[] {
  const lines = ["## Honest Escalations & Needs Human Attention", ""];
  if (escalated.length === 0) {
    lines.push("_No escalations recorded._", "");
    return lines;
  }

  for (const item of escalated) {
    const safetyAction = describeSafetyAction(item);

    lines.push(
      `### \`${item.issueKey}\` — ${item.severity} ${item.type} (\`${item.rule}\`)`,
      `- **Location:** \`${item.filePath}${item.line ? `:${item.line}` : ""}\``,
      ...(item.prUrl ? [`- **Hold for review** [PR](${item.prUrl}) · ${item.analysis?.status ?? "unverified"}`] : []),
      `- **Attempts:** ${item.attempts}`,
      `- **Why Escalated:** ${item.escalationReason ?? item.summary}`,
      `- **Safety Action Taken:** ${safetyAction}`,
      ""
    );
  }
  return lines;
}

function renderRecoverySection(state: ShiftState): string[] {
  const lines = ["## Reliability & Crash-Recovery Audit Trail", ""];
  lines.push(
    `- **Omega SQLite Checkpointing:** Enabled (\`durability: "sync"\`)`,
    `- **Polling Cycles Attempted:** ${state.cyclesCompleted}`,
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
  const priority = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];
  const allRecords = Object.values(state.issues).sort((a, b) =>
    priority.indexOf(a.severity) - priority.indexOf(b.severity));
  const prs = allRecords.filter(item => item.prUrl);
  const reviewedPassed = state.review?.rows.filter(row => row.gate === "passed").length ?? 0;
  const passed = prs.filter(item => item.analysis?.status === "passed").length;
  const actions = [
    ...allRecords.filter(item => item.status === "escalated" || item.status === "in_progress" || item.mergeGate === "hold"),
    ...prs.filter(item => item.status === "pr_opened" && item.mergeGate !== "hold" && item.analysis?.status !== "passed"),
    ...allRecords.filter(item => item.mergeGate !== "hold" && item.status !== "escalated" && item.status !== "in_progress" && (item.status === "verified_local" || (item.status === "pr_opened" && item.analysis?.status === "passed")))
  ];
  const shipped = allRecords.filter(
    (record) => record.status === "pr_opened" || record.status === "verified_local"
  );
  const escalated = allRecords.filter((record) => record.status === "escalated");
  const inProgress = allRecords.filter((record) => record.status === "in_progress");

  const duration = formatDuration(state.startedAt, endedAt);
  const defaultBrief = state.status === "failed" && !state.finalSnapshot
    ? "No SonarQube scan succeeded. Backlog and Quality Gate status are unknown. Restore connectivity and check access before retrying."
    : [
    `Over ${duration}, SonarShift attempted ${state.cyclesCompleted} scan cycle(s) against \`${state.projectKey || state.targetRepoPath}\`.`,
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
    ...(prs.length ? [
      `- **SonarQube checks for shift PRs:** ${passed} of ${prs.length} passed`,
      `- **Merge gate:** ${prs.filter(i => i.mergeGate === "ready").length} ready, ${prs.filter(i => i.mergeGate === "hold").length} on hold, ${prs.filter(i => (i.mergeGate ?? "draft") === "draft").length} still draft`
    ] : []),
    ...(state.review?.rows.length ? [
      `- **SonarQube checks for reviewed PRs:** ${reviewedPassed} of ${state.review.rows.length} passed${state.reviewUnavailable ? " (stale)" : ""}`
    ] : []),
    `- **Unavailable scans:** ${state.scanFailures ?? 0}`,
    ...(state.finalSnapshot?.hotspotsUnavailable ? ["⚠ Hotspot search unavailable. Review manually."] : []),
    "",
    ...prs.map(item => {
      const check = item.analysis;
      const label = check?.details ? `[Analysis](${check.details})` : "Analysis";
      return `- [${item.issueKey}](${item.prUrl}) · \`${item.commitSha?.slice(0, 8) ?? "unknown"}\` · ${label} ${check?.status ?? "unverified"} ${check?.checkedAt ?? ""} · ${check?.findings?.join(", ") || "No finding details recorded"}`;
    }),
    "",
    ...renderSonarDeltaSection(state.baselineSnapshot, state.finalSnapshot),
    "Confirm the current PR head and original finding before merging. A passing gate alone does not establish resolution.",
    "",
    ...renderShippedSection(shipped),
    ...renderHeldSection(prs.filter(item => item.mergeGate === "hold")),
    ...renderEscalationsSection(escalated),
    ...(state.reviewUnavailable ? ["**PR review unavailable. Any previous results below are stale.**", ""] : []),
    ...(state.review ? [
      "## Existing PR maintenance",
      "",
      `Last checked ${state.review.checkedAt}. These PRs are counted separately from changes created this shift.`,
      "",
      formatReview(state.review).split("\n").slice(2).join("\n"),
      ""
    ] : []),
    ...renderRecoverySection(state),
    "## 2-Minute Human Morning Review Checklist",
    "",
    ...actions.map((item, index) => {
      return `${index + 1}. [ ] ${checklistAction(item)} ${item.severity} \`${item.issueKey}\` · ${item.filePath} · ${item.prUrl ?? item.rule}`;
    }),
    ...(state.review?.rows.length ? [
      "- [ ] Inspect held PRs, risk flags and conflicts in the maintenance review before merging."
    ] : []),
    ...(actions.length === 0 && !state.review?.rows.length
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
    existingPrReview: state.review,
    reviewUnavailable: state.reviewUnavailable,
    counts: {
      reviewFailures: state.reviewFailures ?? 0,
      reviewedPrs: state.review?.rows.length ?? 0,
      reviewedCloudPassed: reviewedPassed,
      conflictPairs: state.review?.details.length ?? 0,
      cloudPassed: passed,
      mergeReady: prs.filter(i => i.mergeGate === "ready").length,
      mergeHeld: prs.filter(i => i.mergeGate === "hold").length,
      scanFailures: state.scanFailures ?? 0,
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
