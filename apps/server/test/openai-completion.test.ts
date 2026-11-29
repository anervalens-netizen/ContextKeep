import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openaiAdapter } from "../src/adapters/openai.js";

const excerptId = "11111111-1111-4111-8111-111111111111";
const input = {
  sourceId: "synthetic-source",
  projectId: null,
  authorLabel: null,
  eventAt: null,
  excerpts: [{ id: excerptId, text: "Synthetic observation.", startOffset: 0, endOffset: 22 }],
};
const candidate = {
  type: "fact", subject: "Synthetic completion guard", predicate: null,
  valueJson: null, text: "Synthetic observation.", evidenceBasis: "owner_declaration",
  taskStatus: null, sourceEventAt: null, excerptId, relation: "supports",
  confidence: 0.9, volatile: false,
};
const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubEnv("OPENAI_API_KEY", "synthetic-provider-key");
  vi.stubEnv("CK_OPENAI_BASE_URL", "https://provider.example.invalid/v1");
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function response(extra: Record<string, unknown> = {}, itemStatus: unknown = "completed") {
  return new Response(JSON.stringify({
    status: "completed",
    error: null,
    incomplete_details: null,
    output: [{ type: "message", status: itemStatus, content: [
      { type: "output_text", text: JSON.stringify({ candidates: [candidate] }) },
    ] }],
    usage: { input_tokens: 10, output_tokens: 20 },
    ...extra,
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("explicit provider completion evidence", () => {
  it.each(["incomplete", "failed", "cancelled", "queued", "in_progress"])(
    "rejects %s even when the extracted JSON is complete", async status => {
      fetchMock.mockResolvedValueOnce(response({ status }));
      await expect(openaiAdapter.extract!(input)).rejects.toMatchObject({
        status: 409, code: "openai_incomplete_output",
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects an incomplete output message under completed response", async () => {
    fetchMock.mockResolvedValueOnce(response({}, "incomplete"));
    await expect(openaiAdapter.extract!(input)).rejects.toMatchObject({
      status: 409, code: "openai_incomplete_output",
    });
  });

  it.each([
    { incomplete_details: { reason: "max_output_tokens" } },
    { error: { code: "synthetic_failure", message: "Synthetic detail must stay private." } },
    { status: null }, { status: "unknown-future-status" },
  ])("rejects conflicting or unknown completion evidence %#", async extra => {
    fetchMock.mockResolvedValueOnce(response(extra));
    await expect(openaiAdapter.extract!(input)).rejects.toMatchObject({
      status: 409, code: "openai_incomplete_output",
    });
  });

  it("accepts completed evidence and preserves proposal-only provenance", async () => {
    fetchMock.mockResolvedValueOnce(response());
    const result = await openaiAdapter.extract!(input);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({ excerptId, evidenceBasis: "agent_report" });
    expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 20 });
  });

  it("preserves legacy envelopes without status metadata", async () => {
    fetchMock.mockResolvedValueOnce(response({ status: undefined }, undefined));
    const result = await openaiAdapter.extract!(input);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.evidenceBasis).toBe("agent_report");
  });

  it("does not expose provider error text in its failure", async () => {
    fetchMock.mockResolvedValueOnce(response({
      status: "failed",
      error: { code: "synthetic_failure", message: "Synthetic private provider detail" },
    }));
    const error = await openaiAdapter.extract!(input).then(
      () => { throw new Error("expected refusal"); },
      value => value,
    );
    expect(error).toMatchObject({ status: 409, code: "openai_incomplete_output" });
    expect(error.message).not.toContain("Synthetic private provider detail");
  });
});
