import fs from "node:fs";
import path from "node:path";
import type { ShiftState } from "../types.js";
import type { ShiftStore } from "../persistence/shift-store.js";

export function exportDashboard(store: ShiftStore, outputDir: string): string {
  const state = JSON.parse(fs.readFileSync(store.statePath, "utf8")) as ShiftState;
  const events = store.readLogEntries().map(({ timestamp, phase, issueKey, level }) =>
    [timestamp, phase, issueKey ?? "", level]);
  const rows = Object.values(state.issues).map(item => ({
    rule: item.rule, file: item.filePath, severity: item.severity, attempts: item.attempts,
    status: item.status, gate: item.analysis?.status ?? "unverified",
    pr: item.prUrl && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(item.prUrl) ? item.prUrl : ""
  }));
  const data = { project: state.projectKey, status: state.status, cycles: state.cyclesCompleted,
    workers: state.totalTirionInvocations, gate: state.finalSnapshot?.qualityGateStatus ?? "unknown",
    updated: state.updatedAt, events, rows,
    reviewUnavailable: state.reviewUnavailable,
    review: state.review && {
      checkedAt: state.review.checkedAt, base: state.review.base.slice(0, 12), reused: state.review.reused,
      pairs: state.review.details.length,
      rows: state.review.rows.map(({ label, sha, tests, clean, gate, flags, conflicts }) =>
        ({ label, sha: sha.slice(0, 8), tests, clean, gate, flags, conflicts }))
    }
  };
  const template = fs.readFileSync(new URL("../../assets/dashboard.html", import.meta.url), "utf8");
  const page = template.replace("/*SHIFT_DATA*/", () => JSON.stringify(data).replaceAll("<", "\\u003c"));
  fs.mkdirSync(outputDir, { recursive: true });
  const file = path.join(outputDir, store.shiftId + ".html");
  fs.writeFileSync(file + ".tmp", page);
  fs.renameSync(file + ".tmp", file);
  return file;
}
