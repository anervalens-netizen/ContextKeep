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

it("keeps backfills and subsequent edits out of both provider stages and the recent list", async () => {
  const { add, plan, ai } = await fixture();
  const valid = add({ text: "River public path" });
  for (const field of ["createdAt", "updatedAt", "recordedAt"])
    add({ [field]: "2024-06-05T12:00:00.000001Z", text: "Later restricted path" });
  const results = (await plan({ q: "path", recordedThrough: when }))();
  expect(results.records.map(r => r.id)).toEqual([valid]);
  expect(ai.decide).toHaveBeenCalledOnce();
  expect(JSON.stringify(vi.mocked(ai.embed).mock.calls)).not.toContain("restricted");
  expect(JSON.stringify(vi.mocked(ai.decide).mock.calls)).not.toContain("restricted");
});

it("recovers a specific task from repetitive review evidence locally and after provider ordering", async () => {
  const { deps, projectId, foreign, add, plan } = await fixture();
  const report = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const label = "Synthetic PR review evidence: complete";
  for (let n = 0; n < 110; n++) add({ ...report, subject: label,
    text: "River project current transport route published on hosting service " + n,
    sourceEventAt: when, volatile: 1 });
  const task = add({ ...report, type: "action", subject: "Suspension bridge",
    text: "River transport repairs at the bridge" });
  add({ ...report, subject: "Bridge", text: "River bridge transport repairs", projectId: foreign });
  const options = { projectId, q: "Which river transport project has bridge repairs published on the hosting service?",
    scope: "working", limit: 5 } as const;
  for (const result of [search(deps, options), (await plan(options))()]) {
    expect(result.workingRecords.map(r => r.id)).toContain(task);
    expect(result.workingRecords.every(r => r.projectId === projectId)).toBe(true);
    expect(result.workingRecords).toHaveLength(5);
    expect(result.completeness.workingRecords).toMatchObject({ candidateLimitReached: true, mayHaveMore: true });
  }
  const exact = search(deps, { ...options, q: label, match: "phrase" });
  expect(exact.workingRecords.every(r => r.subject === label)).toBe(true);
});

it("checks a numbered release within one project and keeps older blockers discoverable", async () => {
  const { deps, projectId, foreign, add } = await fixture();
  const report = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const start = "2024-06-05T13:00:00Z";
  const waiting = add({ ...report, subject: "PR #73 pending review", text: "Harbor release blocked" });
  for (let n = 0; n < 90; n++) add({ ...report, subject: "Harbor service release " + n,
    text: "Current harbor release status PR #730", sourceEventAt: when, volatile: 1 });
  const deployed = add({ ...report, text: "PR #73 deployed", recordedAt: start });
  add({ ...report, text: "PR #73 current harbor release", projectId: foreign });
  add({ ...report, text: "PR #73 not yet effective", recordedAt: "2024-06-06T00:00Z",
    effectiveFrom: "2100-01-01T00:00:00Z" });
  const options = { q: "Current harbor release status for PR #73", projectId, scope: "working", limit: 5 } as const;
  const list = (patch = {}) => search(deps, { ...options, ...patch }).workingRecords.map(r => r.id);
  expect(list()[0]).toBe(deployed);
  expect(list()).not.toContain(waiting);
  expect(list({ recordedThrough: when })[0]).toBe(waiting);
  expect(list({ q: "PR #73 pending review", match: "phrase" })).toEqual([waiting]);
  const reversed = add({ ...report, text: "PR #73 rolled back", recordedAt: "2024-06-07T10:00Z" });
  expect(list()[0]).toBe(reversed);
  const earlier = search(deps, { ...options, limit: 150 }).workingRecords.find(r => r.id === waiting);
  expect(earlier?.temporal?.newerReference).toBe("report");
});

it("compares observed release times across late imports without using capture time as an event", async () => {
  const { deps, projectId, add } = await fixture();
  const common = { reviewStatus: "proposed", evidenceBasis: "agent_report", subject: "PR #98" } as const;
  const newer = add({ ...common, text: "Deployment reversed", sourceEventAt: "2024-05-04T10:00:00Z" });
  add({ ...common, text: "Current release deployed", recordedAt: "2024-09-10T00:00:00Z", sourceEventAt: "2024-05-04T09:00:00Z" });
  const r = search(deps, { q: "Current release for PR #98", projectId, scope: "working", limit: 2 });
  expect(r.workingRecords[0]?.id).toBe(newer);
  expect(r.workingRecords[0]?.temporal?.newerReference).toBeUndefined();
  expect(r.workingRecords[1]?.temporal?.newerReference).toBe("observation");
  expect(r.workingRecords).toHaveLength(2);
});

