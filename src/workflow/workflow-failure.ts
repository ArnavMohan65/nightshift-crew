import {
  TirionRunResultSchema,
  VerificationGateSchema,
  type SonarIssue
} from "../types.js";
import type { RemediationWorkflowResult } from "./remediation-workflow.js";

export interface WorkflowFailureRun {
  output?: unknown;
  steps?: readonly {
    nodeId: string;
    status: string;
    output?: unknown;
    error?: string;
  }[];
}

function redactToken(tok: string): string {
  if (!tok.includes("://")) return tok;
  const schemeIdx = tok.indexOf("://");
  const afterScheme = schemeIdx + 3;
  const slashIdx = tok.indexOf("/", afterScheme);
  const authorityEnd = slashIdx === -1 ? tok.length : slashIdx;
  const atIdx = tok.lastIndexOf("@", authorityEnd - 1);
  if (atIdx !== -1 && atIdx >= afterScheme) {
    return tok.slice(0, afterScheme) + "***" + tok.slice(atIdx);
  }
  return tok;
}

export function summarizeError(text: string): string {
  if (!text) return "";
  const tokens = text.split(/\s+/).filter(Boolean);
  const redacted = tokens.map(redactToken).join(" ");
  return redacted.slice(0, 300);
}

function extractErrorText(val: unknown): string | undefined {
  if (!val) return undefined;
  if (typeof val === "string") return val;
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.error === "string") return obj.error;
    if (typeof obj.message === "string") return obj.message;
  }
  return undefined;
}

function parseJson(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (typeof value === "object" && value !== null) {
    return value;
  }
  return undefined;
}

function lastSucceeded(
  steps: readonly { nodeId: string; status: string; output?: unknown }[] | undefined,
  nodeId: string
): Record<string, unknown> | undefined {
  const step = steps?.findLast((s) => s.nodeId === nodeId && s.status === "succeeded");
  if (!step || typeof step.output !== "object" || step.output === null) {
    return undefined;
  }
  const out = step.output as Record<string, unknown>;
  if (typeof out.content === "object" && out.content !== null) {
    return out.content as Record<string, unknown>;
  }
  return out;
}

function findFailureError(r: WorkflowFailureRun): string {
  const rawSteps = Array.isArray(r.steps) ? r.steps : [];
  const failedStep = rawSteps.find((s) => s.status === "failed") ?? rawSteps.find((s) => Boolean(s.error));
  const failedNodeId = failedStep?.nodeId || "workflow";
  const rawError =
    (failedStep ? extractErrorText(failedStep.error) || extractErrorText(failedStep.output) : undefined) ||
    extractErrorText(r.output) ||
    "Unknown workflow error";
  return `${failedNodeId} failed: ${summarizeError(rawError)}`;
}

function extractStepSummaries(steps: readonly { nodeId: string; status: string; output?: unknown }[]) {
  const prepOut = lastSucceeded(steps, "prepare_branch");
  const tirionOut = lastSucceeded(steps, "tirion_solver");
  const gateOut = lastSucceeded(steps, "verify_gate");

  const tirionData = TirionRunResultSchema.partial().safeParse(parseJson(tirionOut?.tirionJson)).data ?? {};
  const gateData = VerificationGateSchema.partial().safeParse(parseJson(gateOut?.gateJson)).data ?? {};
  const rawGateFiles = parseJson(gateOut?.changedFilesJson);
  const gateChangedFiles = Array.isArray(rawGateFiles)
    ? rawGateFiles.filter((f): f is string => typeof f === "string")
    : undefined;

  const tirionAttempt = typeof tirionOut?.attempt === "number" ? tirionOut.attempt : undefined;
  const gateAttempt = typeof gateOut?.attempt === "number" ? gateOut.attempt : undefined;

  return {
    branchName: typeof prepOut?.branchName === "string" ? prepOut.branchName : "",
    tirionData,
    gateData,
    attempts: Math.max(1, gateAttempt ?? tirionAttempt ?? 1),
    changedFiles: gateChangedFiles ?? tirionData.changedFiles ?? []
  };
}

export function describeWorkflowFailure(
  run: WorkflowFailureRun,
  issue: SonarIssue
): RemediationWorkflowResult {
  const rawSteps = Array.isArray(run.steps) ? run.steps : [];
  const escalationReason = findFailureError(run);
  const stepData = extractStepSummaries(rawSteps);

  return {
    issueKey: issue.key,
    outcome: "escalated",
    attempts: stepData.attempts,
    branchName: stepData.branchName,
    changedFiles: stepData.changedFiles,
    diffAddedLines: stepData.tirionData.diffAddedLines ?? 0,
    diffDeletedLines: stepData.tirionData.diffDeletedLines ?? 0,
    vortexUsed: stepData.gateData.vortexReady ?? false,
    testsPassed: stepData.gateData.testsPassed ?? false,
    secretsClean: stepData.gateData.secretsClean ?? false,
    summary: escalationReason,
    escalationReason,
    branchDiscarded: false
  };
}
