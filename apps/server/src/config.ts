import type { MemoryOptions } from "./services/memory-runtime.js";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Absolute root of the apps/server package, regardless of cwd. */
export const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const emptyToUndef = (v: unknown): unknown => (v === "" ? undefined : v);

const EnvSchema = z.object({
  CK_MEMORY_AI_PROJECTS: z.string().trim().default(""),
  CK_MEMORY_AI_MONTHLY_USD: z.coerce.number().min(0).max(10000).default(5),
  CK_SQLITE_SYNCHRONOUS: z.enum(["NORMAL", "FULL"]).optional(),
  CK_DATA_DIR: z.string().min(1).default("./data"),
  CK_PORT: z.coerce.number().int().min(1).max(65535).default(3082),
  CK_HOST: z.string().min(1).default("127.0.0.1"),
  CK_MCP_TOKEN: z.preprocess(emptyToUndef, z.string().min(32).max(256).optional()),
  CK_MCP_CLIENT_TOKENS: z.preprocess(emptyToUndef, z.string().min(2).optional()),
  CK_METRICS_TOKEN: z.preprocess(emptyToUndef, z.string().min(32).max(256).optional()),
  CK_MCP_DEFAULT_CLIENT_ID: z.preprocess(emptyToUndef, z.string().trim().min(1).max(80).optional()),
  CK_MCP_DELEGATE_WORKING_MEMORY: z.enum(["true", "false"]).default("false"),
  CK_SESSION_SECRET: z.preprocess(emptyToUndef, z.string().min(8).optional()),
  CK_BUILD_SHA: z.preprocess(emptyToUndef, z.string().regex(/^[0-9a-fA-F]{7,64}$/).optional()),
  CK_OIDC_ISSUER: z.preprocess(emptyToUndef, z.string().url().optional()),
  CK_OIDC_CLIENT_ID: z.preprocess(emptyToUndef, z.string().min(1).optional()),
  CK_OIDC_CLIENT_SECRET: z.preprocess(emptyToUndef, z.string().min(16).optional()),
  CK_OIDC_OWNER_SUBJECT: z.preprocess(emptyToUndef, z.string().min(1).optional()),
  CK_OIDC_CALLBACK_URL: z.preprocess(emptyToUndef, z.string().url().optional()),
  CK_OIDC_RETURN_URL: z.string().default("/"),
  CK_COOKIE_SECURE: z.enum(["true", "false"]).default("true"),
  CK_BACKUP_DIR: z.string().min(1).default("./backups"),
  CK_BACKUP_KEEP: z.coerce.number().int().min(1).max(1000).default(14),
  CK_ADAPTERS: z.string().default("manual,faketest"),
  /** Comma-separated roots scanned only when the owner explicitly requests workspace discovery. */
  CK_WORKSPACE_ROOTS: z.string().default(""),
  CK_WORKSPACE_SCAN_MAX_DEPTH: z.coerce.number().int().min(0).max(12).default(6),
  /** Optional GitHub login used only for evidence-based reconciliation suggestions. */
  CK_WORKSPACE_GITHUB_OWNER: z.preprocess(
    emptyToUndef,
    z.string().regex(/^(?!-)[A-Za-z0-9-]{1,39}(?<!-)$/, "invalid GitHub owner login").optional(),
  ),
  /** Optional override for the local Codex store. Defaults to ~/.codex for the service user. */
  CK_CODEX_HOME: z.preprocess(emptyToUndef, z.string().min(1).optional()),
  /** Optional override for the local DSH store. Defaults to ~/.dsh for the service user. */
  CK_DSH_HOME: z.preprocess(emptyToUndef, z.string().min(1).optional()),
  /** M3.4 sync defaults. Interval 0 means disabled. */
  CK_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(60 * 24 * 30).default(0),
  CK_SYNC_IDLE_MINUTES: z.coerce.number().int().min(1).max(60 * 24 * 30).default(30),
  CK_SYNC_MAX_ARTIFACTS: z.coerce.number().int().min(1).max(500).default(25),
  CK_SYNC_MAX_CHARS: z.coerce.number().int().min(1).max(50_000_000).default(1_000_000),
  CK_SYNC_MAX_COST_USD: z.coerce.number().min(0).max(1000).default(0.25),
  CK_SYNC_EXTRACTION_ADAPTER: z.string().min(1).max(64).default("deepseek"),
  CK_SYNC_ALLOW_UNASSIGNED_ARCHIVE: z.enum(["true", "false"]).default("false"),
  /** L5.4: periodic safe memory housekeeping. Zero disables the timer. */
  CK_HOUSEKEEPING_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(60 * 24 * 30).default(0),
  CK_HOUSEKEEPING_PROPOSAL_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  /** Provider cost ceiling per import, in USD (handoff §12 item 13, §16 item 5). */
  CK_COST_CEILING_USD: z.coerce.number().min(0).max(1000).default(0.05),
  /** A11: review interval for volatile facts in days (handoff §12 item 15, §16 item 6).
   * Default 7 days. This is a reminder policy, NOT a claim that the fact becomes false on
   * day N+1 — the owner decides. */
  CK_VOLATILE_REVIEW_INTERVAL_DAYS: z.coerce.number().int().min(1).max(3650).default(7),
  CK_OTLP_ENDPOINT: z.preprocess(emptyToUndef, z.string().min(1).optional()),
  CK_WEB_DIST: z.preprocess(emptyToUndef, z.string().min(1).optional()),
  CK_SEED_ON_START: z.enum(["", "demo"]).default(""),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
});

