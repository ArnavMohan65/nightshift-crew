import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import type { SonarQubePort } from "../src/integrations/sonarqube.js";
import type { SonarIssue, SonarSnapshot } from "../src/types.js";

export function createDeterministicProvider(): ModelProvider {
  return {
    id: "mock-gemini",
    supports: ["text"],
    generate: async (request: ModelRequest): Promise<ModelResponse> => {
      const system = request.messages.find((msg) => msg.role === "system")?.content ?? "";
      const text = typeof system === "string" ? system : "";

      if (text.includes("Triage & Planning Agent")) {
        return {
          model: "mock-gemini",
          content: JSON.stringify({
            selectedIssueKey: "ISSUE-1",
            action: "REMEDIATE",
            rationale: "High-priority security issue suitable for isolated overnight fix.",
            targetFile: "src/hash.mjs",
            proposedFixSummary: "Replace weak MD5 algorithm with SHA-256.",
            testStrategy: "Run check.mjs verification suite.",
            estimatedRisk: "LOW"
          }),
          finishReason: "stop"
        };
      }

      if (text.includes("Security & Quality Gate Verifier")) {
        const userText = request.messages
          .filter((msg) => msg.role === "user")
          .map((msg) => (typeof msg.content === "string" ? msg.content : ""))
          .join("\n");
        const testsFailed = userText.includes('"testsPassed":false');
        return {
          model: "mock-gemini",
          content: JSON.stringify({
            decision: testsFailed ? "RETRY" : "APPROVED",
            confidence: "HIGH",
            reasoning: testsFailed
              ? "Tests failed on first attempt; requesting clean retry."
              : "Tests passed, secrets clean, blast radius within policy.",
            retryFeedback: testsFailed ? "Remove BROKEN marker and implement safe SHA-256 fix." : "",
            prTitle: "fix(security): replace weak MD5 hashing with SHA-256",
            prRiskNotes: "Low risk; isolated constant update."
          }),
          finishReason: "stop"
        };
      }

      return {
        model: "mock-gemini",
        content:
          "Overnight remediation completed cleanly. Verified security patches were committed on isolated branches with zero regressions.",
        finishReason: "stop"
      };
    }
  };
}

export function createFakeSonar(issues: SonarIssue[]): SonarQubePort {
  const snapshot = (): SonarSnapshot => ({
    capturedAt: new Date().toISOString(),
    projectKey: "demo-target",
    qualityGateStatus: "ERROR",
    conditions: [],
    metrics: {
      bugs: 1,
      vulnerabilities: issues.length,
      securityHotspots: 1,
      codeSmells: 2
    },
    openIssueCount: issues.length
  });

  return {
    fetchScan: async () => ({ snapshot: snapshot(), openIssues: issues }),
    healthCheck: async () => ({ ok: true, detail: "mock ok" })
  };
}
