import fs from "node:fs";
import path from "node:path";
import { FileMemoryStore } from "@future-agi/omega-core";
import type { IssueExecutionRecord, SonarIssue } from "../types.js";

export class RemediationMemory {
  private readonly store: FileMemoryStore;
  private readonly workspaceId: string;

  constructor(stateDir: string, projectKey: string) {
    fs.mkdirSync(stateDir, { recursive: true });
    const filePath = path.join(stateDir, "omega-remediation-memory.json");
    this.store = new FileMemoryStore(filePath, { readLog: false });
    this.workspaceId = projectKey || "default-workspace";
  }

  async recallLessonsForIssue(issue: SonarIssue, limit = 3): Promise<string[]> {
    try {
      const results = await this.store.search({
        text: `${issue.rule} ${issue.filePath} ${issue.type} ${issue.message}`,
        scopes: ["workspace"],
        workspaceId: this.workspaceId,
        tags: [issue.rule, issue.filePath],
        limit
      });
      return results.map((item) => item.record.content);
    } catch {
      return [];
    }
  }

  async recordOutcomeLesson(record: IssueExecutionRecord): Promise<void> {
    const outcomeLabel =
      record.status === "escalated" ? "ESCALATED_FAILURE" : "LOCAL_CHECKS_PASSED";
    const detail =
      record.status === "escalated"
        ? `Reason: ${record.escalationReason ?? record.summary}`
        : `Passed local checks in ${record.attempts} attempt(s) touching ${record.changedFiles.join(", ")}. ${record.summary}`;

    await this.store.put({
      scope: "workspace",
      workspaceId: this.workspaceId,
      content: `[${outcomeLabel}] Rule ${record.rule} in ${record.filePath}: ${detail}`,
      tags: [record.rule, record.filePath, record.type, outcomeLabel.toLowerCase()],
      importance: record.status === "escalated" ? 0.95 : 0.8
    });
  }

  async countLessons(): Promise<number> {
    const all = await this.store.list("workspace");
    return all.filter((rec) => rec.workspaceId === this.workspaceId).length;
  }
}