it("keeps English and Romanian review lookups separate from release checks", async () => {
  const { deps, projectId, add } = await fixture();
  const common = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const forms = [
    "reviews", "recenzie", "recenzii", "revizuire", "revizuiri", "recenzia", "recenziile",
    "revizuirea", "revizuirile", "reviewul", "reviewurile", "recenziei", "recenziilor",
    "revizuirii", "revizuirilor", "reviewului", "reviewuri", "reviewurilor",
  ];
  const previous = add({ ...common, subject: "PR #87 pending", text: "release " + forms.join(" ") });
  add({ ...common, subject: "PR #87", text: "released", recordedAt: "2024-06-07T10:00:00Z" });
  for (const word of forms) {
    const result = search(deps, { q: "release " + word + " PR #87", projectId, scope: "working" });
    expect(result.workingRecords[0]?.id, word).toBe(previous);
    expect(result.workingRecords[0]?.temporal?.newerReference).toBeUndefined();
  }
});

it("counts a single dated review only once across lexical and temporal selection", async () => {
  const { deps, projectId, add, sqlite } = await fixture();
  const common = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  add({ ...common, subject: "Synthetic PR review report", text: "current river bridge", sourceEventAt: when, volatile: 1 });
  for (let i = 0; i < 80; i++)
    add({ ...common, subject: "Travel log " + i, text: "river" });
  const sql = vi.spyOn(sqlite, "prepare");
  try {
    const result = search(deps, { projectId, scope: "working", q: "current river bridge", limit: 3 });
    expect(result.completeness.workingRecords.candidateLimitReached).toBe(true);
    // The short query has one report, so only the lexical query is required.
    // The exact title check has its own ordering and does not count as a focused lookup.
    const extra = sql.mock.calls.filter(([text]) => text.includes("ck_records_fts MATCH") &&
      /order by bm25\(ck_records_fts\)/i.test(text));
    expect(extra).toHaveLength(0);
  } finally { sql.mockRestore(); }
});

it("checks Romanian PR references across inflected queries and release reports", async () => {
  const { deps, projectId, add } = await fixture();
  const common = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const waiting = add({ ...common, subject: "PR #73 în așteptare", text: "Status producție statusul producției lansarea livrarea" });
  const delivered = add({ ...common, subject: "Livrarea PR-ului #73", text: "Instalare verificată",
    recordedAt: "2024-06-07T10:00:00Z" });
  for (const q of [
    "PR-ul #73 este în producție?", "Status PR-ului #73", "Status PR #73",
    "Care este statusul PR-ului #73?", "Starea producției PR #73",
    "Lansarea PR #73", "Livrarea PR #73", "Confirmare producției PR #73",
  ]) {
    const rows = search(deps, { q, projectId, scope: "working" }).workingRecords;
    expect(rows[0]?.id, q).toBe(delivered);
    expect(rows.find(r => r.id === waiting)?.temporal?.newerReference).toBe("report");
  }
  const mixed = search(deps, { q: "Status PR-ul #73 și PR #74", projectId, scope: "working" });
  expect(mixed.workingRecords.some(r => r.temporal?.newerReference)).toBe(false);
});

it("keeps blocker questions on the normal search path", async () => {
  const { deps, projectId, add } = await fixture();
  const common = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const forms = ["blocată", "blocate", "blocați", "blocajul", "blocajele", "blocked", "blocat"];
  const earlier = add({ ...common, subject: "PR #83 pending", text: "producție " + forms.join(" ") });
  add({ ...common, subject: "PR #83", text: "delivered", recordedAt: "2024-06-07T10:00:00Z" });
  for (const word of forms) {
    const q = "Livrarea PR-ului #83 este " + word + " în producție?";
    const rows = search(deps, { q, projectId, scope: "working" }).workingRecords;
    expect(rows[0]?.id, word).toBe(earlier);
    expect(rows[0]?.temporal?.newerReference).toBeUndefined();
  }
});

