import { describe, expect, it, vi } from "vitest";
import { SonarQubeClient } from "../src/integrations/sonarqube.js";

function createMockFetch(handlers: Record<string, unknown>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const payload = handlers[url.pathname];
    if (!payload) {
      return new Response("not found", { status: 404 });
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;
}

describe("integrations/sonarqube", () => {
  it("fetches and normalizes open issues, hotspots, quality gate, and metrics", async () => {
    const fetchFn = vi.fn(
      createMockFetch({
        "/api/issues/search": {
          issues: [
            {
              key: "ISSUE-1",
              rule: "typescript:S3649",
              severity: "BLOCKER",
              type: "VULNERABILITY",
              component: "acme_api:src/auth.ts",
              line: 18,
              message: "Unsanitized user input reaches SQL query.",
              tags: ["cwe", "owasp-a1"],
              status: "OPEN"
            }
          ]
        },
        "/api/hotspots/search": {
          hotspots: [
            {
              key: "HOTSPOT-1",
              ruleKey: "typescript:S4790",
              vulnerabilityProbability: "HIGH",
              component: "acme_api:src/hash.ts",
              line: 9,
              message: "Weak hashing algorithm MD5 used.",
              status: "TO_REVIEW"
            }
          ]
        },
        "/api/qualitygates/project_status": {
          projectStatus: {
            status: "ERROR",
            conditions: [
              {
                metricKey: "new_vulnerabilities",
                status: "ERROR",
                actualValue: "1",
                errorThreshold: "0"
              }
            ]
          }
        },
        "/api/measures/component": {
          component: {
            measures: [
              { metric: "bugs", value: "2" },
              { metric: "vulnerabilities", value: "1" },
              { metric: "security_hotspots", value: "1" },
              { metric: "code_smells", value: "7" },
              { metric: "coverage", value: "84.5" }
            ]
          }
        }
      })
    );
    const client = new SonarQubeClient({
      baseUrl: "https://sonarcloud.io",
      token: "test-token",
      organization: "acme",
      fetchFn
    });

    const { snapshot, openIssues: issues } = await client.fetchScan("acme_api", "main");
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      key: "ISSUE-1",
      filePath: "src/auth.ts",
      type: "VULNERABILITY",
      severity: "BLOCKER"
    });
    expect(issues[1]).toMatchObject({
      key: "HOTSPOT-1",
      filePath: "src/hash.ts",
      type: "SECURITY_HOTSPOT",
      severity: "CRITICAL"
    });

    expect(snapshot.qualityGateStatus).toBe("ERROR");
    expect(snapshot.metrics.vulnerabilities).toBe(1);
    expect(snapshot.metrics.securityHotspots).toBe(1);
    expect(snapshot.metrics.bugs).toBe(2);
    expect(snapshot.metrics.coverage).toBe(84.5);
    expect(snapshot.openIssueCount).toBe(2);

    const health = await client.healthCheck("acme_api");
    expect(health.ok).toBe(true);
  });

  it("reports failure cleanly in healthCheck on HTTP error", async () => {
    const client = new SonarQubeClient({
      baseUrl: "https://sonarcloud.io",
      fetchFn: createMockFetch({})
    });
    const health = await client.healthCheck("missing");
    expect(health.ok).toBe(false);
    expect(health.detail).toContain("404");
  });
});
