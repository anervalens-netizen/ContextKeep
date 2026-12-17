import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "./helpers.js";

const fetchMock = vi.fn();
const usage = { input_tokens: 11, output_tokens: 22 };
const privateText = "Synthetic private provider detail";
beforeEach(() => {
  vi.stubEnv("OPENAI_API_KEY", "synthetic-provider-key");
  vi.stubEnv("CK_OPENAI_MODEL", "synthetic-response-model");
  vi.stubEnv("CK_OPENAI_BASE_URL", "https://provider.example.invalid/v1");
  vi.stubEnv("CK_OPENAI_INPUT_USD_PER_MTOK", "3");
  vi.stubEnv("CK_OPENAI_OUTPUT_USD_PER_MTOK", "15");
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function envelope(extra: Record<string, unknown> = {}) {
  return {
    id: "synthetic-response-private",
    status: "completed",
    output: [{ type: "message", status: "completed", content: [
      { type: "output_text", text: JSON.stringify({ candidates: [] }) },
    ] }],
    usage,
    ...extra,
  };
}
function response(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}
type JobRow = { stage: string; error_code: string | null; usage_json: string | null };
function resultJobs(t: Awaited<ReturnType<typeof makeTestApp>>) {
  const rows = t.app.ck.deps.sqlite.prepare("SELECT stage,error_code,usage_json FROM import_jobs").all() as JobRow[];
  return rows.map(row => ({ ...row, usage: row.usage_json ? JSON.parse(row.usage_json) : null }))
    .filter(row => row.usage?.kind !== "initial_import_claim");
}
async function assertRefusal(body: unknown, code: string, expectedUsage: unknown) {
  const t = await makeTestApp({ adapters: "manual,openai" });
  try {
    fetchMock.mockResolvedValueOnce(response(body));
    const res = await t.post("/api/imports/text", {
      text: "Synthetic rejected provider import.", adapterId: "openai",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string; details: unknown } }>().error).toMatchObject({ code, details: null });
    expect(res.payload).not.toContain(privateText);
    expect(res.payload).not.toContain("synthetic-response-private");
    expect(res.payload).not.toContain("actualUsage");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const table of ["sources", "source_excerpts", "records", "record_evidence"]) {
      const row = t.app.ck.deps.sqlite.prepare("SELECT COUNT(*) AS n FROM " + table).get() as { n: number };
      expect(row.n, table).toBe(0);
    }
    const jobs = resultJobs(t);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ stage: "failed", error_code: code });
    expect(jobs[0]!.usage.actualUsage).toEqual(expectedUsage);
    const audit = await t.get("/api/audit?action=provider_call.response_refused");
    expect(audit.json<Array<unknown>>()).toHaveLength(1);
    expect(audit.payload).toContain(code);
    expect(audit.payload).not.toContain(privateText);
    expect(audit.payload).not.toContain("synthetic-response-private");
    expect(JSON.stringify(jobs)).not.toContain(privateText);
    expect(JSON.stringify(jobs)).not.toContain("synthetic-response-private");
  } finally { await t.cleanup(); }
}
const actualUsage = { inputTokens: 11, outputTokens: 22, estCostUsd: 0.000363, model: "synthetic-response-model" };

describe("provider refusals preserve billing evidence without importing candidates", () => {
  it.each([
    ["unfinished response", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }],
    ["failed response", { status: "failed", error: { message: privateText } }],
    ["unfinished output item", { output: [{ status: "in_progress", content: [] }] }],
  ])("persists one failed result job for %s", async (_label, extra) => {
    await assertRefusal(envelope(extra as Record<string, unknown>), "openai_incomplete_output", actualUsage);
  });

  it.each([
    ["output object", {}],
    ["null output item", [null]],
    ["null content item", [{ content: [null] }]],
    ["content object", [{ content: {} }]],
    ["invalid structured JSON", [{ content: [{ type: "output_text", text: "{broken" }] }]],
    ["missing candidates", [{ content: [{ type: "output_text", text: "{}" }] }]],
  ])("maps malformed %s to a safe refusal", async (_label, output) => {
    await assertRefusal(envelope({ output }), "openai_malformed_output", actualUsage);
  });

  it.each([null, [], "synthetic malformed envelope", 42])("refuses non-object envelope %# without invented usage", async body => {
    await assertRefusal(body, "openai_malformed_output", null);
  });

  it.each([
    undefined,
    { input_tokens: -1, output_tokens: 22 },
    { input_tokens: 11.5, output_tokens: 22 },
  ])("keeps unavailable or invalid token counters unknown %#", async invalidUsage => {
    await assertRefusal(envelope({ status: "incomplete", usage: invalidUsage }), "openai_incomplete_output", null);
  });

  it("audits a refused response whose actual cost exceeds the preflight bound", async () => {
    const t = await makeTestApp({ adapters: "manual,openai" });
    try {
      fetchMock.mockResolvedValueOnce(response(envelope({
        status: "incomplete", usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
      })));
      const res = await t.post("/api/imports/text", {
        text: "Synthetic rejected cost anomaly.", adapterId: "openai",
      });
      expect(res.statusCode).toBe(409);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(resultJobs(t)[0]!.usage.actualUsage.estCostUsd).toBe(18);
      const audit = await t.get("/api/audit?action=provider_call.cost_accounting_anomaly");
      expect(audit.json<Array<unknown>>()).toHaveLength(1);
    } finally { await t.cleanup(); }
  });

  it("retains the failed attempt after an explicit successful retry", async () => {
    const t = await makeTestApp({ adapters: "manual,openai" });
    try {
      fetchMock.mockResolvedValueOnce(response(envelope({ status: "incomplete" })));
      fetchMock.mockImplementationOnce(async (_url: unknown, init: RequestInit) => {
        const request = JSON.parse(String(init.body)) as { input: Array<{ role: string; content: string }> };
        const excerptId = request.input.find(item => item.role === "user")!.content.match(/excerpt ([a-f0-9-]+)/)![1]!;
        return response(envelope({
          usage: { input_tokens: 30, output_tokens: 40 },
          output: [{ type: "message", status: "completed", content: [{ type: "output_text", text: JSON.stringify({
            candidates: [{ type: "fact", subject: "Synthetic retry", text: "Synthetic observation.", excerptId,
              evidenceBasis: "owner_declaration", relation: "supports" }],
          }) }] }],
        }));
      });
      const input = { text: "Synthetic explicit retry observation.", adapterId: "openai" };
      const rejected = await t.post("/api/imports/text", input);
      expect(rejected.statusCode).toBe(409);
      const accepted = await t.post("/api/imports/text", input);
      expect(accepted.statusCode).toBe(201);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const jobs = resultJobs(t);
      expect(jobs).toHaveLength(2);
      expect(jobs.find(job => job.stage === "failed")!.usage.actualUsage).toEqual(actualUsage);
      expect(jobs.find(job => job.stage === "done")!.usage.actualUsage).toMatchObject({ inputTokens: 30, outputTokens: 40 });
      const rows = t.app.ck.deps.sqlite.prepare("SELECT review_status,evidence_basis FROM records").all();
      expect(rows).toEqual([{ review_status: "proposed", evidence_basis: "agent_report" }]);
    } finally { await t.cleanup(); }
  });
});