export interface AppConfig {
  memoryAI?: MemoryOptions;
  sqliteSynchronous: "NORMAL" | "FULL";
  dataDir: string;
  dbPath: string;
  port: number;
  host: string;
  sessionSecret: string;
  /** Private MCP transport credential; independent from owner web login. */
  mcpToken: string | undefined;
  /** Optional per-client bearer tokens mapping clientId -> secret for deterministic attribution. */
  mcpClientTokens: Record<string, string>;
  /** Read-only monitoring credential; never grants owner or MCP access. */
  metricsToken?: string;
  /** Optional stable identity for this configured MCP/tunnel client. */
  mcpDefaultClientId: string | null;
  /** Allows proposal-only working-memory capture without per-write owner confirmation. */
  mcpDelegateWorkingMemory: boolean;
  /** true when no CK_SESSION_SECRET was provided (ephemeral random secret, dev/test only). */
  secretIsEphemeral: boolean;
  /** Exact deployed Git commit when provided by the release environment. */
  buildSha: string | null;
  /** Optional OIDC provider; only this exact subject may become the owner. */
  oidc?: { issuer: string; clientId: string; clientSecret: string; ownerSubject: string; callbackUrl: string; returnUrl: string };
  cookieSecure: boolean;
  backupDir: string;
  backupKeep: number;
  adapters: string[];
  /** Filesystem roots inspected by the explicit owner workspace scan. */
  workspaceRoots: string[];
  /** Maximum directory depth below each configured workspace root. */
  workspaceScanMaxDepth: number;
  /** Optional GitHub account identity used only to label reconciliation suggestions. */
  workspaceGithubOwner: string | null;
  /** Local Codex state root. Connector code reads only explicit safe subpaths beneath it. */
  codexHome: string;
  /** Local DSH state root. Connector code reads only explicit safe subpaths beneath it. */
  dshHome: string;
  /** M3.4 built-in sync timer. Zero disables scheduled sync. */
  syncIntervalMinutes: number;
  /** Current sessions must be idle at least this long before automatic eligibility. */
  syncIdleMinutes: number;
  syncMaxArtifacts: number;
  syncMaxChars: number;
  syncMaxCostUsd: number;
  syncExtractionAdapter: string;
  syncAllowUnassignedArchive: boolean;
  /** Periodic recoverable archival of old non-owner proposals; zero disables scheduling. */
  housekeepingIntervalMinutes: number;
  housekeepingProposalRetentionDays: number;
  /** Per-import provider cost ceiling, in USD. Imports over this are refused. */
  costCeilingUsd: number;
  /** A11: review interval for volatile facts in days. */
  volatileReviewIntervalDays: number;
  otlpEndpoint: string | undefined;
  webDist: string | undefined;
  seedOnStart: boolean;
  env: "development" | "test" | "production";
}

