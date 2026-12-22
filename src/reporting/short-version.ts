import type { IssueExecutionRecord, ShiftState, SonarSnapshot } from "../types.js";
import { formatDuration } from "./format-duration.js";
import { needsHold } from "../runner/review.js";

function plural(count: number, singular: string, pluralStr: string): string {
  return `${count} ${count === 1 ? singular : pluralStr}`;
}

function joinNatural(parts: readonly string[]): string {
  if (parts.length === 0) {
    return "";
  }
  if (parts.length === 1) {
    return parts[0]!;
  }
  if (parts.length === 2) {
    return `${parts[0]} and ${parts[1]}`;
  }
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function formatRule(rule: string): string {
  const parts = rule.split(":");
  return parts.length > 1 ? parts[1]! : rule;
}

function formatTargetText(record: IssueExecutionRecord): string {
  const ruleName = formatRule(record.rule || record.issueKey);
  const file = record.filePath;
  if (file) {
    return `${ruleName} in ${file}`;
  }
  return ruleName;
}

function renderTarget(record: IssueExecutionRecord): string {
  const text = formatTargetText(record);
  if (record.prUrl) {
    return `[${text}](${record.prUrl})`;
  }
  return text;
}

function truncateWordBoundary(text: string, maxLen = 200): string {
  if (text.length <= maxLen) {
    return text;
  }
  const ellipsis = "…";
  const limit = maxLen - ellipsis.length;
  const sub = text.slice(0, limit);
  const lastSpace = sub.lastIndexOf(" ");
  const cut = lastSpace > 0 ? sub.slice(0, lastSpace).trimEnd() : sub;
  return cut + ellipsis;
}

function sanitizeText(text: string | undefined, defaultVal = ""): string {
  const raw = text && text.trim().length > 0 ? text : defaultVal;
  if (!raw) {
    return "";
  }
  const singleLine = raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  return truncateWordBoundary(singleLine, 200);
}

function getHoldReason(record: IssueExecutionRecord): string {
  if (record.riskFlags && record.riskFlags.length > 0) {
    return record.riskFlags.join("; ");
  }
  return record.escalationReason || record.summary || "risk flag";
}

function renderSummaryLine(state: ShiftState, duration: string): string {
  const prs = Object.values(state.issues).filter((r) => Boolean(r.prUrl));
  const prCount = prs.length;
  const prText = prCount === 0 ? "no pull requests" : plural(prCount, "pull request", "pull requests");

  const parts: string[] = [
    `The crew worked for ${duration} and left ${prText} for you.`
  ];

  if (state.status === "failed") {
    parts.push(
      "No SonarQube scan succeeded, so nobody should conclude that the code is clean."
    );
  } else if (state.status === "drained") {
    parts.push("The shift was stopped early.");
  }

  if (state.dryRun) {
    parts.push("This was a dry run, so nothing was pushed.");
  }

  parts.push("It merged nothing.");
  return parts.join(" ");
}

function getPriorityRecords(state: ShiftState): IssueExecutionRecord[] {
  const priority = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];
  return Object.values(state.issues).sort(
    (a, b) => priority.indexOf(a.severity) - priority.indexOf(b.severity)
  );
}

function collectFailedOrInProgress(
  state: ShiftState,
  records: readonly IssueExecutionRecord[],
  seen: Set<string>,
  items: string[]
): void {
  if (state.status === "failed") {
    items.push(
      "- Restore the connection to SonarQube and run the shift again. The state of the code is unknown."
    );
  }

  for (const r of records) {
    if (r.status === "in_progress" && !seen.has(r.issueKey)) {
      seen.add(r.issueKey);
      items.push(`- Resume the shift to finish ${renderTarget(r)}`);
    }
  }
}

function collectHoldAndEscalated(
  records: readonly IssueExecutionRecord[],
  seen: Set<string>,
  items: string[]
): void {
  for (const r of records) {
    if (r.mergeGate === "hold" && !seen.has(r.issueKey)) {
      seen.add(r.issueKey);
      const reason = getHoldReason(r);
      items.push(`- Decide: ${renderTarget(r)} — ${sanitizeText(reason)}`);
    }
  }

  for (const r of records) {
    if (r.status === "escalated" && !seen.has(r.issueKey)) {
      seen.add(r.issueKey);
      const reason = r.escalationReason || r.summary;
      items.push(`- Look at ${renderTarget(r)} — ${sanitizeText(reason)}`);
    }
  }
}

