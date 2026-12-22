import { z } from "zod";

export const IssueSeveritySchema = z.enum([
  "BLOCKER",
  "CRITICAL",
  "MAJOR",
  "MINOR",
  "INFO"
]);
export type IssueSeverity = z.infer<typeof IssueSeveritySchema>;

export const IssueTypeSchema = z.enum([
  "VULNERABILITY",
  "SECURITY_HOTSPOT",
  "BUG",
  "CODE_SMELL"
]);
export type IssueType = z.infer<typeof IssueTypeSchema>;

export const SonarIssueSchema = z.object({
  key: z.string().min(1),
  rule: z.string().min(1),
  severity: IssueSeveritySchema,
  type: IssueTypeSchema,
  component: z.string().min(1),
  filePath: z.string().min(1),
  line: z.number().int().positive().optional(),
  message: z.string().min(1),
  effort: z.string().optional(),
  tags: z.array(z.string()).default([]),
  status: z.string().default("OPEN")
});
export type SonarIssue = z.infer<typeof SonarIssueSchema>;

export const QualityGateConditionSchema = z.object({
  metricKey: z.string(),
  status: z.enum(["OK", "WARN", "ERROR"]),
  actualValue: z.string().optional(),
  errorThreshold: z.string().optional()
});
export type QualityGateCondition = z.infer<typeof QualityGateConditionSchema>;

export const SonarSnapshotSchema = z.object({
  capturedAt: z.string(),
  projectKey: z.string(),
  qualityGateStatus: z.enum(["OK", "WARN", "ERROR", "NONE"]),
  conditions: z.array(QualityGateConditionSchema),
  metrics: z.object({
    bugs: z.number().int().nonnegative(),
    vulnerabilities: z.number().int().nonnegative(),
    securityHotspots: z.number().int().nonnegative(),
    codeSmells: z.number().int().nonnegative(),
    coverage: z.number().min(0).max(100).optional(),
    duplicatedLinesDensity: z.number().min(0).max(100).optional()
  }),
  hotspotsUnavailable: z.boolean().optional(),
  openIssueCount: z.number().int().nonnegative()
});
export type SonarSnapshot = z.infer<typeof SonarSnapshotSchema>;

export const RemediationPlanSchema = z.object({
  selectedIssueKey: z.string().nullable(),
  action: z.enum(["REMEDIATE", "SKIP_ALL"]),
  rationale: z.string(),
  targetFile: z.string().nullable(),
  proposedFixSummary: z.string(),
  testStrategy: z.string(),
  estimatedRisk: z.enum(["LOW", "MEDIUM", "HIGH"])
});
export type RemediationPlan = z.infer<typeof RemediationPlanSchema>;

export const TirionRunResultSchema = z.object({
  exitCode: z.number().int(),
  timedOut: z.boolean(),
  durationMs: z.number().nonnegative(),
  summary: z.string(),
  resultFilePath: z.string().optional(),
  jsonlLogPath: z.string().optional(),
  vortexEnabled: z.boolean(),
  changedFiles: z.array(z.string()),
  diffAddedLines: z.number().int().nonnegative(),
  diffDeletedLines: z.number().int().nonnegative(),
  stderrSnippet: z.string().default("")
});
export type TirionRunResult = z.infer<typeof TirionRunResultSchema>;

export const VerificationGateSchema = z.object({
  reviewedTree: z.string().optional(),
  workerSucceeded: z.boolean().optional(),
  testsPassed: z.boolean(),
  testOutputSnippet: z.string(),
  secretsClean: z.boolean(),
  secretScanOutput: z.string(),
  blastRadiusOk: z.boolean(),
  blastRadiusViolations: z.array(z.string()),
  vortexReady: z.boolean(),
  sonarCheckSummary: z.string(),
  diffSummary: z.string(),
  riskFlags: z.array(z.string()).optional()
});
export type VerificationGateResult = z.infer<typeof VerificationGateSchema>;

export const VerifierVerdictSchema = z.object({
  decision: z.enum(["APPROVED", "RETRY", "ESCALATE"]),
  confidence: z.enum(["HIGH", "MEDIUM", "LOW"]),
  reasoning: z.string(),
  retryFeedback: z.string().default(""),
  prTitle: z.string().default(""),
  prRiskNotes: z.string().default("")
});
export type VerifierVerdict = z.infer<typeof VerifierVerdictSchema>;

export type IssueOutcomeStatus =
  | "in_progress"
  | "pr_opened"
  | "verified_local"
  | "escalated"
  | "skipped";

export interface IssueExecutionRecord {
  issueKey: string;
  rule: string;
  severity: IssueSeverity;
  type: IssueType;
  filePath: string;
  line?: number;
  message: string;
  threadId: string;
  status: IssueOutcomeStatus;
  attempts: number;
  lessonsRecalled?: number;
  branchName?: string;
  branchDiscarded?: boolean;
  prUrl?: string;
  analysis?: import("./integrations/pr-analysis.js").PrAnalysis;
  commitSha?: string;
  riskFlags?: string[];
  mergeGate?: "draft" | "ready" | "hold";
  changedFiles: string[];
  diffAddedLines: number;
  diffDeletedLines: number;
  vortexUsed: boolean;
  testsPassed: boolean;
  secretsClean: boolean;
  summary: string;
  escalationReason?: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface CrashRecoveryEvent {
  detectedAt: string;
  resumedThreadId: string | null;
  previouslyCompletedCount: number;
  note: string;
}

export interface ShiftState {
  shiftId: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  deadlineAt?: string;
  createPullRequests?: boolean;
  baseBranch?: string;
  status: "running" | "completed" | "drained" | "failed";
  projectKey: string;
  targetRepoPath: string;
  model: string;
  dryRun: boolean;
  baselineSnapshot?: SonarSnapshot;
  finalSnapshot?: SonarSnapshot;
  issues: Record<string, IssueExecutionRecord>;
  crashRecoveries: CrashRecoveryEvent[];
  idleReview?: "off" | "inspect" | "test";
  review?: import("./runner/review.js").ReviewSnapshot;
  reviewFailures?: number;
  reviewUnavailable?: boolean;
  scanFailures?: number;
  cyclesCompleted: number;
  totalTirionInvocations: number;
  totalTestsRun: number;
}

export interface ShiftLogEntry {
  timestamp: string;
  level: "INFO" | "WARN" | "ERROR";
  phase: string;
  shiftId: string;
  issueKey?: string;
  threadId?: string;
  message: string;
  data?: Record<string, unknown>;
}
