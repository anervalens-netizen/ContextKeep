import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { projects, recordEvidence, records, sources, supersessions } from "../src/db/schema.js";
import {
  applyPortableDump,
  buildPortableJsonDump,
  PORTABLE_DUMP_EXCLUDED,
  PORTABLE_DUMP_INCLUDED,
  summarizePortableDump,
} from "../src/services/portable-dump.js";
import { expectStatus, getInboxCandidates, makeTestApp, reviewCurrent } from "./helpers.js";

describe("A4 portable JSON dump v3", () => {
  it("exports only the round-trippable portable entity contract", async () => {
    const t = await makeTestApp({ seed: false });
    try {
      const imported = await t.post("/api/imports/text", {
        text: "fact: portable dump round trip keeps evidence-linked records",
        adapterId: "faketest",
      });
      expect(imported.statusCode).toBe(201);

      const dump = buildPortableJsonDump(t.app.ck.deps, { actor: "test:export" });
      expect(dump.format).toBe("contextkeep.json_dump");
      expect(dump.version).toBe(3);
      expect(dump.contract.kind).toBe("portable_seed");
      expect(dump.contract.exactDisasterRecovery).toBe(false);
      expect(dump.contract.exactRecoveryMechanism).toBe("sqlite_backup");
      expect(dump.contract.included).toEqual([...PORTABLE_DUMP_INCLUDED]);
      expect(dump.contract.excluded).toEqual([...PORTABLE_DUMP_EXCLUDED]);

      const raw = dump as unknown as Record<string, unknown>;
      for (const key of PORTABLE_DUMP_INCLUDED) expect(Array.isArray(raw[key])).toBe(true);
      for (const key of ["conflicts", "importJobs", "handoffs", "auditEvents", "ownerCredentials", "sessions"]) {
        expect(Object.prototype.hasOwnProperty.call(raw, key)).toBe(false);
      }
    } finally {
      await t.cleanup();
    }
  });

  it("round-trips the v3 portable entities and preserves the original payload SHA", async () => {
    const sourceApp = await makeTestApp({ seed: false });
    const targetApp = await makeTestApp({ seed: false });
    try {
      const imported = await sourceApp.post("/api/imports/text", {
        text: "fact: A4 v3 round trip has one source and one proposed record",
        adapterId: "faketest",
      });
      expect(imported.statusCode).toBe(201);
      const dump = buildPortableJsonDump(sourceApp.app.ck.deps, { actor: "test:source" });
      const summary = summarizePortableDump(dump);
      expect(summary.ok).toBe(true);

      const counters = applyPortableDump(
        targetApp.app.ck.deps,
        { dump, mode: "merge", source: "test:v3" },
        { actor: "test:target", requestId: "portable-v3-roundtrip" },
      );
      expect(counters.blocked).toBe(0);
      if (summary.ok) expect(counters.dumpSha256).toBe(summary.sha256);

      const sourceRows = targetApp.app.ck.deps.db.select().from(sources).all();
      const recordRows = targetApp.app.ck.deps.db.select().from(records).all();
      expect(sourceRows).toHaveLength(1);
      expect(recordRows).toHaveLength(1);
      expect(recordRows[0]!.text).toContain("A4 v3 round trip");
    } finally {
      await sourceApp.cleanup();
      await targetApp.cleanup();
    }
  });

  it("audits each original v2/v3 payload once, even under a reused request ID", async () => {
    const t = await makeTestApp({ seed: false });
    try {
      const deps = t.app.ck.deps;
      const ctx = { actor: "test:import", requestId: "same-request" };
      const v3 = buildPortableJsonDump(deps, { actor: "test:export" });
      const { contract, ...entities } = v3;
      const v2 = { ...entities, version: 2 };
      const expected = [];
      for (const dump of [v2, { ...v2, contract }, v3]) {
        const source = "test:input-" + expected.length;
        const counters = applyPortableDump(deps, { dump, mode: "merge", source }, ctx);
        const sha = createHash("sha256").update(JSON.stringify(dump)).digest("hex");
        expect(counters.dumpSha256).toBe(sha);
        expected.push({
          detail: {
            mode: "merge", source, version: dump.version, compatibilityEngineVersion: 1,
            ...("contract" in dump ? { contract: "portable_seed" } : {}),
          },
          after: counters,
        });
      }
      const rows = deps.sqlite.prepare(`
        SELECT detail_json, after_ref FROM audit_events
        WHERE action='import_dump.applied' AND request_id=? ORDER BY rowid
      `).all(ctx.requestId) as { detail_json: string; after_ref: string }[];
      expect(rows.map(row => ({ detail: JSON.parse(row.detail_json), after: JSON.parse(row.after_ref) }))).toEqual(expected);
    } finally {
      await t.cleanup();
    }
  });

  it("requires the declared v3 contract even when called without a route preflight", async () => {
    const t = await makeTestApp({ seed: false });
    try {
      const deps = t.app.ck.deps;
      const ctx = { actor: "test:import" };
      const dump = { ...buildPortableJsonDump(deps, ctx), contract: null };
      expect(summarizePortableDump(dump)).toMatchObject({ ok: false, code: "invalid_dump" });
      expect(() => applyPortableDump(deps, { dump, mode: "merge", source: "fixture" }, ctx))
        .toThrow("dump.contract");
      expect(deps.sqlite.prepare("SELECT id FROM audit_events WHERE action='import_dump.applied'").all()).toEqual([]);
    } finally {
      await t.cleanup();
    }
  });

  it("rejects invalid explicit dump enums before modifying a merge or reset", async () => {
    const t = await makeTestApp({ seed: false });
    try {
      const deps = t.app.ck.deps;
      const ctx = { actor: "test:import" };
      const base = buildPortableJsonDump(deps, ctx);
      expectStatus(await t.post("/api/projects", { name: "Original" }), 200);
      for (const [table, key, value] of [
        ["projects", "lifecycle", "invented"],
        ["sources", "kind", "invented"],
        ["sources", "provenanceBasis", "invented"],
        ["records", "type", "invented"],
        ["records", "reviewStatus", "invented"],
        ["records", "evidenceBasis", "invented"],
        ["records", "evidenceBasis", null],
        ["records", "taskStatus", 1],
        ["recordEvidence", "relation", "invented"],
        ["recordEvidence", "relation", null],
      ] as const) {
        const dump = { ...base, projects: [{ id: "p", name: "New" }], [table]: [{ [key]: value }] };
        const message = `Invalid value in dump.${table}[0].${key}.`;
        expect(summarizePortableDump(dump)).toEqual({ ok: false, code: "invalid_dump", message });
        for (const mode of ["merge", "reset"] as const) {
          expect(() => applyPortableDump(deps, { dump, mode, source: "fixture" }, ctx)).toThrow(message);
        }
      }
      expect(deps.db.select().from(projects).all()).toMatchObject([{ name: "Original" }]);
      expect(deps.sqlite.prepare("SELECT id FROM audit_events WHERE action='import_dump.applied'").all()).toEqual([]);
    } finally {
      await t.cleanup();
    }
  });

  it("keeps legacy defaults and requires supporting evidence for accepted records", async () => {
    const t = await makeTestApp({ seed: false });
    try {
      const deps = t.app.ck.deps;
      const ctx = { actor: "test:import" };
      const dump = {
        format: "contextkeep.json_dump", version: 1, projects: [], supersessions: [],
        sources: [{ id: "s", contentHash: "sample", kind: "manual", provenanceBasis: "document" }],
        sourceExcerpts: [{ id: "e", sourceId: "s", exactText: "Sample", endOffset: 6 }],
        records: [{ id: "r", subject: "Probe", text: "Sample" }],
        recordEvidence: [{ recordId: "r", excerptId: "e" }],
      };
      expectStatus(await t.post("/api/projects", { name: "Original" }), 200);
      const disputed = {
        ...dump, version: 2,
        records: [{ ...dump.records[0], reviewStatus: "accepted", evidenceBasis: "document", taskStatus: null }],
        recordEvidence: [{ ...dump.recordEvidence[0], relation: "contradicts" }],
      };
      for (const mode of ["merge", "reset"] as const) {
        expect(() => applyPortableDump(deps, { dump: disputed, mode, source: "fixture" }, ctx))
          .toThrow("no evidence supporting it");
        expect(deps.db.select().from(projects).all()).toMatchObject([{ name: "Original" }]);
        expect(deps.db.select().from(sources).all()).toEqual([]);
        expect(deps.db.select().from(records).all()).toEqual([]);
      }
      expect(applyPortableDump(deps, { dump, mode: "merge", source: "fixture" }, ctx).accepted).toBe(4);
      expect(deps.db.select().from(records).get()).toMatchObject({
        type: "fact", reviewStatus: "proposed", evidenceBasis: "agent_report", taskStatus: null,
      });
      expect(deps.db.select().from(recordEvidence).get()).toMatchObject({ relation: "supports" });
    } finally {
      await t.cleanup();
    }
  });

  it("rolls a reset back if its audit event cannot be saved", async () => {
    const t = await makeTestApp({ seed: false });
    try {
      const deps = t.app.ck.deps;
      const ctx = { actor: "test:import" };
      const empty = buildPortableJsonDump(deps, ctx);
      expectStatus(await t.post("/api/projects", { name: "Surviving project" }), 200);
      deps.sqlite.exec(`
        CREATE TEMP TRIGGER reject_import_audit BEFORE INSERT ON audit_events
        WHEN NEW.action='import_dump.applied' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
      `);
      expect(() => applyPortableDump(deps, { dump: empty, mode: "reset", source: "fixture" }, ctx))
        .toThrow("audit unavailable");
      expect(deps.db.select().from(projects).all()).toMatchObject([{ name: "Surviving project" }]);
    } finally {
      await t.cleanup();
    }
  });

  it("round-trips confirmed supersessions without non-portable import-job foreign keys", async () => {
    const sourceApp = await makeTestApp({ seed: false });
    const targetApp = await makeTestApp({ seed: false });
    try {
      const projectRes = await sourceApp.post("/api/projects", { name: "Portable corrections" });
      expectStatus(projectRes, 200);
      const project = projectRes.json<{ id: string }>();

      const first = await sourceApp.post("/api/corrections", {
        statement: "Portable policy starts in mode A.",
        projectId: project.id,
        scopeProjectIds: [],
        supersedesRecordIds: [],
        lifecycleChange: null,
        recordType: "fact",
        subject: "portable-policy",
        predicate: "mode",
      });
      expectStatus(first, 201);
      const firstPreview = first.json<{ jobId: string; proposedRecordIds: string[] }>();
      const firstConfirm = await sourceApp.post(`/api/corrections/${firstPreview.jobId}/confirm`, {});
      expectStatus(firstConfirm, 200);

      const second = await sourceApp.post("/api/corrections", {
        statement: "Portable policy now uses mode B.",
        projectId: project.id,
        scopeProjectIds: [],
        supersedesRecordIds: [firstPreview.proposedRecordIds[0]!],
        lifecycleChange: null,
        recordType: "fact",
        subject: "portable-policy",
        predicate: "mode",
      });
      expectStatus(second, 201);
      const secondPreview = second.json<{ jobId: string }>();
      const secondConfirm = await sourceApp.post(`/api/corrections/${secondPreview.jobId}/confirm`, {});
      expectStatus(secondConfirm, 200);

      const dump = buildPortableJsonDump(sourceApp.app.ck.deps, { actor: "test:a05" });
      expect(dump.supersessions).toHaveLength(1);
      expect((dump.supersessions[0] as { jobId?: unknown }).jobId).toBeNull();

      const counters = applyPortableDump(
        targetApp.app.ck.deps,
        { dump, mode: "merge", source: "test:a05" },
        { actor: "test:a05-target" },
      );
      expect(counters.blocked).toBe(0);
      const restored = targetApp.app.ck.deps.db.select().from(supersessions).all();
      expect(restored).toHaveLength(1);
      expect(restored[0]!.jobId).toBeNull();
    } finally {
      await sourceApp.cleanup();
      await targetApp.cleanup();
    }
  });

  it("remaps deduplicated source, excerpt and record IDs during merge", async () => {
    const sourceApp = await makeTestApp({ seed: false });
    const targetApp = await makeTestApp({ seed: false });
    try {
      const payload = {
        text: "fact: portable duplicate content must merge through canonical IDs",
        adapterId: "faketest",
        title: "same content",
      };
      expectStatus(await sourceApp.post("/api/imports/text", payload), 201);
      expectStatus(await targetApp.post("/api/imports/text", payload), 201);

      const sourceBefore = sourceApp.app.ck.deps.db.select().from(sources).get()!;
      const targetBefore = targetApp.app.ck.deps.db.select().from(sources).get()!;
      expect(sourceBefore.id).not.toBe(targetBefore.id);
      expect(sourceBefore.contentHash).toBe(targetBefore.contentHash);

      const dump = buildPortableJsonDump(sourceApp.app.ck.deps, { actor: "test:a06" });
      const counters = applyPortableDump(
        targetApp.app.ck.deps,
        { dump, mode: "merge", source: "test:a06" },
        { actor: "test:a06-target" },
      );
      expect(counters.blocked).toBe(0);
      expect(targetApp.app.ck.deps.db.select().from(sources).all()).toHaveLength(1);
      expect(targetApp.app.ck.deps.db.select().from(records).all()).toHaveLength(1);
      expect(targetApp.app.ck.deps.db.select().from(recordEvidence).all()).toHaveLength(1);
    } finally {
      await sourceApp.cleanup();
      await targetApp.cleanup();
    }
  });

  it("preserves volatile record state and project contentVersion", async () => {
    const sourceApp = await makeTestApp({ seed: false });
    const targetApp = await makeTestApp({ seed: false });
    try {
      const projectRes = await sourceApp.post("/api/projects", { name: "Portable freshness" });
      expectStatus(projectRes, 200);
      const project = projectRes.json<{ id: string }>();
      const imported = await sourceApp.post("/api/imports/text", {
        text: "volatile-fact: portable freshness metadata must survive",
        adapterId: "faketest",
        projectId: project.id,
      });
      expectStatus(imported, 201);
      const candidate = (await getInboxCandidates(sourceApp, project.id))[0]!;
      const accepted = await reviewCurrent(sourceApp, [candidate.id], "accept");
      expectStatus(accepted, 200);
      sourceApp.app.ck.deps.db.update(projects).set({ contentVersion: 42 }).run();

      const dump = buildPortableJsonDump(sourceApp.app.ck.deps, { actor: "test:a07" });
      const counters = applyPortableDump(
        targetApp.app.ck.deps,
        { dump, mode: "reset", source: "test:a07" },
        { actor: "test:a07-target" },
      );
      expect(counters.blocked).toBe(0);
      const restoredProject = targetApp.app.ck.deps.db.select().from(projects).get()!;
      const restoredRecord = targetApp.app.ck.deps.db.select().from(records).get()!;
      expect(restoredProject.contentVersion).toBe(42);
      expect(restoredRecord.volatile).toBe(1);
    } finally {
      await sourceApp.cleanup();
      await targetApp.cleanup();
    }
  });

  it("keeps legacy version 1 dumps import-compatible", async () => {
    const t = await makeTestApp({ seed: false });
    try {
      const v1 = {
        format: "contextkeep.json_dump",
        version: 1,
        exportedAt: new Date().toISOString(),
        projects: [],
        sources: [],
        sourceExcerpts: [],
        records: [],
        recordEvidence: [],
        supersessions: [],
      };
      expect(summarizePortableDump(v1).ok).toBe(true);
      const result = applyPortableDump(
        t.app.ck.deps,
        { dump: v1, mode: "merge", source: "test:v1" },
        { actor: "test:v1" },
      );
      expect(result.blocked).toBe(0);
    } finally {
      await t.cleanup();
    }
  });
});