it.each(["local", "assisted"])("keeps all dated review evidence ahead of undated tasks in current %s searches", async mode => {
  const { deps, projectId, add, plan } = await fixture();
  const common = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const reports = ["east", "west"].map(part => add({ ...common, subject: "Synthetic PR review report",
    text: "River bridge " + part, sourceEventAt: when, volatile: 1 }));
  add({ ...common, type: "action", subject: "Bridge", text: "River bridge construction" });
  const input = { q: "current river bridge", scope: "working", projectId, limit: 2 } as const;
  const result = mode === "local" ? search(deps, input) : (await plan(input))();
  expect(result.workingRecords.map(r => r.id).sort()).toEqual(reports.sort());
});

it("distinguishes incidental link hosts from substantive words in long review-heavy searches", async () => {
  const { deps, projectId, add, plan } = await fixture();
  const common = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const report = { ...common, subject: "Synthetic PR review evidence", sourceEventAt: when, volatile: 1 };
  const host = "https://forge.example.com/team/";
  for (let n = 0; n < 20; n++) add({ ...report, text: host + n });
  const relevant = add({ ...report, text: "Bridge designs " + host });
  const task = add({ ...common, type: "action", subject: "River bridge designs" });
  const input = { q: "Which river bridge designs are currently using Forge components?",
    scope: "working", projectId, limit: 5 } as const;
  for (const result of [search(deps, input), (await plan(input))()]) {
    expect(result.workingRecords.map(r => r.id)).toEqual([relevant, task]);
  }
  expect(search(deps, { ...input, q: "current Forge review evidence" }).workingRecords).toHaveLength(5);
  expect(search(deps, { ...input, q: "Forge" }).workingRecords).toHaveLength(5);
});

it("keeps stem, prefix and concept matches outside review link hosts", async () => {
  const { deps, projectId, add, plan } = await fixture();
  const report = { reviewStatus: "proposed", evidenceBasis: "agent_report",
    subject: "Synthetic PR review evidence", sourceEventAt: when, volatile: 1 } as const;
  const host = "https://forge.example.com/team";
  const ids = ["Bridge design", "Bridgework", "Verificare"].map(word =>
    add({ ...report, text: word + " " + host }));
  add({ ...report, text: host });
  add({ ...report, text: "https://bridgework.example.com/team" });
  add({ ...report, text: "https://bridge.example.com/team" });
  add({ ...report, text: "https://reader@example.org/team" });
  const input = { q: "Which bridges currently require additional maintenance using Forge components and org verification?",
    scope: "working", projectId, limit: 5 } as const;
  for (const result of [search(deps, input), (await plan(input))()]) {
    expect(result.workingRecords.map(r => r.id).sort()).toEqual(ids.sort());
  }
});

it("does not mistake routine status words in a checkpoint for a topical match", async () => {
  const { deps, projectId, add, plan } = await fixture();
  const common = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const report = { ...common, subject: "Synthetic PR review evidence", sourceEventAt: when, volatile: 1,
    text: "Result https://forge.example.com/team" };
  const make = (summary: string) => add({ ...report, valueJson: JSON.stringify({
    kind: "working_checkpoint", summary, nextAction: null, blockers: [], artifactRefs: [],
  }) });
  make("Current pending result");
  add({ ...report, text: "https://current.example.com" });
  add({ ...report, text: "https://pending.example.com" });
  const target = make("Bridge maintenance");
  const task = add({ ...common, type: "action", subject: "Bridge design" });
  const input = { q: "Sunt active schimbările făcute pe Forge pentru proiecte cu bridge design?",
    projectId, scope: "working", limit: 5 } as const;
  for (const result of [search(deps, input), (await plan(input))()]) {
    expect(result.workingRecords.map(r => r.id)).toEqual([target, task]);
  }
});

