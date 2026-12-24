import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseEnv, promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const projectKey = "ArnavMohan65_zod-pilot";
const organization = "arnavmohan65";
const branch = "main";

const git = async (...args) =>
  (
    await execFileAsync("git", args, {
      cwd: path.join(root, "target"),
      timeout: 15000
    })
  ).stdout.trim();

function classifyPath(file) {
  const normalized = file.replaceAll("\\", "/");
  let track = "other";
  if (normalized.startsWith("src/v4/")) {
    track = "v4";
  } else if (normalized.startsWith("src/v3/")) {
    track = "v3";
  }

  const isTest =
    normalized.includes("/tests/") ||
    normalized.includes("/__tests__/") ||
    normalized.endsWith(".test.ts") ||
    normalized.endsWith(".spec.ts");
  const isSourceTs = normalized.endsWith(".ts") && !normalized.endsWith(".d.ts");
  const kind = isTest ? "tests" : isSourceTs ? "implementation" : "other";

  const segments = normalized.split("/");
  const directory = segments.length > 1 ? segments.slice(0, Math.min(3, segments.length - 1)).join("/") : ".";

  return { track, kind, directory, isSourceTs, isTest };
}

function exclusionReasonsFor(item, trackedAll) {
  const reasons = [];
  if (!item.componentMatchesProject) {
    reasons.push("foreign_project_component");
  }
  if (!trackedAll.has(item.file)) {
    reasons.push("untracked_path");
  }
  if (item.track !== "v4") {
    reasons.push(`non_v4_track:${item.track}`);
  }
  if (item.kind === "tests") {
    reasons.push("test_file");
  } else if (!item.isSourceTs) {
    reasons.push("non_ts_implementation");
  }
  if (!item.line) {
    reasons.push("missing_line_number");
  }
  return reasons;
}

