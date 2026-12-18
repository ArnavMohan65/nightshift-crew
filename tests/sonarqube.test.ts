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

it("retrieves later pages and flags missing hotspot access", async () => {
  const client = new SonarQubeClient({ baseUrl: "https://sonarcloud.io", fetchFn: async input => {
    const url = new URL(String(input));
    if (url.pathname.includes("hotspots")) return new Response(null, { status: 403 });
    if (url.pathname.includes("issues")) return Response.json({ paging: { total: 2 },
      issues: [{ key: url.searchParams.get("p"), component: "p:a.js" }] });
    return Response.json({});
  } });
  const scan = await client.fetchScan("p");
  expect(scan.openIssues.map(issue => issue.key)).toEqual(["1", "2"]);
  expect(scan.snapshot.hotspotsUnavailable).toBe(true);
});

it("scopes PR findings to the reviewed pull request", async () => {
  const client = new SonarQubeClient({ baseUrl: "https://sonarcloud.io", fetchFn: async input => {
    expect(new URL(String(input)).searchParams.get("pullRequest")).toBe("9");
    return Response.json({ issues: [{ rule: "js:S1", component: "demo:file.js", line: 9 }] });
  } });
  expect(await client.prFindings("demo", "9")).toEqual(["js:S1 at file.js:9"]);
});

it("loads project-scoped SonarCloud pull request evidence", async () => {
  const client = new SonarQubeClient({ baseUrl: "https://sonarcloud.io", fetchFn: async input => {
    const url = new URL(String(input));
    expect(url.pathname).toBe("/api/project_pull_requests/list");
    expect(url.searchParams.get("project")).toBe("demo");
    return Response.json({ pullRequests: [{ key: "3" }] });
  } });
  expect(await client.pullRequests("demo")).toEqual([{ key: "3" }]);
});