describe("refused attempts on an existing source", () => {
  it.each([
    { body: envelope({ status: "incomplete", error: { message: privateText } }), code: "openai_incomplete_output",
      expected: actualUsage, anomalies: 0 },
    { body: envelope({ output: {}, usage: { input_tokens: -1, output_tokens: 10 } }), code: "openai_malformed_output",
      expected: null, anomalies: 0 },
    { body: envelope({ output: [null], usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } }),
      code: "openai_malformed_output", expected: { inputTokens: 1_000_000, outputTokens: 1_000_000,
        estCostUsd: 18, model: actualUsage.model }, anomalies: 1 },
    { body: null, code: "openai_malformed_output", expected: null, anomalies: 0 },
  ])("retains only validated usage across an explicit retry %#", async ({ body, code, expected, anomalies }) => {
    const t = await makeTestApp({ adapters: "manual,openai" });
    try {
      const saved = await t.post("/api/imports/text", { text: "Synthetic archived source.", adapterId: "manual" });
      expect(saved.statusCode).toBe(201);
      const sourceId = saved.json<{ source: { id: string } }>().source.id;
      const path = "/api/sources/" + sourceId + "/extract";
      fetchMock.mockResolvedValueOnce(body ? response(body) : new Response(privateText));
      const refused = await t.post(path, { adapterId: "openai" });
      expect(refused.statusCode).toBe(409);
      expect(refused.json<{ error: unknown }>().error).toMatchObject({ code, details: null });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const db = t.app.ck.deps.sqlite;
      const attempt = db.prepare(`
        SELECT e.stage,e.attempts,e.last_job_id,e.last_error_code,e.actual_usage_json,
               e.preflight_usage_json,j.usage_json,j.provider_model,j.stage AS job_stage,j.error_code
        FROM source_extractions e JOIN import_jobs j ON j.id=e.last_job_id
        WHERE e.source_id=?
      `).get(sourceId) as Record<string, string>;
      expect(attempt).toMatchObject({ stage: "failed", attempts: 1, last_error_code: code, job_stage: "failed",
        error_code: code, provider_model: actualUsage.model });
      const preflight = JSON.parse(attempt.preflight_usage_json!);
      expect(preflight.model).toBe(actualUsage.model);
      expect(attempt.actual_usage_json ? JSON.parse(attempt.actual_usage_json) : null).toEqual(expected);
      expect(JSON.parse(attempt.usage_json!)).toMatchObject({ preflightUsage: preflight, actualUsage: expected });
      const audit = await t.get("/api/audit?action=provider_call.response_refused");
      expect(audit.json<Array<unknown>>()).toHaveLength(1);
      expect(audit.payload).toContain(attempt.last_job_id!);
      expect(audit.payload).toContain(code);
      const cost = await t.get("/api/audit?action=provider_call.cost_accounting_anomaly");
      expect(cost.json<Array<unknown>>()).toHaveLength(anomalies);
      for (const evidence of [JSON.stringify(attempt), refused.payload, audit.payload, cost.payload]) {
        expect(evidence).not.toContain(privateText);
        expect(evidence).not.toContain("synthetic-response-private");
      }
      expect(db.prepare("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM record_evidence").get()).toEqual({ n: 0 });

      fetchMock.mockResolvedValueOnce(response(envelope()));
      const retry = await t.post(path, { adapterId: "openai" });
      expect(retry.statusCode).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(db.prepare("SELECT stage,usage_json FROM import_jobs WHERE id=?").get(attempt.last_job_id))
        .toEqual({ stage: "failed", usage_json: attempt.usage_json });
      expect(db.prepare("SELECT stage,attempts FROM source_extractions WHERE source_id=?").get(sourceId))
        .toEqual({ stage: "done", attempts: 2 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='provider_call.response_refused'").get())
        .toEqual({ n: 1 });
    } finally { await t.cleanup(); }
  });
});
