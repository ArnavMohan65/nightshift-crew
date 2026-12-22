import fs from "node:fs";
import path from "node:path";
import { FileMemoryStore } from "@future-agi/omega-core";
import type { IssueExecutionRecord, SonarIssue } from "../types.js";
import type { HumanDecision } from "../runner/human-decisions.js";

function isRejectionLesson(content: string): boolean {
  return content.startsWith("[REJECTED_BY_PERSON]");
}

function isAutoSuccessLesson(content: string): boolean {
  return content.startsWith("[LOCAL_CHECKS_PASSED]") || content.startsWith("[VERIFIED_SUCCESS]");
}

function getRuleAndFilePathFromTags(tags: string[] | undefined): { rule?: string; filePath?: string } {
  if (!tags || tags.length < 3) return {};
  if (tags[0]?.startsWith("decision:")) {
    return { rule: tags[1], filePath: tags[2] };
  }
  return { rule: tags[0], filePath: tags[1] };
}

function collectRejectedPairs(results: Array<{ record: { content: string; tags?: string[] } }>): Set<string> {
  const rejectedPairs = new Set<string>();
  for (const item of results) {
    if (isRejectionLesson(item.record.content)) {
      const { rule, filePath } = getRuleAndFilePathFromTags(item.record.tags);
      if (rule && filePath) {
        rejectedPairs.add(`${rule}:${filePath}`);
      }
    }
  }
  return rejectedPairs;
}

function filterAndSortLessons(
  results: Array<{ record: { content: string; tags?: string[] } }>,
  rejectedPairs: Set<string>,
  limit: number
): string[] {
  const filtered = results.filter((item) => {
    const content = item.record.content;
    if (isAutoSuccessLesson(content)) {
      const { rule, filePath } = getRuleAndFilePathFromTags(item.record.tags);
      if (rule && filePath && rejectedPairs.has(`${rule}:${filePath}`)) {
        return false;
      }
    }
    return true;
  });

  filtered.sort((a, b) => {
    const aIsRejection = isRejectionLesson(a.record.content);
    const bIsRejection = isRejectionLesson(b.record.content);
    if (aIsRejection && !bIsRejection) return -1;
    if (!aIsRejection && bIsRejection) return 1;
    return 0;
  });

  return filtered.slice(0, limit).map((item) => item.record.content);
}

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
      const searchLimit = Math.max(limit * 10, 50);
      const results = await this.store.search({
        text: `${issue.rule} ${issue.filePath} ${issue.type} ${issue.message}`,
        scopes: ["workspace"],
        workspaceId: this.workspaceId,
        tags: [issue.rule, issue.filePath],
        limit: searchLimit
      });

      const rejectedPairs = collectRejectedPairs(results);
      return filterAndSortLessons(results, rejectedPairs, limit);
    } catch {
      return [];
    }
  }

  async recordHumanDecision(decision: HumanDecision): Promise<boolean> {
    const decisionTag = `decision:${decision.decision}:${decision.prUrl}`;
    const all = await this.store.list("workspace");
    const exists = all.some(
      (rec) =>
        rec.workspaceId === this.workspaceId &&
        Array.isArray(rec.tags) &&
        rec.tags.includes(decisionTag)
    );
    if (exists) {
      return false;
    }

    const isRejection = decision.decision === "rejected";
    const content = isRejection
      ? `[REJECTED_BY_PERSON] Rule ${decision.rule} in ${decision.filePath}: a person closed ${decision.prUrl} without merging. Reason: ${decision.reason || "No reason given."}`
      : `[MERGED_BY_PERSON] Rule ${decision.rule} in ${decision.filePath}: a person merged ${decision.prUrl}.`;

    await this.store.put({
      scope: "workspace",
      workspaceId: this.workspaceId,
      content,
      tags: [decisionTag, decision.rule, decision.filePath, decision.type],
      importance: isRejection ? 1 : 0.9
    });
    return true;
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