describe("related context in project proposals", () => {
  const fact = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const checkpoint = (fields: object) => ({
    ...fact, valueJson: JSON.stringify({ kind: "working_checkpoint", projectLevelIntent: "project_note", ...fields }),
  });

  it("distinguishes requested times in a plan from an observation", async () => {
    const { add, deps, projectId } = await fixture();
    const planned = add(checkpoint({ nextAction: "Send ferry notices at 08:15 and 15:10" }));
    const actual = add(checkpoint({ outcome: "Ferry notices received at 8:15", nextAction: "Check at 08:15 and 15:10" }));
    const find = (q: string, includeHistorical = false) => search(deps, {
      projectId, q, scope: "working", includeHistorical,
    }).workingRecords;
    const rows = find("Were both ferry notices delivered at 8:15 and 15:10?");
    expect(rows.map(r => [r.id, r.temporal?.contextOnly])).toEqual([[actual, undefined], [planned, "planned_time"]]);
    for (const q of ["Programul pentru ferry notices la 8:15", "Ferry notices delivered at 08:17",
      "Were ferry notices scheduled or delivered at 08:15?"]) {
      expect(find(q).find(r => r.id === planned)?.temporal?.contextOnly).toBeUndefined();
    }
    expect(find("Ferry notices delivered at 8:15", true).some(r => r.temporal?.contextOnly)).toBe(false);
  });

  it("separates artifact matches after both lexical and assisted ranking", async () => {
    const { add, deps, projectId, plan, ai } = await fixture();
    const artifactRefs = ["exports/meadow-orchid.txt"];
    const indirect = add(checkpoint({ artifactRefs }));
    const direct = add(checkpoint({ artifactRefs, summary: "Orchid policy" }));
    const input = { projectId, scope: "working", q: "Explain meadow versus orchid responsibilities" } as const;
    for (const result of [search(deps, input), (await plan(input))()]) {
      expect(result.workingRecords.map(r => [r.id, r.temporal?.contextOnly]))
        .toEqual([[direct, undefined], [indirect, "artifact_match"]]);
      expect(result.ranking?.notes.join(" ")).toContain("Artifact");
    }
    expect(ai.decide).toHaveBeenCalledOnce();
    for (const q of ["meadow orchid file paths", "istoricul meadow orchid", "fișiere meadow orchid"]) {
      const row = search(deps, { ...input, q }).workingRecords.find(r => r.id === indirect);
      expect(row).toBeDefined();
      expect(row?.temporal?.contextOnly).toBeUndefined();
    }
  });

  it("requires a consecutive linked chain and keeps the last transition", async () => {
    const { add, deps, projectId } = await fixture();
    const taskId = randomUUID();
    const step = (revision: number, previousRecordId: string | null) => add({
      ...fact, subject: "task-progress", text: "River bridge safety",
      recordedAt: `2024-06-0${revision + 4}T12:00:00Z`,
      valueJson: JSON.stringify({ kind: "task_progress", taskId, revision, previousRecordId }),
    });
    const flags = () => search(deps, { projectId, q: "check river crossing bridge", scope: "working" })
      .workingRecords.filter(r => r.temporal?.contextOnly === "earlier_progress").map(r => r.id);
    const first = step(1, null), second = step(2, first);
    expect(flags()).toEqual([]);
    step(3, second);
    expect(flags()).toEqual([first]);
    step(3, second);
    expect(flags()).toEqual([]);
  });

  it("checks patch series, reversals, project scope and both clocks", async () => {
    const { add, deps, projectId, foreign } = await fixture();
    const put = (version: string, fields: Partial<typeof records.$inferInsert> = {}) => add({
      ...checkpoint({}), subject: "Ferry v" + version + " release verified", text: "Harbor route state",
      sourceEventAt: "2024-06-06T09:00:00Z", recordedAt: "2024-06-06T10:00:00Z", ...fields,
    });
    const first = put("1.2.9", { recordedAt: when, sourceEventAt: when });
    const flags = (q = "current harbor route status") => search(deps, { projectId, scope: "working", q, limit: 15 })
      .workingRecords.filter(r => r.temporal?.contextOnly).map(r => r.id);
    put("1.2.10", { projectId: foreign });
    put("1.3.0");
    put("1.2.12", { sourceEventAt: when });
    put("1.2.13", { recordedAt: when });
    put("1.2.14-beta");
    expect(flags()).toEqual([]);
    put("1.2.10");
    expect(flags()).toEqual([first]);
    for (const word of ["plant", "planta", "planet", "programmer", "programator", "comparable"]) {
      expect(flags("current harbor route " + word + " status"), word).toEqual([first]);
    }
    for (const word of ["plans", "planuri", "planificarea", "programului", "programări", "schedule", "compară"]) {
      expect(flags("current harbor route " + word + " status"), word).toEqual([]);
    }
    expect(flags("Care e starea publicării pentru harbor route?")).toEqual([first]);
    expect(flags("What is the release status of harbor route?")).toEqual([first]);
    expect(flags("Care era starea publicării pentru harbor route?")).toEqual([]);
    expect(flags("Care e starea publicării pentru harbor route v1.2.9?")).toEqual([]);
    expect(flags("compare current harbor route releases")).toEqual([]);
    expect(flags("current harbor route v1.2.9")).toEqual([]);
    put("1.2.11", { text: "Harbor route rollback" });
    expect(flags()).toEqual([]);
  });

  it("reconsiders patch hints when assisted retrieval finds a reversal", async () => {
    const { add, deps, plan, projectId } = await fixture();
    const patch = (n: number, text: string) => {
      const recordedAt = "2024-06-0" + n + "T12:00:00Z";
      return add({ ...checkpoint({}), subject: "Orchid v2.4." + n + " release", text,
        recordedAt, sourceEventAt: recordedAt });
    };
    const first = patch(1, "Garden transport");
    patch(2, "Garden transport");
    const reversal = patch(3, "Rollback");
    const input = { projectId, q: "current garden transport status", scope: "working", limit: 5 } as const;
    const lexical = search(deps, input).workingRecords;
    expect(lexical.some(r => r.id === reversal)).toBe(false);
    expect(lexical.find(r => r.id === first)?.temporal?.contextOnly).toBe("earlier_patch");
    const result = (await plan(input))();
    expect(result.workingRecords.map(r => r.id)).toEqual(expect.arrayContaining([first, reversal]));
    expect(result.workingRecords.some(r => r.temporal?.contextOnly)).toBe(false);
    expect(result.ranking?.notes.join(" ")).not.toContain("newer patch");
  });

  it("uses a protected phrase as evidence against an earlier patch hint", async () => {
    const { add, deps, plan, projectId } = await fixture();
    const patch = (n: number, text: string) => {
      const recordedAt = "2024-06-0" + n + "T12:00:00Z";
      return add({ ...checkpoint({}), subject: "Clover v3.1." + n + " release", text,
        recordedAt, sourceEventAt: recordedAt });
    };
    const first = patch(1, "Valley ferry");
    patch(2, "Valley ferry");
    const q = "current valley ferry status";
    const reversal = patch(3, q + " rollback");
    const input = { projectId, q, scope: "working", limit: 5 } as const;
    for (const result of [search(deps, input), (await plan(input))()]) {
      expect(result.workingRecords.map(r => r.id)).toEqual(expect.arrayContaining([first, reversal]));
      expect(result.workingRecords.some(r => r.temporal?.contextOnly)).toBe(false);
    }
  });

  it("can recover a specific direct pair while retaining the first five", async () => {
    const { add, deps, projectId } = await fixture();
    for (let i = 0; i < 10; i++) add({ ...checkpoint({}), subject: "Garden river transport " + i });
    const target = add({ ...checkpoint({}), subject: "Tulip", text: "Orchid" });
    const input = { q: "which garden river transport handles orchid and tulip", projectId, scope: "working" } as const;
    const before = search(deps, { ...input, limit: 5 }).workingRecords;
    const after = search(deps, { ...input, limit: 10 }).workingRecords;
    expect(after.slice(0, 5).map(r => r.id)).toEqual(before.map(r => r.id));
    expect(after[5]?.id).toBe(target);
  });
});

