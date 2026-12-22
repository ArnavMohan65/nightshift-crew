import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RemediationMemory } from "../persistence/remediation-memory.js";
import type { ShiftStore } from "../persistence/shift-store.js";

export interface HumanDecision {
  prUrl: string;
  rule: string;
  filePath: string;
  type: string;
  decision: "merged" | "rejected";
  reason: string;
}

export interface DecisionPort {
  list(): Promise<HumanDecision[]>;
}

export type ExecFileRunner = (
  file: string,
  args: string[],
  options: { cwd: string; timeout: number; maxBuffer: number }
) => Promise<{ stdout: string | Buffer }>;

const GhCommentSchema = z.object({
  authorAssociation: z.string(),
  body: z.string()
});

const GhPrSchema = z.object({
  url: z.string(),
  headRefName: z.string(),
  isCrossRepository: z.boolean(),
  mergedAt: z.string().nullable().optional(),
  body: z.string(),
  comments: z.array(GhCommentSchema).optional()
});

const GITHUB_PR_URL_REGEX = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/;
const ALLOWED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function cleanCell(cell: string): string {
  let val = cell.trim();
  if (val.startsWith("`") && val.endsWith("`") && val.length >= 2) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function parseTableCell(
  header: string,
  val: string,
  acc: { rule?: string; type?: string; filePath?: string }
): void {
  if (header === "**Rule**") {
    acc.rule = cleanCell(val);
  } else if (header === "**Type / Severity**") {
    acc.type = cleanCell(val).split("/")[0]?.trim();
  } else if (header === "**Target File**") {
    acc.filePath = cleanCell(val).replace(/:\d+$/, "").trim();
  }
}

function parseTableLine(
  line: string,
  acc: { rule?: string; type?: string; filePath?: string }
): void {
  const cells = line.split("|").map((c) => c.trim());
  if (cells.length >= 3 && cells[1] && cells[2]) {
    parseTableCell(cells[1], cells[2], acc);
  }
}

function extractTableData(body: string): { rule?: string; type?: string; filePath?: string } {
  const acc: { rule?: string; type?: string; filePath?: string } = {};
  for (const line of body.split(/\r?\n/)) {
    parseTableLine(line, acc);
  }
  return acc;
}

function sanitizeReasonText(text: string): string {
  const chars = Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 ? " " : char;
  });
  return chars.join("").replace(/\s+/g, " ").trim().slice(0, 300);
}

function extractReason(comments?: z.infer<typeof GhCommentSchema>[]): string {
  if (!comments || comments.length === 0) {
    return "";
  }
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    if (c && ALLOWED_ASSOCIATIONS.has(c.authorAssociation)) {
      return sanitizeReasonText(c.body);
    }
  }
  return "";
}

function parseSinglePr(item: unknown): HumanDecision | undefined {
  const parsed = GhPrSchema.safeParse(item);
  if (!parsed.success) {
    return undefined;
  }
  const pr = parsed.data;
  if (pr.isCrossRepository || !pr.headRefName.startsWith("nightshift/sonar-") || !GITHUB_PR_URL_REGEX.test(pr.url)) {
    return undefined;
  }
  const { rule, type, filePath } = extractTableData(pr.body);
  if (!rule || !type || !filePath) {
    return undefined;
  }
  const decision: "merged" | "rejected" = pr.mergedAt ? "merged" : "rejected";
  const reason = extractReason(pr.comments);
  return { prUrl: pr.url, rule, filePath, type, decision, reason };
}

export function parseDecisions(raw: unknown): HumanDecision[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const results: HumanDecision[] = [];
  for (const item of raw) {
    const decision = parseSinglePr(item);
    if (decision) {
      results.push(decision);
    }
  }
  return results;
}

const execFileAsync = promisify(execFile);

const defaultRunner: ExecFileRunner = async (file, args, options) => {
  return execFileAsync(file, args, options);
};

export function createGitHubDecisions(
  repoPath: string,
  run: ExecFileRunner = defaultRunner
): DecisionPort {
  return {
    async list(): Promise<HumanDecision[]> {
      const args = [
        "pr",
        "list",
        "--state",
        "closed",
        "--limit",
        "50",
        "--json",
        "url,headRefName,isCrossRepository,mergedAt,body,comments"
      ];
      const { stdout } = await run("gh", args, {
        cwd: repoPath,
        timeout: 15000,
        maxBuffer: 10 * 1024 * 1024
      });
      const rawText = typeof stdout === "string" ? stdout : stdout.toString("utf-8");
      return parseDecisions(JSON.parse(rawText));
    }
  };
}

export async function learnFromDecisions(
  port: DecisionPort,
  memory: RemediationMemory,
  store: ShiftStore
): Promise<void> {
  try {
    const decisions = await port.list();
    let newMerged = 0;
    let newRejected = 0;
    for (const d of decisions) {
      const recorded = await memory.recordHumanDecision(d);
      if (recorded) {
        if (d.decision === "merged") {
          newMerged++;
        } else {
          newRejected++;
        }
      }
    }
    if (newMerged > 0 || newRejected > 0) {
      store.log(
        "INFO",
        "human_decisions",
        `Learned ${newMerged} merged and ${newRejected} rejected human decisions from GitHub PRs.`,
        { mergedCount: newMerged, rejectedCount: newRejected }
      );
    }
  } catch {
    store.log("WARN", "human_decisions_failed", "Failed to learn human decisions from GitHub PRs.");
  }
}
