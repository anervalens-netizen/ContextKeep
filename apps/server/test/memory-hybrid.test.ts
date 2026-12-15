import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SearchResultDto } from "@contextkeep/shared";
import { projects, records } from "../src/db/schema.js";
import { hybridPlan, type VectorCache } from "../src/services/memory-hybrid.js";
import { memoryRedactor } from "../src/services/memory-runtime.js";
import type { MemoryAI } from "../src/services/memory-openai.js";
import { search } from "../src/services/search.js";
import { makeTestApp, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
const when = "2024-06-05T12:00:00.000Z";
afterEach(async () => {
  for (const app of apps.splice(0)) await app.cleanup();
});

async function fixture() {
  const app = await makeTestApp({ adapters: "manual" });
  apps.push(app);
  const deps = app.app.ck.deps;
  const { db, sqlite } = deps;
  const projectId = randomUUID();
  const foreign = randomUUID();
  for (const id of [projectId, foreign]) {
    db.insert(projects)
      .values({
        id,
        name: "Synthetic " + id,
        lifecycle: "active",
        createdAt: when,
        updatedAt: when,
      })
      .run();
  }
  const add = (fields: Partial<typeof records.$inferInsert> = {}) => {
    const id = randomUUID();
    db.insert(records)
      .values({
        id,
        projectId,
        type: "fact",
        subject: "Transport",
        text: "Bicycle route along the river",
        evidenceBasis: "document",
        reviewStatus: "accepted",
        recordDedupHash: id,
        recordedAt: when,
        updatedAt: when,
        createdAt: when,
        ...fields,
      })
      .run();
    return id;
  };
  const ai: MemoryAI = {
    embed: vi.fn(async (texts) => {
      expect(sqlite.inTransaction).toBe(false);
      return texts.map(() => [1, 0]);
    }),
    decide: vi.fn(async (_, questions) => {
      expect(sqlite.inTransaction).toBe(false);
      return Object.fromEntries(questions.map((q) => [q.name, 0.97]));
    }),
    respond: vi.fn(async () => {
      throw new Error("unexpected generation");
    }),
  };
  const vectors = new Map<string, number[]>();
  const cache: VectorCache = {
    get: (id, text) => vectors.get(id + text),
    put: vi.fn((id, text, vector) => {
      vectors.set(id + text, vector);
    }),
  };
  const input = {
    projectId,
    q: "pistă pentru bicicliști",
    mode: "canonical",
    limit: 3,
  } as const;
  const plan = (
    overrides: Partial<Parameters<typeof search>[1]> = {},
    sanitize = (s: string) => s,
  ) => hybridPlan(deps, { ...input, ...overrides }, ai, cache, sanitize);
  return { deps, sqlite, projectId, foreign, add, ai, cache, input, plan };
}

describe("ME-39 bounded semantic retrieval", () => {
  it("recovers a translation beyond the lexical list and invalidates cache entries when text changes", async () => {
    const { deps, sqlite, add, ai, cache, input, plan } = await fixture();
    const id = add({ type: "action", taskStatus: "in_progress" });
    expect(search(deps, input).records).toHaveLength(0);
    const before = sqlite.prepare("SELECT total_changes() n").get();
    const first = await plan();
    const result = SearchResultDto.parse(sqlite.transaction(first)());
    expect(result.records).toMatchObject([
      { id, taskState: { effectiveState: "in_progress" } },
    ]);
    expect(result.completeness.records.returned).toBe(1);
    expect(result.ranking?.notes.join(" ")).toContain("ME-39");
    expect(cache.put).toHaveBeenCalledOnce();
    expect((await plan())().records[0]?.id).toBe(id);
    expect(vi.mocked(ai.embed).mock.calls[1]?.[0]).toEqual([input.q]);
    expect(sqlite.prepare("SELECT total_changes() n").get()).toEqual(before);
    sqlite
      .prepare(
        "UPDATE records SET text='Cycle lane', revision=revision+1 WHERE id=?",
      )
      .run(id);
    expect((await plan())().records[0]?.text).toBe("Cycle lane");
    expect(vi.mocked(ai.embed).mock.calls[2]?.[0]).toHaveLength(2);
  });

  it("applies intersection filters before disclosure and hydrates only permitted evidence", async () => {
    const { sqlite, projectId, foreign, add, ai, plan } = await fixture();
    const taskId = add({ type: "action", taskStatus: "open" });
    const good = add();
    const working = add({
      reviewStatus: "proposed",
      evidenceBasis: "agent_report",
      text: "Pedal path",
    });
    const taskOnly = add({ text: "omit task-only" });
    const sourceOnly = add({ text: "omit source-only" });
    const others = [
      add({ text: "omit project", projectId: foreign }),
      add({ text: "omit type", type: "decision" }),
      add({ text: "omit date", recordedAt: "2023-01-01T12:00:00Z" }),
      add({ text: "omit review", reviewStatus: "rejected" }),
      add({ text: "omit authority", reviewStatus: "proposed" }),
      add({ text: "omit expired", effectiveTo: "2024-06-06T00:00:00Z" }),
      add({ text: "omit future", sourceEventAt: "2099-01-01T00:00:00Z" }),
      add({ text: "omit overdue", reviewDueAt: when, volatile: 1 }),
      add({ text: "omit superseded", reviewStatus: "superseded" }),
    ];
    const sourceId = randomUUID(),
      excerpt = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO sources(id,kind,normalized_hash,content_hash,imported_at,provenance_basis,
      project_id,original_text,normalized_text) VALUES (?,'manual',?,?,?,'document',?,'omit','omit')`,
      )
      .run(sourceId, sourceId, sourceId, when, projectId);
    sqlite
      .prepare("INSERT INTO source_excerpts VALUES(?,?,?,?,?,?)")
      .run(excerpt, sourceId, 0, 4, "omit", excerpt);
    for (const id of [good, working, ...others, taskOnly])
      sqlite
        .prepare("INSERT INTO workflow_task_records VALUES(?,?)")
        .run(taskId, id);
    for (const id of [good, working, ...others, sourceOnly])
      sqlite
        .prepare(
          "INSERT INTO record_evidence(record_id,excerpt_id,relation) VALUES(?,?,'supports')",
        )
        .run(id, excerpt);
    const args = {
      taskId,
      sourceId,
      type: "fact",
      recordedFrom: "2024-06-05",
      recordedTo: "2024-06-05",
    };
    const result = (await plan({ ...args, scope: "all" }))();
    expect(result.records).toMatchObject([
      { id: good, evidence: [{ sourceId }] },
    ]);
    expect(result.workingRecords).toMatchObject([
      { id: working, reviewStatus: "proposed", evidenceBasis: "agent_report" },
    ]);
    const cards = (
      await plan({ ...args, scope: "working", hydrateEvidence: false })
    )();
    expect(cards.records).toHaveLength(0);
    expect(cards.workingRecords).toMatchObject([{ id: working, evidence: [] }]);
    const sent = JSON.stringify([
      vi.mocked(ai.embed).mock.calls,
      vi.mocked(ai.decide).mock.calls,
    ]);
    for (const privateValue of [
      "omit",
      projectId,
      sourceId,
      taskId,
      good,
      foreign,
    ])
      expect(sent).not.toContain(privateValue);
  });

  it("keeps literal, unscoped, historical, paused and credential-bearing requests local", async () => {
    const { plan, add, ai, projectId, sqlite } = await fixture();
    const id = add();
    expect((await plan({ q: id }))().records[0]?.id).toBe(id);
    for (const args of [
      { projectId: null },
      { match: "phrase" as const },
      { q: "previous release" },
      { q: "issue #45" },
      { q: "the" },
      { q: "password=" + "synthetic".repeat(4) },
    ]) {
      (await plan(args))();
    }
    (await plan({}, () => " "))();
    for (const lifecycle of ["paused", "retired"]) {
      sqlite
        .prepare("UPDATE projects SET lifecycle=? WHERE id=?")
        .run(lifecycle, projectId);
      (await plan())();
    }
    expect(ai.embed).not.toHaveBeenCalled();
    expect(ai.decide).not.toHaveBeenCalled();
  });

  it("rechecks time eligibility before sending the second request even without writes", async () => {
    const { add, ai, plan } = await fixture();
    const now = Date.now();
    add({ volatile: 1, reviewDueAt: new Date(now + 60_000).toISOString() });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now);
      vi.mocked(ai.embed).mockImplementationOnce(async (texts) => {
        vi.setSystemTime(now + 61_000);
        return texts.map(() => [1, 0]);
      });
      const result = (await plan())();
      expect(result.records).toHaveLength(0);
      expect(ai.embed).toHaveBeenCalledOnce();
      expect(ai.decide).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a lexical page when a benign token status is withheld", async () => {
    const { add, plan, ai } = await fixture();
    const id = add({ text: "Reset token: expired" });
    add({ text: "New credential needed" });
    const result = (await plan({ q: "reset", limit: 1 }, memoryRedactor([])))();
    expect(result.records.map((r) => r.id)).toEqual([id]);
    expect(result.ranking?.notes.join(" ")).toContain(
      "local ranking preserved",
    );
    expect(ai.embed).not.toHaveBeenCalled();
    expect(ai.decide).not.toHaveBeenCalled();
  });

  it("never embeds redacted or blank rows, including a secret crossing the clipping boundary", async () => {
    const { add, plan, ai } = await fixture();
    add({ text: "a ".repeat(238) + " password=" + "synthetic".repeat(5) });
    add({ text: "remove entirely" });
    const id = add({ text: "Visible copy" });
    const result = (await plan({}, (s) => (s.includes("remove") ? "" : s)))();
    expect(result.records.map((r) => r.id)).toEqual([id]);
    const batch = vi.mocked(ai.embed).mock.calls[0]![0];
    expect(batch).toHaveLength(2);
    expect(batch[1]).toContain("Visible copy");
    expect(result.ranking?.notes.join(" ")).toContain("privacy filter");
  });

  it("reserves dense slots when lexical results fill the page, preserving saturation and the result limit", async () => {
    const { add, ai, input, plan } = await fixture();
    for (let i = 0; i < 55; i++)
      add({ text: input.q + " unrelated story " + i });
    const target = add({
      text: "Correct path",
      recordedAt: "2025-01-01T00:00:00Z",
    });
    ai.decide = vi.fn(async (raw, questions) => {
      const items = JSON.parse(raw).items;
      return Object.fromEntries(
        questions.map((q) => [
          q.name,
          items[q.name].includes("Correct path") ? 1 : 0,
        ]),
      );
    });
    const result = (await plan({ limit: 10 }))();
    expect(result.records[0]?.id).toBe(target);
    expect(result.completeness.records).toMatchObject({
      returned: 10,
      limit: 10,
      candidateLimitReached: true,
      mayHaveMore: true,
    });
    expect(vi.mocked(ai.embed).mock.calls[0]![0]).toHaveLength(49);
    expect(vi.mocked(ai.decide).mock.calls[0]![1]).toHaveLength(8);
  });

  it("recovers an older lexical match below the first page even when recent rows are unrelated", async () => {
    const { add, ai, input, deps, plan } = await fixture();
    for (let i = 0; i < 60; i++) add({ text: "Cooking lessons " + i });
    for (let i = 0; i < 12; i++) add({ text: input.q + " news " + i });
    const target = add({
      text: input.q + " bridge detour",
      recordedAt: "2022-01-01T00:00:00Z",
    });
    const request = { ...input, limit: 3 };
    expect(search(deps, request).records.map((row) => row.id)).not.toContain(
      target,
    );
    expect(
      search(deps, { ...request, q: "", limit: 48 }).records.map(
        (row) => row.id,
      ),
    ).not.toContain(target);
    ai.embed = async (texts) =>
      texts.map((text, i) =>
        i === 0 || text.includes("bridge detour") ? [1, 0] : [0, 1],
      );
    expect((await plan())().records[0]?.id).toBe(target);
  });

  it("does not spend the entire decision shortlist on numbered repetitions", async () => {
    const { add, plan, ai, input } = await fixture();
    for (let i = 0; i < 12; i++)
      add({
        text:
          input.q +
          " publicity for the new district roads collected in appendix " +
          i,
      });
    const target = add({
      text: input.q + " bridge detour",
      recordedAt: "2022-01-01T00:00:00Z",
    });
    ai.embed = async (texts) =>
      texts.map((text) =>
        text.includes("bridge detour") ? [0.7, 0.7] : [1, 0],
      );
    ai.decide = vi.fn(async (raw, questions) => {
      const items = JSON.parse(raw).items;
      return Object.fromEntries(
        questions.map((q) => [
          q.name,
          items[q.name].includes("bridge detour") ? 1 : 0,
        ]),
      );
    });
    const result = (await plan({ limit: 5 }))();
    expect(result.records[0]?.id).toBe(target);
    expect(vi.mocked(ai.decide).mock.calls[0]![1]).toHaveLength(8);
    expect(result.records).toHaveLength(5);
  });

  it("does not override dated current evidence or exact subject matches", async () => {
    const { add, plan, ai } = await fixture();
    const dated = add({ text: "Beacon service ready", sourceEventAt: when });
    add({ text: "Nearest path" });
    ai.decide = async (raw, questions) =>
      Object.fromEntries(
        questions.map((q) => [
          q.name,
          JSON.parse(raw).items[q.name].includes("Nearest") ? 1 : 0,
        ]),
      );
    expect(
      (await plan({ q: "current Beacon service", limit: 1 }))().records[0]?.id,
    ).toBe(dated);
    const exact = add({ subject: "Riverbank permit" });
    expect(
      (await plan({ q: "Riverbank permit", limit: 1 }))().records[0]?.id,
    ).toBe(exact);
  });

  it("abstains on poor similarity or low relevance, propagating provider failures to the lexical fallback", async () => {
    const { add, plan, ai } = await fixture();
    add();
    vi.mocked(ai.embed).mockResolvedValueOnce([
      [1, 0],
      [0, 1],
    ]);
    expect((await plan())().records).toEqual([]);
    expect(ai.decide).not.toHaveBeenCalled();
    // The row vector is cached. Rotate only the independently embedded query.
    vi.mocked(ai.embed).mockResolvedValue([[0, 1]]);
    vi.mocked(ai.decide).mockResolvedValueOnce({ item_0: 0.1 });
    expect((await plan())().records).toEqual([]);
    expect(ai.decide).toHaveBeenCalledOnce();
    vi.mocked(ai.embed).mockRejectedValueOnce(new Error("synthetic timeout"));
    await expect(plan()).rejects.toThrow("synthetic timeout");
    vi.mocked(ai.decide).mockResolvedValueOnce({ item_0: NaN });
    await expect(plan()).rejects.toThrow("invalid_relevance");
  });

  it("rechecks before Decisions and again before publication, including changes outside the service", async () => {
    const { sqlite, plan, add, ai, cache, foreign } = await fixture();
    const id = add();
    vi.mocked(ai.embed).mockImplementationOnce(async (texts) => {
      sqlite.prepare("UPDATE records SET text='Revised' WHERE id=?").run(id);
      return texts.map(() => [1, 0]);
    });
    expect((await plan())().records).toHaveLength(0);
    expect(ai.decide).not.toHaveBeenCalled();
    const pending = await plan();
    sqlite
      .prepare("UPDATE records SET project_id=? WHERE id=?")
      .run(foreign, id);
    expect(pending().records).toHaveLength(0);
    expect(cache.put).not.toHaveBeenCalled();
    const target = add();
    const stable = await plan();
    add({ projectId: foreign });
    expect(stable().records[0]?.id).toBe(target);
    const removed = await plan();
    sqlite.prepare("DELETE FROM records WHERE id=?").run(target);
    expect(removed().records).toHaveLength(0);
  });
});