it.each([0, 1, 4, 7])("uses vacant decision slots with %i qualifying facts", async (count) => {
  const { add, ai, plan } = await fixture();
  for (let i = 0; i < 8; i++) {
    add({ subject: (i < count ? "fact" : "reject") + i, text: "river" });
    add({ subject: "note" + i, text: "canal", reviewStatus: "proposed", evidenceBasis: "agent_report" });
  }
  vi.mocked(ai.embed).mockImplementationOnce(async texts =>
    texts.map(text => text.startsWith("reject") ? [0, 1] : [1, 0]));
  const result = (await plan({ scope: "all", limit: 10 }))();
  const facts = Math.min(4, count);
  expect(ai.decide).toHaveBeenCalledTimes(1);
  const [payload, questions] = vi.mocked(ai.decide).mock.calls[0]!;
  expect(questions).toHaveLength(8);
  expect(payload).not.toContain("reject");
  expect(result.records).toHaveLength(facts);
  expect(result.workingRecords).toHaveLength(8 - facts);
  expect(new Set([...result.records, ...result.workingRecords].map(row => row.id)).size).toBe(8);
});

it("finds direct numbered review evidence without giving it release status", async () => {
  const { add, deps, projectId } = await fixture();
  const fact = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;
  const q = "Verifică dacă PR #72 a trecut ambele review-uri după repornire";
  for (const suffix of ["PR #720", "PR #72 și PR #84", "/pull/72", "PR #72b"]) {
    add({ ...fact, subject: "review", text: q.replace("PR #72", suffix) });
  }
  const link = add({ ...fact, subject: "PR review evidence", text: "https://github.com/example/demo/pull/72#issuecomment-1" });
  const report = add({ ...fact, subject: "progress", text: "Review for PR #72 concluded" });
  const find = (term: string) => search(deps, { q: term, projectId, scope: "working", limit: 2 }).workingRecords;
  const rows = find(q);
  expect(new Set(rows.map(r => r.id))).toEqual(new Set([link, report]));
  expect(rows.every(r => !r.temporal?.newerReference)).toBe(true);
  expect(find(q + " și PR #84").map(r => r.id)).not.toContain(link);
});

