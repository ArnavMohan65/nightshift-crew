import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ShiftStore } from "../persistence/shift-store.js";
import type { IssueExecutionRecord, ShiftState } from "../types.js";

export interface MergeGatePort {
  markReady(url: string): Promise<void>;
  markDraft(url: string): Promise<void>;
  hold(url: string, reasons: readonly string[]): Promise<void>;
}

const GITHUB_PR_URL_REGEX = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number }
) => Promise<{ stdout: string; stderr: string }>;

const defaultRun: ExecFileRunner = async (file, args, options) => {
  const { stdout, stderr } = await promisify(execFile)(file, [...args], options);
  return { stdout: String(stdout), stderr: String(stderr) };
};

export function createGitHubMergeGate(run: ExecFileRunner = defaultRun): MergeGatePort {
  const validateUrl = (url: string) => {
    if (!GITHUB_PR_URL_REGEX.test(url)) {
      throw new Error(`Invalid GitHub PR URL: ${url}`);
    }
  };

  return {
    async markReady(url: string): Promise<void> {
      validateUrl(url);
      await run("gh", ["pr", "ready", url], { timeout: 15000 });
    },
    async markDraft(url: string): Promise<void> {
      validateUrl(url);
      await run("gh", ["pr", "ready", url, "--undo"], { timeout: 15000 });
    },
    async hold(url: string, reasons: readonly string[]): Promise<void> {
      validateUrl(url);
      const text = [
        "**HOLD for human review**",
        "",
        "This PR has been flagged for human review due to the following risk criteria:",
        ...reasons.map((r) => `- ${r}`),
        "",
        "This PR will remain a draft until a person reviews it."
      ].join("\n");
      await run("gh", ["pr", "comment", url, "--body", text], { timeout: 15000 });
    }
  };
}

export function nextGateAction(
  item: Partial<IssueExecutionRecord>
): "ready" | "draft" | "hold" | undefined {
  if (item.status !== "pr_opened" || !item.prUrl) {
    return undefined;
  }

  const hasRiskFlags = Boolean(item.riskFlags && item.riskFlags.length > 0);
  if (hasRiskFlags) {
    if (item.mergeGate !== "hold") {
      return "hold";
    }
    return undefined;
  }

  const isAnalysisPassed =
    item.analysis?.status === "passed" && item.analysis.sha === item.commitSha;

  if (isAnalysisPassed) {
    if (item.mergeGate !== "ready") {
      return "ready";
    }
    return undefined;
  }

  if (item.mergeGate === "ready") {
    return "draft";
  }

  return undefined;
}

export async function applyMergeGate(
  state: ShiftState,
  store: ShiftStore,
  gate: MergeGatePort
): Promise<void> {
  for (const item of Object.values(state.issues)) {
    const action = nextGateAction(item);
    if (!action || !item.prUrl) {
      continue;
    }

    try {
      if (action === "hold") {
        if (item.mergeGate === "ready") {
          await gate.markDraft(item.prUrl);
        }
        await gate.hold(item.prUrl, item.riskFlags ?? []);
        item.mergeGate = "hold";
      } else if (action === "ready") {
        await gate.markReady(item.prUrl);
        item.mergeGate = "ready";
      } else if (action === "draft") {
        await gate.markDraft(item.prUrl);
        item.mergeGate = "draft";
      }

      store.saveState(state);
      store.log("INFO", "merge_gate", `Applied merge gate action ${action} for ${item.issueKey}`, {
        action,
        prUrl: item.prUrl
      }, { issueKey: item.issueKey });
    } catch {
      store.log("WARN", "merge_gate_failed", `Failed to apply merge gate for ${item.issueKey}`, {
        action,
        prUrl: item.prUrl
      }, { issueKey: item.issueKey });
    }
  }
}
