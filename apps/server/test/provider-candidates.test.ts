import { afterEach, expect, it, vi } from "vitest";
import type { ImportPreviewDto } from "@contextkeep/shared";
import { extractExistingSource } from "../src/services/extraction.js";
import { expectStatus, makeTestApp } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["deepseek", "minimax", "openai"])(
  "%s rejects invalid evidence and counts skipped candidates on import and re-extraction",
  async (adapterId) => {
    vi.stubEnv(`${adapterId.toUpperCase()}_API_KEY`, "test-key");
    const mock = vi.fn(async (_url: string, init: RequestInit) => {
      const excerptId = /--- excerpt ([\w-]+) \(offset/.exec(String(init.body))![1];
      const valid = { type: "fact", subject: "sample", text: "Sample " + excerptId, excerptId };
      const fact = { ...valid, evidenceBasis: "document" };
      const content = JSON.stringify({
        // The provider must not be able to inflate the adapter's own counters.
        candidateDiagnostics: { invalidProviderCandidates: 100 },
        candidates: [
          { ...valid, evidenceBasis: "owner_declaration", relation: "contradicts" },
          { ...valid, evidenceBasis: "invented" },
          { ...valid, evidenceBasis: null },
          valid,
          { ...fact, text: "Invalid relation", relation: "unsupported" },
          { ...fact, text: "Invalid task", taskStatus: "invented" },
          { ...fact, text: " " },
          { ...fact, text: "Unknown excerpt", excerptId: "untrusted-excerpt-id" },
        ],
      });
      return Response.json({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
        output: [{ type: "message", content: [{ type: "output_text", text: content }] }],
        usage: { prompt_tokens: 40, completion_tokens: 10, input_tokens: 40, output_tokens: 10 },
      });
    });
    vi.stubGlobal("fetch", mock);
    const t = await makeTestApp({ seed: false, adapters: "manual," + adapterId });
    try {
      const imported = await t.post("/api/imports/text", { text: "Synthetic evidence", adapterId });
      expectStatus(imported, 201);
      const archived = await t.post("/api/imports/text", { text: "Different synthetic passage", adapterId: "manual" });
      expectStatus(archived, 201);
      const extracted = await extractExistingSource(
        t.app.ck.deps,
        { sourceId: archived.json<ImportPreviewDto>().source!.id, adapterId },
        { actor: "test:extract" },
      );
      expect(mock).toHaveBeenCalledTimes(2);
      const db = t.app.ck.deps.sqlite;
      for (const result of [imported.json<ImportPreviewDto>(), extracted]) {
        expect(result.candidateCount).toBe(1);
        expect(result.warnings).toContain("6 malformed provider candidate(s) were skipped.");
        expect(result.warnings).toContain("1 candidate(s) with unknown excerpt ids were skipped.");
        expect(result.warnings.join(" ")).toContain("downgraded to agent_report");
        expect(result.warnings.join(" ")).not.toContain("untrusted-excerpt-id");
        const job = db.prepare("SELECT usage_json FROM import_jobs WHERE id=?").get(result.jobId) as { usage_json: string };
        expect(JSON.parse(job.usage_json)).toMatchObject({
          candidates: 8, created: 1, clampedOwnerDeclarations: 1,
          invalidProviderCandidates: 6, invalidExcerptCandidates: 1,
          actualUsage: { inputTokens: 40, outputTokens: 10 },
        });
      }
      const rows = db.prepare(`
        SELECT r.review_status, r.evidence_basis, e.relation
        FROM records r JOIN record_evidence e ON e.record_id=r.id
      `).all();
      expect(rows).toEqual(Array(2).fill({ review_status: "proposed", evidence_basis: "agent_report", relation: "contradicts" }));
    } finally {
      await t.cleanup();
    }
  },
);