describe("direct bilingual working evidence", () => {
  const working = { reviewStatus: "proposed", evidenceBasis: "agent_report" } as const;

  it("recovers a translated title without changing the first six or crossing a cutoff", async () => {
    const { add, deps, projectId, foreign } = await fixture();
    const q = "Care era raportul zilnic despre portul Delta?";
    const find = (limit: number) => search(deps, {
      projectId, q, scope: "working", limit, recordedThrough: "2024-06-07T00:00:00Z",
    }).workingRecords.map(r => r.id);
    for (let i = 0; i < 15; i++)
      add({ ...working, subject: "Portul Delta " + i, text: "Raportul despre feribot" });
    const direct = { ...working, subject: "Delta daily report", text: "Route closures" };
    const before = find(6);
    add({ ...direct, projectId: foreign });
    add({ ...direct, updatedAt: "2024-06-08T00:00:00Z" });
    const target = add(direct);
    expect(find(10).slice(0, 7)).toEqual([...before, target]);
    expect(find(6)).toEqual(before);
    expect(search(deps, { q, projectId, scope: "working", match: "phrase" }).workingRecords).toEqual([]);
  });

  it("gives a qualified recent translation a decision slot while respecting both gates", async () => {
    const { add, plan, ai, cache } = await fixture();
    for (let i = 0; i < 16; i++)
      add({ ...working, subject: "Route " + i, text: "Sailboat port " + i });
    const target = add({ ...working, subject: "Weekly maintenance report", text: "New timetable" });
    const search = async (similarity: number, confidence: number) => {
      vi.mocked(ai.embed).mockImplementationOnce(async texts => texts.map(t =>
        t.startsWith("Weekly") ? [similarity, Math.sqrt(1 - similarity ** 2)] : [1, 0]));
      vi.mocked(ai.decide).mockImplementationOnce(async (input, questions) => {
        const { items } = JSON.parse(input);
        expect(questions.length).toBeLessThanOrEqual(8);
        expect(input.includes("Weekly")).toBe(similarity >= 0.35);
        return Object.fromEntries(questions.map(q => [q.name,
          items[q.name].startsWith("Weekly") ? confidence : 0.1]));
      });
      return (await plan({ scope: "working", q: "Raportul săptămânal pentru port" }))()
        .workingRecords.map(row => row.id);
    };
    cache.put = () => {};
    expect(await search(0.1, 0.95)).not.toContain(target);
    expect(await search(0.5, 0.4)).not.toContain(target);
    expect(await search(0.5, 0.95)).toContain(target);
    expect(ai.decide).toHaveBeenCalledTimes(3);
  });
});