function resolveFrom(base: string, p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(base, p);
}

const ClientTokensSchema = z.record(
  z.string().trim().regex(/^[A-Za-z0-9._-]{1,80}$/),
  z.string().min(32).max(256),
);

function parseClientTokens(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("CK_MCP_CLIENT_TOKENS must be valid JSON mapping clientId to bearer token.");
  }
  return ClientTokensSchema.parse(parsed);
}

export function loadConfig(
  rawEnv: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
  overrides: Partial<AppConfig> = {},
): AppConfig {
  const parsed = EnvSchema.parse(rawEnv);
  const mcpClientTokens = parseClientTokens(parsed.CK_MCP_CLIENT_TOKENS);
  const dataDir = resolveFrom(serverRoot, parsed.CK_DATA_DIR);
  const backupDir = resolveFrom(serverRoot, parsed.CK_BACKUP_DIR);
  const secretIsEphemeral = !parsed.CK_SESSION_SECRET;
  if (parsed.NODE_ENV === "production" && secretIsEphemeral) {
    throw new Error("CK_SESSION_SECRET is required when NODE_ENV=production.");
  }
  const sessionSecret = parsed.CK_SESSION_SECRET ?? crypto.randomBytes(32).toString("hex");
  if (
    parsed.CK_MCP_DELEGATE_WORKING_MEMORY === "true" &&
    !parsed.CK_MCP_DEFAULT_CLIENT_ID &&
    Object.keys(mcpClientTokens).length === 0
  ) {
    throw new Error("CK_MCP_DEFAULT_CLIENT_ID or CK_MCP_CLIENT_TOKENS is required when CK_MCP_DELEGATE_WORKING_MEMORY=true.");
  }
  const oidcFields = [parsed.CK_OIDC_ISSUER, parsed.CK_OIDC_CLIENT_ID, parsed.CK_OIDC_CLIENT_SECRET,
    parsed.CK_OIDC_OWNER_SUBJECT, parsed.CK_OIDC_CALLBACK_URL];
  let oidc: AppConfig["oidc"];
  if (oidcFields.some(Boolean)) {
    if (!oidcFields.every(Boolean)) throw new Error("All CK_OIDC provider and owner settings are required.");
    const issuer = new URL(parsed.CK_OIDC_ISSUER!);
    const callback = new URL(parsed.CK_OIDC_CALLBACK_URL!);
    const returnUrl = parsed.CK_OIDC_RETURN_URL;
    const safeUrl = (url: URL) => url.protocol === "https:" && !url.username && !url.password && !url.hash;
    if (!safeUrl(issuer) || issuer.search || !safeUrl(callback) || callback.search ||
        callback.pathname !== "/api/auth/oidc/callback" || parsed.CK_COOKIE_SECURE !== "true") {
      throw new Error("OIDC requires HTTPS issuer/callback, secure cookies and the fixed callback path.");
    }
    if (returnUrl !== "/" && !safeUrl(new URL(returnUrl))) throw new Error("Invalid OIDC return URL.");
    oidc = { issuer: issuer.href, clientId: parsed.CK_OIDC_CLIENT_ID!, clientSecret: parsed.CK_OIDC_CLIENT_SECRET!,
      ownerSubject: parsed.CK_OIDC_OWNER_SUBJECT!, callbackUrl: callback.href, returnUrl };
  }
  const projectList = parsed.CK_MEMORY_AI_PROJECTS;
  const projects = projectList === "*" ? ["*"] :
    z.array(z.string().uuid()).parse(projectList ? projectList.split(",").map(value => value.trim()) : []);
  const monthlyMicroUsd = Math.floor(parsed.CK_MEMORY_AI_MONTHLY_USD * 1_000_000);
  const base: AppConfig = {
    memoryAI: projects.length && monthlyMicroUsd && rawEnv.OPENAI_API_KEY?.trim()
      ? { projects, monthlyMicroUsd, key: rawEnv.OPENAI_API_KEY.trim() } : undefined,
    sqliteSynchronous: parsed.CK_SQLITE_SYNCHRONOUS ?? (parsed.NODE_ENV === "production" ? "FULL" : "NORMAL"),
    dataDir,
    dbPath: path.join(dataDir, "store.sqlite"),
    port: parsed.CK_PORT,
    host: parsed.CK_HOST,
    sessionSecret,
    mcpToken: parsed.CK_MCP_TOKEN,
    mcpClientTokens,
    metricsToken: parsed.CK_METRICS_TOKEN,
    mcpDefaultClientId: parsed.CK_MCP_DEFAULT_CLIENT_ID ?? null,
    mcpDelegateWorkingMemory: parsed.CK_MCP_DELEGATE_WORKING_MEMORY === "true",
    secretIsEphemeral,
    buildSha: parsed.CK_BUILD_SHA?.toLowerCase() ?? null,
    oidc,
    cookieSecure: parsed.CK_COOKIE_SECURE === "true",
    backupDir,
    backupKeep: parsed.CK_BACKUP_KEEP,
    adapters: parsed.CK_ADAPTERS.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    workspaceRoots: parsed.CK_WORKSPACE_ROOTS.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => resolveFrom(serverRoot, p)),
    workspaceScanMaxDepth: parsed.CK_WORKSPACE_SCAN_MAX_DEPTH,
    workspaceGithubOwner: parsed.CK_WORKSPACE_GITHUB_OWNER?.toLowerCase() ?? null,
    codexHome: parsed.CK_CODEX_HOME ? resolveFrom(serverRoot, parsed.CK_CODEX_HOME) : path.join(os.homedir(), ".codex"),
    dshHome: parsed.CK_DSH_HOME ? resolveFrom(serverRoot, parsed.CK_DSH_HOME) : path.join(os.homedir(), ".dsh"),
    syncIntervalMinutes: parsed.CK_SYNC_INTERVAL_MINUTES,
    syncIdleMinutes: parsed.CK_SYNC_IDLE_MINUTES,
    syncMaxArtifacts: parsed.CK_SYNC_MAX_ARTIFACTS,
    syncMaxChars: parsed.CK_SYNC_MAX_CHARS,
    syncMaxCostUsd: parsed.CK_SYNC_MAX_COST_USD,
    syncExtractionAdapter: parsed.CK_SYNC_EXTRACTION_ADAPTER,
    syncAllowUnassignedArchive: parsed.CK_SYNC_ALLOW_UNASSIGNED_ARCHIVE === "true",
    housekeepingIntervalMinutes: parsed.CK_HOUSEKEEPING_INTERVAL_MINUTES,
    housekeepingProposalRetentionDays: parsed.CK_HOUSEKEEPING_PROPOSAL_RETENTION_DAYS,
    costCeilingUsd: parsed.CK_COST_CEILING_USD,
    volatileReviewIntervalDays: parsed.CK_VOLATILE_REVIEW_INTERVAL_DAYS,
    otlpEndpoint: parsed.CK_OTLP_ENDPOINT,
    webDist: parsed.CK_WEB_DIST ? resolveFrom(serverRoot, parsed.CK_WEB_DIST) : undefined,
    seedOnStart: parsed.CK_SEED_ON_START === "demo",
    env: parsed.NODE_ENV,
  };
  const config = { ...base, ...overrides };
  const clientTokenList = Object.values(config.mcpClientTokens);
  const seenTokens = new Set<string>();
  for (const token of clientTokenList) {
    if (seenTokens.has(token)) {
      throw new Error("CK_MCP_CLIENT_TOKENS tokens must be distinct per clientId.");
    }
    seenTokens.add(token);
    if (token === config.mcpToken || token === config.sessionSecret) {
      throw new Error("CK_MCP_CLIENT_TOKENS must be independent of CK_MCP_TOKEN and CK_SESSION_SECRET.");
    }
  }
  if (config.metricsToken &&
      (config.metricsToken === config.mcpToken ||
        config.metricsToken === config.sessionSecret ||
        seenTokens.has(config.metricsToken))) {
    throw new Error("CK_METRICS_TOKEN must be independent of MCP and session credentials.");
  }
  if (config.memoryAI && [config.sessionSecret, config.mcpToken, config.metricsToken, config.oidc?.clientSecret, ...clientTokenList].includes(config.memoryAI.key))
    throw new Error("The memory provider key must be independent of application credentials.");
  return config;
}
