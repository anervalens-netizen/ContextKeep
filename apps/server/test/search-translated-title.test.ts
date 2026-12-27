import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { projects, records } from "../src/db/schema.js";
import { translatedTitle } from "../src/services/search-language.js";
import { buildSearchProfile, search } from "../src/services/search.js";
import { makeTestApp } from "./helpers.js";

it("recovers a translated operation missing from the lexical window within project and time bounds", async () => {
  const t = await makeTestApp({ mcpToken: randomUUID() });
  try {
    const deps = t.app.ck.deps;
    const projectId = randomUUID(), other = randomUUID();
    const start = "2024-06-02T00:00:00.000Z";
    for (const id of [projectId, other])
      deps.db.insert(projects).values({ id, name: id, createdAt: start, updatedAt: start }).run();
    const add = (subject: string, extra: Partial<typeof records.$inferInsert> = {}) => {
      const id = randomUUID();
      deps.db.insert(records).values({
        id, projectId, type: "fact", subject, text: "Confirmed", recordDedupHash: id,
        recordedAt: start, createdAt: start, updatedAt: start, reviewStatus: "proposed",
        evidenceBasis: "agent_report", ...extra,
      }).run();
      return id;
    };
    const q = "După review, ce s-a livrat pentru exportul săptămânal?";
    const ask = (args: Partial<Parameters<typeof search>[1]> = {}) => search(deps, {
      projectId, scope: "working", q, limit: 10, recordedThrough: start, ...args,
    }).workingRecords.map(r => r.id);
    for (let i = 0; i < 95; i++) add("review notes " + i);
    const before = ask();
    const title = "Weekly export confirmation";
    const excluded = [
      add(title, { projectId: other }), add(title, { updatedAt: "2024-06-02T00:00:00.000001Z" }),
      add(title, { reviewStatus: "accepted" }), add(title, { evidenceBasis: "document" }),
      add(title, { effectiveTo: "2024-06-03T00:00:00Z" }),
      add("Weekly exportX"), add("Weekly export", { predicate: "blocker_resolution" }),
    ];
    const target = add(title);
    const rows = ask();
    expect(rows.slice(0, 6)).toEqual(before.slice(0, 6));
    expect(rows.slice(6, 8)).toContain(target);
    expect(rows.filter(id => id === target)).toHaveLength(1);
    expect(rows.filter(id => excluded.includes(id))).toEqual([]);
    for (const args of [
      { match: "phrase" as const }, { includeHistorical: true }, { projectId: other, type: "action" },
      { q: q + " PR #717" }, { q: q + " Meridian" }, { q: q + " acum" }, { q: q + " anterior" },
    ]) expect(ask(args)).not.toContain(target);
    const reverse = add("Recuperarea în producție");
    expect(ask({ q: "production recovery" })).toContain(reverse);
    expect(ask({ q: "production recovery", type: "action" })).not.toContain(reverse);
    expect(ask({ q: "production recovery", recordedFrom: "2024-06-03" })).not.toContain(reverse);
  } finally { await t.cleanup(); }
});

it("requires a compound operation and keeps qualifiers and whole words", () => {
  const match = (q: string, title: string) => translatedTitle(buildSearchProfile(q), q)?.matches(title) ?? false;
  expect(match("exportul lunar Delta", "Delta monthly export")).toBe(true);
  expect(match("exportul lunar Delta", "Omega monthly export")).toBe(false);
  expect(match("exportul lunar", "Monthly exporter")).toBe(false);
  expect(match("exportul lunar", "Monthly export")).toBe(true);
  expect(match("exportul lunar", "Exportul lunar")).toBe(false);
  expect(match("lunar monthly", "Monthly")).toBe(false);
  expect(match("raport lunar", "Monthly report")).toBe(false);
  expect(match("fără exportul lunar", "Monthly export")).toBe(false);
  expect(match("exportul lunar din calendar", "Monthly export")).toBe(false);
  expect(match("exportul lunar", "Monthly export " + "x".repeat(512))).toBe(false);
});