function countBy(items, keyFn) {
  const counts = {};
  for (const item of items) {
    const k = String(keyFn(item));
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
}

async function main() {
  const localHead = await git("rev-parse", "refs/heads/main");
  const trackedAll = new Set(
    (await git("ls-files"))
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
  );

  const envText = await readFile(path.join(root, "../nightshift-crew/.env"), "utf8");
  const token = process.env.SONAR_TOKEN || parseEnv(envText).SONAR_TOKEN;

  async function get(endpoint, params = {}, includeBranch = true) {
    const url = new URL(`/api/${endpoint}`, "https://sonarcloud.io");
    const query = includeBranch ? { branch, ...params } : { ...params };
    url.search = new URLSearchParams(
      Object.entries(query).filter(([, v]) => v !== undefined && v !== "")
    );
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    if (!response.ok) {
      throw new Error(`${endpoint} returned HTTP ${response.status}`);
    }
    return response.json();
  }

  async function getOptional(endpoint, params = {}, includeBranch = true) {
    try {
      return { ok: true, data: await get(endpoint, params, includeBranch) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  const latestAnalysis = async () =>
    (await get("project_analyses/search", { project: projectKey, ps: 10 })).analyses ?? [];

  const analysesBefore = await latestAnalysis();
  const currentAnalysis = analysesBefore[0];
  if (!currentAnalysis) {
    throw new Error("No main analysis found on SonarCloud");
  }

  const [branchesRes, gateRes, measuresRes, settingsRes] = await Promise.all([
    getOptional("project_branches/list", { project: projectKey }, false),
    get("qualitygates/project_status", { projectKey }),
    get("measures/component", {
      component: projectKey,
      metricKeys:
        "bugs,vulnerabilities,security_hotspots,code_smells,ncloc,coverage,duplicated_lines_density,sqale_index,reliability_rating,security_rating,sqale_rating"
    }),
    getOptional(
      "settings/values",
      {
        component: projectKey,
        keys: "sonar.autoscan.enabled,sonar.leak.period,sonar.newCodeDefinition.type,sonar.newCodeDefinition.value"
      },
      false
    )
  ]);

  // Paginated fetch of ALL open issues (VULNERABILITY, BUG, CODE_SMELL)
  const rawIssues = [];
  let expectedTotal = 0;
  for (let page = 1; ; page += 1) {
    const payload = await get("issues/search", {
      componentKeys: projectKey,
      organization,
      types: "VULNERABILITY,BUG,CODE_SMELL",
      statuses: "OPEN,CONFIRMED,REOPENED",
      ps: 100,
      p: page
    });
    const batch = payload.issues ?? [];
    expectedTotal = payload.paging?.total ?? batch.length;
    rawIssues.push(...batch);
    if (rawIssues.length >= expectedTotal) {
      break;
    }
    if (batch.length === 0 || page >= 100) {
      throw new Error(
        `Incomplete issue pagination: collected ${rawIssues.length} of ${expectedTotal}`
      );
    }
  }

  // Paginated fetch of open security hotspots
  const rawHotspots = [];
  const hotspotRes = await getOptional("hotspots/search", {
    projectKey,
    organization,
    status: "TO_REVIEW",
    ps: 100,
    p: 1
  });
  if (hotspotRes.ok) {
    rawHotspots.push(...(hotspotRes.data.hotspots ?? []));
  }

  // Verify analysis did not shift mid-collection
  const analysesAfter = await latestAnalysis();
  if (analysesAfter[0]?.key !== currentAnalysis.key) {
    throw new Error("Analysis changed during collection. Rerun.");
  }

  const classified = rawIssues.map((issue) => {
    const componentMatchesProject = issue.component.startsWith(`${projectKey}:`);
    const file = componentMatchesProject
      ? issue.component.slice(projectKey.length + 1)
      : issue.component;
    const { track, kind, directory, isSourceTs, isTest } = classifyPath(file);
    const entry = {
      key: issue.key,
      type: issue.type,
      rule: issue.rule,
      severity: issue.severity,
      status: issue.status,
      effort: issue.effort ?? null,
      file,
      line: issue.line ?? null,
      message: issue.message,
      track,
      kind,
      directory,
      isTracked: trackedAll.has(file),
      isSourceTs,
      isTest,
      componentMatchesProject
    };
    const exclusionReasons = exclusionReasonsFor(entry, trackedAll);
    return {
      key: entry.key,
      type: entry.type,
      rule: entry.rule,
      severity: entry.severity,
      effort: entry.effort,
      file: entry.file,
      line: entry.line,
      message: entry.message,
      track: entry.track,
      kind: entry.kind,
      directory: entry.directory,
      isTracked: entry.isTracked,
      eligible: exclusionReasons.length === 0,
      exclusionReasons
    };
  });

  const eligible = classified.filter((item) => item.eligible);
  const excluded = classified.filter((item) => !item.eligible);

  const measures = Object.fromEntries(
    (measuresRes.component?.measures ?? []).map((m) => [m.metric, m.value])
  );

  const summary = {
    capturedAt: new Date().toISOString(),
    projectKey,
    organization,
    branch,
    localMainHead: localHead,
    analysisMatchesLocalMain: currentAnalysis.revision === localHead,
    currentAnalysis: {
      key: currentAnalysis.key,
      date: currentAnalysis.date,
      revision: currentAnalysis.revision ?? null,
      projectVersion: currentAnalysis.projectVersion ?? null,
      events: currentAnalysis.events ?? []
    },
    analysisHistoryCount: analysesBefore.length,
    branches: branchesRes.ok ? branchesRes.data.branches : { error: branchesRes.error },
    settings: settingsRes.ok ? settingsRes.data.settings : { error: settingsRes.error },
    qualityGate: gateRes.projectStatus,
    measures,
    pagination: {
      expectedTotal,
      collected: rawIssues.length,
      complete: rawIssues.length === expectedTotal,
      openHotspots: rawHotspots.length
    },
    breakdowns: {
      byType: countBy(classified, (i) => i.type),
      bySeverity: countBy(classified, (i) => i.severity),
      byTrack: countBy(classified, (i) => i.track),
      byKind: countBy(classified, (i) => i.kind),
      byTracked: countBy(classified, (i) => (i.isTracked ? "tracked" : "untracked")),
      byDirectory: countBy(classified, (i) => i.directory),
      byRuleAll: countBy(classified, (i) => i.rule),
      byRuleEligible: countBy(eligible, (i) => i.rule),
      byExclusionReason: countBy(
        excluded.flatMap((i) => i.exclusionReasons),
        (r) => r
      )
    },
    counts: {
      totalOpenIssues: classified.length,
      eligibleV4Source: eligible.length,
      excluded: excluded.length,
      openHotspots: rawHotspots.length
    },
    eligibleCandidates: eligible,
    sampleExcluded: excluded.slice(0, 15)
  };

  const outputPath = path.join(root, "state", `sonar-inventory-${Date.now()}.json`);
  await writeFile(outputPath, `${JSON.stringify(summary, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600
  });

  console.log("=== ZOD PILOT SONARCLOUD BASELINE ===");
  console.log(`Project:   ${projectKey} (${organization})`);
  console.log(`Local SHA: ${localHead} (matches analysis: ${summary.analysisMatchesLocalMain})`);
  console.log(`Analysis:  ${currentAnalysis.key} @ ${currentAnalysis.date} (history=${analysesBefore.length})`);
  console.log(`Gate:      ${JSON.stringify(gateRes.projectStatus)}`);
  console.log(`Settings:  ${JSON.stringify(summary.settings)}`);
  console.log(`Measures:  ${JSON.stringify(measures)}`);
  console.log(`Counts:    ${JSON.stringify(summary.counts)}`);
  console.log(`By Type:   ${JSON.stringify(summary.breakdowns.byType)}`);
  console.log(`By Track:  ${JSON.stringify(summary.breakdowns.byTrack)}`);
  console.log(`By Kind:   ${JSON.stringify(summary.breakdowns.byKind)}`);
  console.log(`By Dir:    ${JSON.stringify(summary.breakdowns.byDirectory)}`);
  console.log(`Exclusions:${JSON.stringify(summary.breakdowns.byExclusionReason)}`);
  console.log(`Eligible:  ${JSON.stringify(eligible.map((e) => ({ key: e.key, rule: e.rule, severity: e.severity, file: e.file, line: e.line, message: e.message })), null, 2)}`);
  console.log(`Saved to:  ${outputPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error), error?.cause?.code ?? "");
  process.exitCode = 1;
});
