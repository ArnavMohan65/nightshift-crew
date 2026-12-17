import fs from "node:fs";
import path from "node:path";
import type {
  CrashRecoveryEvent,
  IssueExecutionRecord,
  ShiftLogEntry,
  ShiftState,
  SonarSnapshot
} from "../types.js";

export class ShiftStore {
  readonly shiftId: string;
  readonly shiftDir: string;
  readonly statePath: string;
  readonly jsonlLogPath: string;
  readonly readableLogPath: string;
  readonly morningReportPath: string;
  readonly morningReportJsonPath: string;
  readonly sqlitePath: string;

  constructor(runsDir: string, stateDir: string, shiftId: string) {
    this.shiftId = shiftId;
    this.shiftDir = path.join(runsDir, shiftId);
    this.statePath = path.join(this.shiftDir, "state.json");
    this.jsonlLogPath = path.join(this.shiftDir, "run.jsonl");
    this.readableLogPath = path.join(this.shiftDir, "run.log");
    this.morningReportPath = path.join(this.shiftDir, "MORNING_REPORT.md");
    this.morningReportJsonPath = path.join(this.shiftDir, "morning-report.json");
    this.sqlitePath = path.join(stateDir, `${shiftId}-omega.sqlite`);

    fs.mkdirSync(this.shiftDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
  }

  exists(): boolean {
    return fs.existsSync(this.statePath);
  }

  loadOrCreate(init: {
    projectKey: string;
    targetRepoPath: string;
    model: string;
    dryRun: boolean;
  }): { state: ShiftState; recovered: boolean } {
    if (this.exists()) {
      const raw = fs.readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as ShiftState;
      return { state: parsed, recovered: true };
    }

    const now = new Date().toISOString();
    const state: ShiftState = {
      shiftId: this.shiftId,
      startedAt: now,
      updatedAt: now,
      status: "running",
      projectKey: init.projectKey,
      targetRepoPath: init.targetRepoPath,
      model: init.model,
      dryRun: init.dryRun,
      issues: {},
      crashRecoveries: [],
      cyclesCompleted: 0,
      totalTirionInvocations: 0,
      totalTestsRun: 0
    };
    this.saveState(state);
    return { state, recovered: false };
  }

  saveState(state: ShiftState): void {
    state.updatedAt = new Date().toISOString();
    const tmpPath = `${this.statePath}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, this.statePath);
  }

  recordIssue(state: ShiftState, record: IssueExecutionRecord): void {
    state.issues[record.issueKey] = record;
    this.saveState(state);
  }

  recordCrashRecovery(state: ShiftState, event: CrashRecoveryEvent): void {
    state.crashRecoveries.push(event);
    this.saveState(state);
    this.log("WARN", "crash_recovery", event.note, {
      resumedThreadId: event.resumedThreadId,
      previouslyCompletedCount: event.previouslyCompletedCount
    });
  }

  setBaselineSnapshot(state: ShiftState, snapshot: SonarSnapshot): void {
    if (!state.baselineSnapshot) {
      state.baselineSnapshot = snapshot;
      this.saveState(state);
    }
  }

  setFinalSnapshot(state: ShiftState, snapshot: SonarSnapshot): void {
    state.finalSnapshot = snapshot;
    this.saveState(state);
  }

  getCompletedIssueKeys(state: ShiftState): Set<string> {
    const done = new Set<string>();
    for (const [key, record] of Object.entries(state.issues)) {
      if (record.status !== "in_progress") {
        done.add(key);
      }
    }
    return done;
  }

  getInProgressIssue(state: ShiftState): IssueExecutionRecord | undefined {
    return Object.values(state.issues).find((record) => record.status === "in_progress");
  }

  countOpenedPrs(state: ShiftState): number {
    return Object.values(state.issues).filter(
      (record) => record.status === "pr_opened" || record.status === "verified_local"
    ).length;
  }

  log(
    level: ShiftLogEntry["level"],
    phase: string,
    message: string,
    data?: Record<string, unknown>,
    extra?: { issueKey?: string; threadId?: string }
  ): void {
    const entry: ShiftLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      phase,
      shiftId: this.shiftId,
      issueKey: extra?.issueKey,
      threadId: extra?.threadId,
      message,
      data
    };
    fs.appendFileSync(this.jsonlLogPath, `${JSON.stringify(entry)}\n`, "utf8");

    const suffixParts: string[] = [];
    if (extra?.issueKey) {
      suffixParts.push(`issue=${extra.issueKey}`);
    }
    if (extra?.threadId) {
      suffixParts.push(`thread=${extra.threadId}`);
    }
    const suffix = suffixParts.length > 0 ? ` (${suffixParts.join(" ")})` : "";
    const line = `[${entry.timestamp}] [${level}] [${phase}] ${message}${suffix}\n`;
    fs.appendFileSync(this.readableLogPath, line, "utf8");
  }

  readLogEntries(): ShiftLogEntry[] {
    if (!fs.existsSync(this.jsonlLogPath)) {
      return [];
    }
    return fs
      .readFileSync(this.jsonlLogPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as ShiftLogEntry);
  }
}

export function generateShiftId(now: Date = new Date()): string {
  const iso = now.toISOString().replaceAll(/[:.]/g, "-");
  return `shift-${iso.slice(0, 19)}Z`;
}