function collectReviewItems(state: ShiftState, items: string[]): void {
  if (!state.review && !state.reviewUnavailable) {
    return;
  }

  const staleNote = state.reviewUnavailable ? " (this information is out of date)" : "";
  let added = false;

  if (state.review) {
    const heldRows = state.review.rows.filter(needsHold);
    if (heldRows.length > 0) {
      added = true;
      const count = heldRows.length;
      const labels = heldRows.slice(0, 5).map((r) => r.label).join(", ");
      const msg = `${plural(count, "older pull request needs", "older pull requests need")} a decision (${labels})`;
      items.push(`- Decide: ${msg}${staleNote}.`);
    }

    if (state.review.details.length > 0) {
      added = true;
      const count = state.review.details.length;
      const msg = `${plural(count, "conflicting pair", "conflicting pairs")} among older pull requests`;
      items.push(`- Resolve ${msg}${staleNote}.`);
    }
  }

  if (state.reviewUnavailable && !added) {
    items.push("- PR review of existing pull requests is out of date.");
  }
}

function collectPendingAndReady(
  records: readonly IssueExecutionRecord[],
  seen: Set<string>,
  items: string[]
): void {
  for (const r of records) {
    if (r.prUrl && r.analysis?.status !== "passed" && !seen.has(r.issueKey)) {
      seen.add(r.issueKey);
      const status = r.analysis?.status ?? "unverified";
      items.push(`- Wait for or check SonarQube: ${renderTarget(r)} (${sanitizeText(status)})`);
    }
  }

  for (const r of records) {
    if (r.prUrl && !seen.has(r.issueKey)) {
      seen.add(r.issueKey);
      items.push(`- Review and merge if you agree: ${renderTarget(r)}`);
    }
  }
}

function collectLocalVerified(
  records: readonly IssueExecutionRecord[],
  seen: Set<string>,
  items: string[]
): void {
  for (const r of records) {
    if (r.status === "verified_local" && !seen.has(r.issueKey)) {
      seen.add(r.issueKey);
      items.push(`- Review the local branch \`${r.branchName || "unknown"}\`: ${renderTarget(r)}`);
    }
  }
}

function formatGateFailingLine(snapshot: SonarSnapshot): string {
  const m = snapshot.metrics;
  const parts: string[] = [];
  if (m.bugs > 0) {
    parts.push(plural(m.bugs, "bug", "bugs"));
  }
  if (m.vulnerabilities > 0) {
    parts.push(plural(m.vulnerabilities, "vulnerability", "vulnerabilities"));
  }
  if (m.securityHotspots > 0) {
    parts.push(plural(m.securityHotspots, "hotspot to review", "hotspots to review"));
  }
  if (m.codeSmells > 0) {
    parts.push(plural(m.codeSmells, "code smell", "code smells"));
  }

  if (parts.length === 0) {
    return "- SonarQube's gate is failing. Check its conditions.";
  }

  return `- SonarQube's gate is failing. Still open: ${joinNatural(parts)}.`;
}

function collectSonarStatusLine(state: ShiftState): string | null {
  if (state.finalSnapshot) {
    if (state.finalSnapshot.qualityGateStatus === "ERROR") {
      return formatGateFailingLine(state.finalSnapshot);
    }
    return null;
  }
  if (state.status !== "failed") {
    return "- SonarQube could not be read, so the state of the code is unknown.";
  }
  return null;
}

function collectNeedsYouItems(state: ShiftState): { items: string[]; sonarLine: string | null } {
  const records = getPriorityRecords(state);
  const items: string[] = [];
  const seen = new Set<string>();

  collectFailedOrInProgress(state, records, seen, items);
  collectHoldAndEscalated(records, seen, items);
  collectReviewItems(state, items);

  const sonarLine = collectSonarStatusLine(state);
  if (sonarLine) {
    items.push(sonarLine);
  }

  collectPendingAndReady(records, seen, items);
  collectLocalVerified(records, seen, items);

  return { items, sonarLine };
}

