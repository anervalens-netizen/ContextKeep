import { createHash } from "node:crypto";
import { openMemoryLedger } from "./memory-ledger.js";
import type Database from "better-sqlite3";
import { ApiError } from "../lib/errors.js";
import { memoryAiOperations, memoryAiSpend, startSearchStage } from "../lib/telemetry.js";
import { safeText } from "./redaction.js";
import {
  createMemoryAI,
  MEMORY_OPENAI_MODELS,
  MEMORY_EMBEDDING_DIMENSIONS,
  MemoryAIError,
  type MemoryAI,
} from "./memory-openai.js";
import type { VectorCache } from "./memory-hybrid.js";

export interface MemoryOptions {
  projects: string[];
  key: string;
  monthlyMicroUsd: number;
}

const maxInteraction = 25_000;
const maxInFlight = 4;
const vectorTtlMs = 30 * 60_000;
const maxEntries = 4096;

// Secrets, private keys, bank/account identifiers and authentication headers are
// excluded wholesale. Mask common contact data before a candidate can be sent.
// This is minimization, not a guarantee of anonymization. Project opt-in is required.
export function memoryRedactor(secrets: string[]) {
  return (value: string): string => {
    if (
      !value ||
      value.length > 64_000 ||
      safeText(value, secrets) !== value ||
      /<REDACTED|-----BEGIN|\b(?:bearer|basic)\s+\S{6,}|\b[\w-]{0,64}(?:password|passwd|parol[aă]|secret|token|api[_ -]?key|private[_ -]?key|cookie|authorization)[\w-]{0,32}[\\"']*\s*[:=]|\b(?:[a-z]{2}\d{2}[a-z0-9]{11,30}|\d{13,19})\b|\bsk-[\w-]{8,}/i.test(
        value,
      )
    )
      return "";
    return value
      .replace(/\b(?:https?|ssh|ftp):\/\/[^\s<>]+/gi, "[url]")
      .replace(/[^\s@]{1,128}@[^\s@]+/g, "[email]")
      .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, "[id]")
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]")
      .replace(/(?:\+?\d[ .()-]?){9,15}/g, "[phone]")
      .replace(/(?:\/(?:home|Users)\/|[a-z]:\\Users\\)[^\s]+/gi, "[path]")
      .trim();
  };
}

// A separate aggregate ledger contains no queries, vectors, credentials or project IDs.
// A crash after dispatch consumes the whole reservation. No ambiguous request is replayed.
export class MemoryBudget {
  private db?: Database.Database;
  constructor(
    private readonly dataDir: string,
    private readonly limit: number,
  ) {}
  private open() {
    if (!this.db) {
      try {
        this.db = openMemoryLedger(this.dataDir);
      } catch {
        throw new MemoryAIError("ledger_unavailable");
      }
    }
    return this.db;
  }
  interaction() {
    let reserved = 0;
    return (maximum: number) => {
      if (
        !Number.isSafeInteger(maximum) ||
        maximum <= 0 ||
        reserved + maximum > maxInteraction ||
        maximum > this.limit
      )
        throw new MemoryAIError("budget");
      const db = this.open();
      const month = new Date().toISOString().slice(0, 7);
      const change = db
        .prepare(
          `INSERT INTO costs(month,held,used) VALUES (?, ?, 0)
        ON CONFLICT(month) DO UPDATE SET held=held+excluded.held
        WHERE used+held+excluded.held<=?`,
        )
        .run(month, maximum, this.limit);
      if (change.changes !== 1) throw new MemoryAIError("budget");
      reserved += maximum;
      let settled = false;
      return (actual: number) => {
        if (settled || !Number.isSafeInteger(actual) || actual < 0)
          throw new MemoryAIError("invalid_usage");
        settled = true;
        const row = db
          .prepare(
            "UPDATE costs SET held=held-?, used=used+? WHERE month=? AND held>=?",
          )
          .run(maximum, actual, month, maximum);
        if (row.changes !== 1) throw new MemoryAIError("budget");
        memoryAiSpend.inc(actual);
        if (actual > maximum) throw new MemoryAIError("invalid_usage");
      };
    };
  }
  close() {
    this.db?.close();
    this.db = undefined;
  }
}

export class MemoryRuntime {
  private readonly budget: MemoryBudget;
  private readonly stop = new AbortController();
  private readonly vectors = new Map<
    string,
    { expiry: number; vector: number[] }
  >();
  private inFlight = 0;
  private unavailableUntil = 0;
  readonly sanitize: (s: string) => string;

