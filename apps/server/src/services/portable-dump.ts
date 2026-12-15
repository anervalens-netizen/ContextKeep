import { createHash, randomUUID } from "node:crypto";
import {
  projects,
  recordEvidence,
  records,
  sourceExcerpts,
  sources,
  supersessions,
} from "../db/schema.js";
import { nowIso } from "../lib/time.js";
import { writeAudit } from "./audit.js";
import {
  applyDump,
  DumpImportError,
  summarizeDump,
  type DumpImportCounters,
  type DumpImportInput,
} from "./dump-import.js";
import type { ActorCtx, ServiceDeps } from "./import.js";

export const PORTABLE_DUMP_FORMAT = "contextkeep.json_dump";
export const PORTABLE_DUMP_VERSION = 3;
export const LEGACY_PORTABLE_DUMP_VERSIONS = [1, 2] as const;

export const PORTABLE_DUMP_INCLUDED = [
  "projects",
  "sources",
  "sourceExcerpts",
  "records",
  "recordEvidence",
  "supersessions",
] as const;

export const PORTABLE_DUMP_EXCLUDED = [
  "conflicts",
  "importJobs",
  "handoffs",
  "auditEvents",
  "ownerCredentials",
  "sessions",
  "idempotencyRequests",
  "sourceExtractions",
  "workspaceBindings",
  "sourceOrigins",
  "agentThreads",
  "agentMessages",
  "agentRuns",
  "runtime/provider state",
  "workflow task correlations and run observations",
  "workflow subscriptions, deliveries and continuation claims",
] as const;

export interface PortableDumpV3 {
  format: typeof PORTABLE_DUMP_FORMAT;
  version: typeof PORTABLE_DUMP_VERSION;
  exportedAt: string;
  contract: {
    kind: "portable_seed";
    exactDisasterRecovery: false;
    included: readonly string[];
    excluded: readonly string[];
    exactRecoveryMechanism: "sqlite_backup";
  };
  projects: unknown[];
  sources: unknown[];
  sourceExcerpts: unknown[];
  records: unknown[];
  recordEvidence: unknown[];
  supersessions: unknown[];
}

export function buildPortableJsonDump(deps: ServiceDeps, ctx: ActorCtx): PortableDumpV3 {
  const exportedAt = nowIso();
  const dump: PortableDumpV3 = {
    format: PORTABLE_DUMP_FORMAT,
    version: PORTABLE_DUMP_VERSION,
    exportedAt,
    contract: {
      kind: "portable_seed",
      exactDisasterRecovery: false,
      included: [...PORTABLE_DUMP_INCLUDED],
      excluded: [...PORTABLE_DUMP_EXCLUDED],
      exactRecoveryMechanism: "sqlite_backup",
    },
    projects: deps.db.select().from(projects).all(),
    sources: deps.db.select().from(sources).all(),
    sourceExcerpts: deps.db.select().from(sourceExcerpts).all(),
    records: deps.db.select().from(records).all(),
    recordEvidence: deps.db.select().from(recordEvidence).all(),
    // importJobs are intentionally not portable, so supersession job links
    // cannot survive this contract. Preserve the relationship itself while
    // clearing the non-portable FK deterministically.
    supersessions: deps.db.select().from(supersessions).all().map((row) => ({ ...row, jobId: null })),
  };
  writeAudit(deps.db, {
    actor: ctx.actor,
    action: "dump.exported",
    targetType: "store",
    targetId: null,
    after: { exportedAt, format: PORTABLE_DUMP_FORMAT, version: PORTABLE_DUMP_VERSION, kind: "portable_seed" },
    detail: {
      included: PORTABLE_DUMP_INCLUDED,
      excluded: PORTABLE_DUMP_EXCLUDED,
      exactDisasterRecovery: false,
    },
    requestId: ctx.requestId ?? null,
  });
  return dump;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeForLegacyImporter(dump: unknown): unknown {
  if (!isObject(dump)) return dump;
  if (dump["format"] !== PORTABLE_DUMP_FORMAT ||
      (dump["version"] !== PORTABLE_DUMP_VERSION && !LEGACY_PORTABLE_DUMP_VERSIONS.includes(dump["version"] as 1 | 2))) return dump;
  for (const key of PORTABLE_DUMP_INCLUDED) {
    if (!Array.isArray(dump[key])) return dump;
  }
  return {
    format: PORTABLE_DUMP_FORMAT,
    version: 1,
    exportedAt: dump["exportedAt"],
    projects: dump["projects"],
    sources: dump["sources"],
    sourceExcerpts: dump["sourceExcerpts"],
    records: dump["records"],
    recordEvidence: dump["recordEvidence"],
    supersessions: (dump["supersessions"] as unknown[]).map((row) =>
      isObject(row) ? { ...row, jobId: null } : row,
    ),
  };
}

function payloadSha256(dump: unknown): string {
  return createHash("sha256").update(JSON.stringify(dump)).digest("hex");
}

const INVALID_PORTABLE_CONTRACT = "dump.contract must declare kind=portable_seed for version 3.";

function declaresPortableSeed(dump: Record<string, unknown>): boolean {
  const contract = dump["contract"];
  return isObject(contract) && contract["kind"] === "portable_seed";
}

export function summarizePortableDump(
  dump: unknown,
): { ok: true; sha256: string } | { ok: false; code: string; message: string } {
  if (isObject(dump) && dump["format"] === PORTABLE_DUMP_FORMAT && dump["version"] === PORTABLE_DUMP_VERSION) {
    if (!declaresPortableSeed(dump)) {
      return { ok: false, code: "invalid_dump", message: INVALID_PORTABLE_CONTRACT };
    }
    for (const key of PORTABLE_DUMP_INCLUDED) {
      if (!Array.isArray(dump[key])) {
        return { ok: false, code: "invalid_dump", message: `dump.${key} must be an array.` };
      }
    }
  }
  const normalizedSummary = summarizeDump(normalizeForLegacyImporter(dump));
  if (!normalizedSummary.ok) return normalizedSummary;
  return { ok: true, sha256: payloadSha256(dump) };
}

export function applyPortableDump(
  deps: ServiceDeps,
  input: DumpImportInput,
  ctx: ActorCtx,
): DumpImportCounters {
  const dump = input.dump;
  if (!isObject(dump) || dump["format"] !== PORTABLE_DUMP_FORMAT) return applyDump(deps, input, ctx);
  const version = dump["version"];
  if (version !== 2 && version !== PORTABLE_DUMP_VERSION) return applyDump(deps, input, ctx);
  const declared = declaresPortableSeed(dump);
  if (version === PORTABLE_DUMP_VERSION && !declared) {
    throw new DumpImportError("invalid_dump", INVALID_PORTABLE_CONTRACT);
  }
  return applyDump(
    deps,
    { ...input, dump: normalizeForLegacyImporter(dump) },
    { ...ctx, requestId: ctx.requestId ?? `portable-dump:${randomUUID()}` },
    { version, sha256: payloadSha256(dump), contract: declared ? "portable_seed" : undefined },
  );
}
