import type {
  IssueSeverity,
  IssueType,
  QualityGateCondition,
  SonarIssue,
  SonarSnapshot
} from "../types.js";

export interface SonarClientOptions {
  baseUrl: string;
  token?: string;
  organization?: string;
  fetchFn?: typeof fetch;
}

export interface SonarQubePort {
  fetchOpenIssues(projectKey: string, branch?: string): Promise<SonarIssue[]>;
  fetchSnapshot(projectKey: string, branch?: string): Promise<SonarSnapshot>;
  healthCheck(projectKey: string): Promise<{ ok: boolean; detail: string }>;
}

interface RawSonarIssue {
  key: string;
  rule: string;
  severity?: string;
  type?: string;
  component: string;
  line?: number;
  message: string;
  effort?: string;
  tags?: string[];
  status?: string;
}

interface RawSonarHotspot {
  key: string;
  ruleKey: string;
  vulnerabilityProbability?: string;
  component: string;
  line?: number;
  message: string;
  status?: string;
}

function normalizeComponentPath(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  if (component.startsWith(prefix)) {
    return component.slice(prefix.length);
  }
  const colonIdx = component.indexOf(":");
  return colonIdx >= 0 ? component.slice(colonIdx + 1) : component;
}

function normalizeSeverity(raw: string | undefined): IssueSeverity {
  switch (raw?.toUpperCase()) {
    case "BLOCKER":
      return "BLOCKER";
    case "CRITICAL":
    case "HIGH":
      return "CRITICAL";
    case "MAJOR":
    case "MEDIUM":
      return "MAJOR";
    case "MINOR":
    case "LOW":
      return "MINOR";
    default:
      return "INFO";
  }
}

function normalizeIssueType(raw: string | undefined): IssueType {
  switch (raw?.toUpperCase()) {
    case "VULNERABILITY":
      return "VULNERABILITY";
    case "SECURITY_HOTSPOT":
      return "SECURITY_HOTSPOT";
    case "BUG":
      return "BUG";
    default:
      return "CODE_SMELL";
  }
}

export class SonarQubeClient implements SonarQubePort {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly organization?: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: SonarClientOptions) {
    let normalized = options.baseUrl;
    while (normalized.endsWith("/")) {
      normalized = normalized.slice(0, -1);
    }
    this.baseUrl = normalized;
    this.token = options.token;
    this.organization = options.organization;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async requestJson<T>(endpoint: string, params: Record<string, string | undefined>): Promise<T> {
    const url = new URL(`${this.baseUrl}${endpoint}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, value);
      }
    }

    const headers: Record<string, string> = {
      Accept: "application/json"
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const response = await this.fetchFn(url, { method: "GET", headers });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `SonarQube API ${endpoint} failed with HTTP ${response.status}: ${body.slice(0, 240)}`
      );
    }

    return (await response.json()) as T;
  }

  async fetchOpenIssues(projectKey: string, branch?: string): Promise<SonarIssue[]> {
    const issuePayload = await this.requestJson<{ issues?: RawSonarIssue[] }>(
      "/api/issues/search",
      {
        componentKeys: projectKey,
        organization: this.organization,
        branch,
        statuses: "OPEN,CONFIRMED,REOPENED",
        types: "VULNERABILITY,BUG,CODE_SMELL",
        ps: "100"
      }
    );

    const mappedIssues: SonarIssue[] = (issuePayload.issues ?? []).map((item) => ({
      key: item.key,
      rule: item.rule,
      severity: normalizeSeverity(item.severity),
      type: normalizeIssueType(item.type),
      component: item.component,
      filePath: normalizeComponentPath(item.component, projectKey),
      line: item.line,
      message: item.message,
      effort: item.effort,
      tags: item.tags ?? [],
      status: item.status ?? "OPEN"
    }));

    const hotspots = await this.fetchOpenHotspotsSafe(projectKey, branch);
    return [...mappedIssues, ...hotspots];
  }

  private async fetchOpenHotspotsSafe(
    projectKey: string,
    branch?: string
  ): Promise<SonarIssue[]> {
    try {
      const hotspotPayload = await this.requestJson<{ hotspots?: RawSonarHotspot[] }>(
        "/api/hotspots/search",
        {
          projectKey,
          organization: this.organization,
          branch,
          status: "TO_REVIEW",
          ps: "50"
        }
      );

      return (hotspotPayload.hotspots ?? []).map((item) => ({
        key: item.key,
        rule: item.ruleKey,
        severity: normalizeSeverity(item.vulnerabilityProbability),
        type: "SECURITY_HOTSPOT" as const,
        component: item.component,
        filePath: normalizeComponentPath(item.component, projectKey),
        line: item.line,
        message: item.message,
        tags: ["security-hotspot"],
        status: item.status ?? "TO_REVIEW"
      }));
    } catch {
      return [];
    }
  }

  async fetchSnapshot(projectKey: string, branch?: string): Promise<SonarSnapshot> {
    const [gatePayload, measuresPayload, openIssues] = await Promise.all([
      this.requestJson<{
        projectStatus?: {
          status?: "OK" | "WARN" | "ERROR" | "NONE";
          conditions?: Array<{
            metricKey: string;
            status: "OK" | "WARN" | "ERROR";
            actualValue?: string;
            errorThreshold?: string;
          }>;
        };
      }>("/api/qualitygates/project_status", {
        projectKey,
        organization: this.organization,
        branch
      }),
      this.requestJson<{
        component?: {
          measures?: Array<{ metric: string; value?: string }>;
        };
      }>("/api/measures/component", {
        component: projectKey,
        organization: this.organization,
        branch,
        metricKeys:
          "bugs,vulnerabilities,security_hotspots,code_smells,coverage,duplicated_lines_density"
      }),
      this.fetchOpenIssues(projectKey, branch)
    ]);

    const measureMap = new Map<string, number>();
    for (const measure of measuresPayload.component?.measures ?? []) {
      const parsed = Number(measure.value);
      if (Number.isFinite(parsed)) {
        measureMap.set(measure.metric, parsed);
      }
    }

    const conditions: QualityGateCondition[] = (gatePayload.projectStatus?.conditions ?? []).map(
      (cond) => ({
        metricKey: cond.metricKey,
        status: cond.status,
        actualValue: cond.actualValue,
        errorThreshold: cond.errorThreshold
      })
    );

    return {
      capturedAt: new Date().toISOString(),
      projectKey,
      qualityGateStatus: gatePayload.projectStatus?.status ?? "NONE",
      conditions,
      metrics: {
        bugs: Math.trunc(measureMap.get("bugs") ?? 0),
        vulnerabilities: Math.trunc(measureMap.get("vulnerabilities") ?? 0),
        securityHotspots: Math.trunc(measureMap.get("security_hotspots") ?? 0),
        codeSmells: Math.trunc(measureMap.get("code_smells") ?? 0),
        coverage: measureMap.get("coverage"),
        duplicatedLinesDensity: measureMap.get("duplicated_lines_density")
      },
      openIssueCount: openIssues.length
    };
  }

  async healthCheck(projectKey: string): Promise<{ ok: boolean; detail: string }> {
    try {
      const snapshot = await this.fetchSnapshot(projectKey);
      return {
        ok: true,
        detail: `Connected to ${projectKey}: qualityGate=${snapshot.qualityGateStatus}, openIssues=${snapshot.openIssueCount}`
      };
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }
}
