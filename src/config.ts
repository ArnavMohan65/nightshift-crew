import path from "node:path";
import { z } from "zod";
import "dotenv/config";

export const GuardrailConfigSchema = z.object({
  maxPrsPerShift: z.number().int().positive().max(50).default(10),
  maxFilesPerPr: z.number().int().positive().max(25).default(5),
  maxDiffLines: z.number().int().positive().max(2000).default(250),
  maxRetriesPerIssue: z.number().int().min(1).max(5).default(2),
  forbiddenPaths: z
    .array(z.string())
    .default([".env", ".github/workflows/", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"])
});
export type GuardrailConfig = z.infer<typeof GuardrailConfigSchema>;

export const NightShiftConfigSchema = z.object({
  model: z.string().min(1).default("gemini:gemini-3.5-flash"),
  geminiApiKey: z.string().optional(),
  sonarToken: z.string().optional(),
  sonarCloudRegion: z.enum(["eu", "us"]).default("eu"),
  sonarOrganization: z.string().default(""),
  sonarProjectKey: z.string().default(""),
  sonarBaseUrl: z.string().url().default("https://sonarcloud.io"),
  targetRepoPath: z.string().min(1),
  targetBaseBranch: z.string().min(1).default("main"),
  targetTestCommand: z.string().min(1).default("npm test"),
  tirionBin: z.string().min(1).default("tirion"),
  tirionProviderProfile: z.string().optional(),
  tirionBaseModel: z.string().optional(),
  tirionTimeoutSeconds: z.number().int().min(30).max(1800).default(300),
  tirionMode: z.enum(["build", "plan", "ask"]).default("build"),
  durationMinutes: z.number().min(0.1).max(1440).default(360),
  pollIntervalSeconds: z.number().min(1).max(3600).default(300),
  runsDir: z.string().min(1).default("runs"),
  stateDir: z.string().min(1).default(".nightshift"),
  idleReview: z.enum(["off", "inspect", "test"]).default("off"),
  issueKeys: z.array(z.string().min(1)).optional(),
  dryRun: z.boolean().default(false),
  createPullRequests: z.boolean().default(true),
  guardrails: GuardrailConfigSchema
});
export type NightShiftConfig = z.infer<typeof NightShiftConfigSchema>;

function parseNumberEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return fallback;
}

export function parseIssueKeys(raw: string | undefined): string[] | undefined {
  if (!raw || raw.trim() === "") {
    return undefined;
  }
  const keys = Array.from(
    new Set(
      raw
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    )
  );
  return keys.length > 0 ? keys : undefined;
}

export interface ConfigOverrides {
  targetRepoPath?: string;
  sonarProjectKey?: string;
  sonarOrganization?: string;
  model?: string;
  durationMinutes?: number;
  pollIntervalSeconds?: number;
  maxPrsPerShift?: number;
  idleReview?: NightShiftConfig["idleReview"];
  issueKeys?: string[];
  dryRun?: boolean;
  createPullRequests?: boolean;
  runsDir?: string;
  stateDir?: string;
  tirionBin?: string;
  tirionProviderProfile?: string;
  tirionBaseModel?: string;
}

function inferTirionDefaults(modelSpec: string): { profile?: string; baseModel?: string } {
  const colonIdx = modelSpec.indexOf(":");
  if (colonIdx <= 0) {
    return {};
  }
  const vendor = modelSpec.slice(0, colonIdx).toLowerCase();
  const model = modelSpec.slice(colonIdx + 1);
  if (!model) {
    return {};
  }
  const profileMap: Record<string, string> = {
    gemini: "google",
    google: "google",
    openai: "openai",
    anthropic: "anthropic",
    claude: "anthropic",
    openrouter: "openrouter",
    groq: "groq"
  };
  return {
    profile: profileMap[vendor],
    baseModel: model
  };
}

export function loadConfig(
  overrides: ConfigOverrides = {},
  env: NodeJS.ProcessEnv = process.env
): NightShiftConfig {
  const cwd = process.cwd();
  const targetRepoPath = path.resolve(
    overrides.targetRepoPath ?? env.TARGET_REPO_PATH ?? cwd
  );
  const runsDir = path.resolve(overrides.runsDir ?? env.NIGHTSHIFT_RUNS_DIR ?? "runs");
  const stateDir = path.resolve(overrides.stateDir ?? env.NIGHTSHIFT_STATE_DIR ?? ".nightshift");

  const cloudRegion = env.SONAR_CLOUD_REGION === "us" ? "us" : "eu";
  const defaultSonarBaseUrl =
    cloudRegion === "us" ? "https://sonarqube.us" : "https://sonarcloud.io";

  const resolvedModel = overrides.model ?? env.OMEGA_MODEL ?? "gemini:gemini-3.5-flash";
  const inferredTirion = inferTirionDefaults(resolvedModel);

  return NightShiftConfigSchema.parse({
    model: resolvedModel,
    geminiApiKey: env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY,
    sonarToken: env.SONAR_TOKEN ?? env.TIRION_VORTEX_TOKEN,
    sonarCloudRegion: cloudRegion,
    sonarOrganization: overrides.sonarOrganization ?? env.SONAR_ORGANIZATION ?? "",
    sonarProjectKey: overrides.sonarProjectKey ?? env.SONAR_PROJECT_KEY ?? "",
    sonarBaseUrl: env.SONAR_BASE_URL ?? defaultSonarBaseUrl,
    targetRepoPath,
    targetBaseBranch: env.TARGET_BASE_BRANCH ?? "main",
    targetTestCommand: env.TARGET_TEST_COMMAND ?? "npm test",
    tirionBin: overrides.tirionBin ?? env.TIRION_BIN ?? "tirion",
    tirionProviderProfile:
      overrides.tirionProviderProfile ??
      env.TIRION_BUILD_PROVIDER_PROFILE ??
      inferredTirion.profile,
    tirionBaseModel:
      overrides.tirionBaseModel ?? env.TIRION_BUILD_BASE_MODEL ?? inferredTirion.baseModel,
    tirionTimeoutSeconds: parseNumberEnv(env.TIRION_TIMEOUT_SECONDS, 300),
    tirionMode:
      env.TIRION_MODE === "plan" || env.TIRION_MODE === "ask" ? env.TIRION_MODE : "build",
    durationMinutes:
      overrides.durationMinutes ?? parseNumberEnv(env.NIGHTSHIFT_DURATION_MINUTES, 360),
    pollIntervalSeconds:
      overrides.pollIntervalSeconds ?? parseNumberEnv(env.NIGHTSHIFT_POLL_INTERVAL_SECONDS, 300),
    runsDir,
    stateDir,
    idleReview: overrides.idleReview,
    issueKeys: overrides.issueKeys ?? parseIssueKeys(env.NIGHTSHIFT_ISSUE_KEYS),
    dryRun: overrides.dryRun ?? parseBooleanEnv(env.NIGHTSHIFT_DRY_RUN, false),
    createPullRequests:
      overrides.createPullRequests ?? parseBooleanEnv(env.NIGHTSHIFT_CREATE_PRS, true),
    guardrails: {
      maxPrsPerShift:
        overrides.maxPrsPerShift ?? parseNumberEnv(env.NIGHTSHIFT_MAX_PRS_PER_SHIFT, 10),
      maxFilesPerPr: parseNumberEnv(env.NIGHTSHIFT_MAX_FILES_PER_PR, 5),
      maxDiffLines: parseNumberEnv(env.NIGHTSHIFT_MAX_DIFF_LINES, 250),
      maxRetriesPerIssue: parseNumberEnv(env.NIGHTSHIFT_MAX_RETRIES_PER_ISSUE, 2)
    }
  });
}