  constructor(
    private readonly settings: MemoryOptions,
    dataDir: string,
    secrets: string[],
  ) {
    this.budget = new MemoryBudget(dataDir, settings.monthlyMicroUsd);
    this.sanitize = memoryRedactor([...secrets, settings.key]);
  }
  enabled(projectId: string) {
    return (
      this.settings.projects.includes("*") ||
      this.settings.projects.includes(projectId)
    );
  }
  capabilities() {
    return {
      models: MEMORY_OPENAI_MODELS,
      dimensions: MEMORY_EMBEDDING_DIMENSIONS,
      monthlyLimitMicroUsd: this.settings.monthlyMicroUsd,
      interactionLimitMicroUsd: maxInteraction,
      ranking: "scoped terms only, local fallback; use localOnly to opt out",
      analysis:
        "analyze_memory returns suggestions only; resume_task stays local",
    };
  }
  cache(project: string, generation: string): VectorCache {
    const key = (id: string, text: string) =>
      createHash("sha256")
        .update(
          JSON.stringify([
            "v1",
            MEMORY_OPENAI_MODELS.embed,
            MEMORY_EMBEDDING_DIMENSIONS,
            project,
            generation,
            id,
            text,
          ]),
        )
        .digest("hex");
    return {
      get: (id, text) => {
        const hit = this.vectors.get(key(id, text));
        if (hit && hit.expiry > Date.now()) return hit.vector.slice();
        return undefined;
      },
      put: (id, text, vector) => {
        const now = Date.now();
        for (const [k, v] of this.vectors) {
          if (this.vectors.size < maxEntries && v.expiry > now) break;
          this.vectors.delete(k);
        }
        const k = key(id, text);
        this.vectors.delete(k);
        this.vectors.set(k, {
          expiry: now + vectorTtlMs,
          vector: vector.slice(),
        });
      },
    };
  }

  async run<T>(
    operation: "search" | "analysis",
    project: string,
    cancellation: AbortSignal | undefined,
    work: (ai: MemoryAI) => Promise<T>,
  ): Promise<T> {
    const fail = (code: string) => {
      memoryAiOperations.inc({ operation, outcome: code });
      return new ApiError(
        422,
        "memory_ai_" + code,
        "AI assistance unavailable. Use resume_task or localOnly search_context.",
      );
    };
    if (!this.enabled(project)) throw fail("disabled");
    if (this.inFlight >= maxInFlight || Date.now() < this.unavailableUntil)
      throw fail("busy");
    const search = operation === "search";
    const duration = search ? 15_000 : 20_000;
    const expiresAt = performance.now() + duration;
    const deadline = AbortSignal.timeout(duration);
    const signal = AbortSignal.any([
      deadline,
      this.stop.signal,
      ...(cancellation ? [cancellation] : []),
    ]);
    this.inFlight++;
    try {
      signal.throwIfAborted();
      const reserve = this.budget.interaction();
      let dispatched = false;
      const value = await work(
        createMemoryAI({
          key: this.settings.key,
          signal,
          ...(search ? { search: { startTimer: startSearchStage, expiresAt } } : {}),
          reserve: (maximum) => {
            const settle = reserve(maximum);
            dispatched = true;
            return settle;
          },
        }),
      );
      signal.throwIfAborted();
      if (search && performance.now() >= expiresAt) throw new MemoryAIError("timeout");
      memoryAiOperations.inc({
        operation,
        outcome: dispatched ? "success" : "local",
      });
      return value;
    } catch (error) {
      if (error instanceof ApiError) {
        memoryAiOperations.inc({ operation, outcome: "rejected" });
        throw error;
      }
      if (cancellation?.aborted || this.stop.signal.aborted)
        throw fail("cancelled");
      if (error instanceof MemoryAIError && error.code === "ledger_unavailable")
        throw fail("ledger_unavailable");
      if (error instanceof MemoryAIError && error.code === "budget")
        throw fail("budget");
      if (error instanceof MemoryAIError && error.code === "invalid_input")
        throw fail("input");
      if (deadline.aborted || error instanceof MemoryAIError)
        this.unavailableUntil = Date.now() + 15_000;
      const timedOut = deadline.aborted ||
        (search && error instanceof MemoryAIError && error.code === "timeout");
      throw fail(timedOut ? "timeout" : "unavailable");
    } finally {
      this.inFlight--;
    }
  }
  close() {
    this.stop.abort();
    this.vectors.clear();
    this.budget.close();
  }
}