function renderNeedsYou(state: ShiftState): string[] {
  const { items, sonarLine } = collectNeedsYouItems(state);
  if (items.length === 0) {
    return ["Nothing. Enjoy your coffee."];
  }
  if (items.length <= 5) {
    return items;
  }
  const remaining = items.length - 5;
  let shown = items.slice(0, 5);
  if (sonarLine && !shown.includes(sonarLine)) {
    shown = [...items.slice(0, 4), sonarLine];
  }
  return [...shown, `- and ${remaining} more below`];
}

function collectRecordTrouble(records: IssueExecutionRecord[]): string[] {
  const lines: string[] = [];

  const escalated = records.filter((r) => r.status === "escalated");
  if (escalated.length > 0) {
    const shown = escalated.slice(0, 3);
    for (const r of shown) {
      const reason = r.escalationReason || r.summary || "escalated";
      lines.push(`- Escalated ${renderTarget(r)}: ${sanitizeText(reason)}`);
    }
    if (escalated.length > 3) {
      const remaining = escalated.length - 3;
      lines.push(`- and ${remaining} more escalated findings`);
    }
  }

  const failedPrs = records.filter((r) => Boolean(r.prUrl) && r.analysis?.status === "failed");
  if (failedPrs.length > 0) {
    lines.push(`- ${plural(failedPrs.length, "pull request", "pull requests")} failed SonarQube.`);
  }

  const heldPrs = records.filter((r) => r.mergeGate === "hold");
  if (heldPrs.length > 0) {
    const details = heldPrs.map((r) => `${renderTarget(r)} (${sanitizeText(getHoldReason(r))})`).join(", ");
    lines.push(`- ${plural(heldPrs.length, "pull request was", "pull requests were")} held for risk: ${details}.`);
  }

  const multiAttempt = records.filter((r) => r.attempts > 1);
  if (multiAttempt.length > 0) {
    const shown = multiAttempt.slice(0, 3).map((r) => renderTarget(r)).join(", ");
    if (multiAttempt.length > 3) {
      const remaining = multiAttempt.length - 3;
      lines.push(`- ${plural(multiAttempt.length, "finding", "findings")} needed more than one attempt: ${shown}, and ${remaining} more.`);
    } else {
      lines.push(`- ${plural(multiAttempt.length, "finding", "findings")} needed more than one attempt: ${shown}.`);
    }
  }

  return lines;
}

function collectStateTrouble(state: ShiftState): string[] {
  const lines: string[] = [];

  if (state.scanFailures && state.scanFailures > 0) {
    lines.push(`- ${plural(state.scanFailures, "SonarQube scan", "SonarQube scans")} failed.`);
  }

  if (state.reviewFailures && state.reviewFailures > 0) {
    lines.push(`- ${plural(state.reviewFailures, "PR review", "PR reviews")} failed.`);
  }

  if (state.crashRecoveries && state.crashRecoveries.length > 0) {
    const c = state.crashRecoveries.length;
    lines.push(`- The crew was interrupted ${plural(c, "time", "times")} and resumed.`);
  }

  if (state.finalSnapshot?.hotspotsUnavailable === true) {
    lines.push("- Security hotspot search was incomplete, so hotspots need a manual check.");
  }

  return lines;
}

function renderWhatWentWrong(state: ShiftState): string[] {
  const records = Object.values(state.issues);
  const troubleLines = [
    ...collectRecordTrouble(records),
    ...collectStateTrouble(state)
  ];

  if (troubleLines.length === 0) {
    return ["Nothing that we recorded."];
  }
  return troubleLines;
}

export function renderShortVersion(state: ShiftState): string[] {
  const endedAt = state.endedAt ?? new Date().toISOString();
  const duration = formatDuration(state.startedAt, endedAt);
  const summaryLine = renderSummaryLine(state, duration);
  const needsYouLines = renderNeedsYou(state);
  const whatWentWrongLines = renderWhatWentWrong(state);

  return [
    "## The short version",
    "",
    summaryLine,
    "",
    "### Needs you",
    "",
    ...needsYouLines,
    "",
    "### What went wrong",
    "",
    ...whatWentWrongLines,
    ""
  ];
}
