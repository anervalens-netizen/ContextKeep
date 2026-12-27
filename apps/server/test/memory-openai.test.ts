import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryAI,
  MemoryAIError,
} from "../src/services/memory-openai.js";

const request = vi.fn<typeof fetch>();
const settle = vi.fn<(actual: number) => void>();
const reserve = vi.fn((_maximum: number) => settle);
const controller = new AbortController();
const options = {
  key: "synthetic-provider-only",
  signal: controller.signal,
  reserve,
};
const ai = createMemoryAI(options);
const model = "gpt-6-luna";
const question = {
  name: "relevant",
  instruction: "Is there evidence of rain?",
};
const input = "The road was wet.";
const usage = { input_tokens: 100, output_tokens: 0, total_tokens: 100 };
const answer = { type: "predicate", name: question.name, probability: 0.75 };
const decision = { model, usage, answers: [answer] };
const proposal = {
  summary: "A wet road.",
  proposals: [{ text: "Check rainfall.", refs: ["r1"] }],
};
const message = {
  type: "message",
  status: "completed",
  role: "assistant",
  content: [{ type: "output_text", text: JSON.stringify(proposal) }],
};
const completion = {
  model: "gpt-6-luna-2026-01-01",
  usage: { ...usage, output_tokens: 12, total_tokens: 112 },
  status: "completed",
  output: [message],
  incomplete_details: null,
  error: null,
};
function vector(index: number) {
  return {
    index,
    embedding: Array.from({ length: 512 }, (_, i) => Number(i === index)),
  };
}
function embeddings(data = [vector(0)]) {
  return {
    model: "text-embedding-3-small",
    usage: { prompt_tokens: 55, total_tokens: 55 },
    data,
  };
}
function reply(value: unknown) {
  request.mockResolvedValueOnce(Response.json(value));
}
function bodyFor(endpoint: string) {
  expect(request).toHaveBeenCalledTimes(1);
  const [url, init] = request.mock.calls[0]!;
  expect(url).toBe("https://api.openai.com/v1/" + endpoint);
  expect(init).toMatchObject({
    method: "POST",
    redirect: "error",
    signal: expect.any(AbortSignal),
    headers: {
      Authorization: "Bearer " + options.key,
      "Content-Type": "application/json",
    },
  });
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(reserve.mock.invocationCallOrder[0]).toBeLessThan(
    request.mock.invocationCallOrder[0]!,
  );
  expect(settle).toHaveBeenCalledTimes(1);
  expect(settle.mock.calls[0]![0]).toBeLessThanOrEqual(
    reserve.mock.calls[0]![0],
  );
  return JSON.parse(String(init!.body));
}

beforeEach(() => {
  vi.clearAllMocks();
  request.mockReset();
  vi.stubGlobal("fetch", request);
  vi.stubEnv("CK_OPENAI_BASE_URL", "https://untrusted.example.invalid");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ME-39 provider contracts", () => {
  it("requests fixed-size float vectors and maps indexes to input order", async () => {
    reply(embeddings([vector(1), vector(0)]));
    const texts = ["wet", "dry"];
    expect(await ai.embed(texts)).toEqual([
      vector(0).embedding,
      vector(1).embedding,
    ]);
    expect(bodyFor("embeddings")).toEqual({
      model: "text-embedding-3-small",
      input: texts,
      encoding_format: "float",
      dimensions: 512,
    });
    expect(settle).toHaveBeenCalledWith(2);
  });

  it.each([
    [[vector(0)]],
    [[vector(0), vector(0)]],
    [[vector(0), vector(2)]],
    [[vector(0), { index: 1, embedding: [1] }]],
    [[vector(0), { index: 1, embedding: Array(512).fill(0) }]],
    [[vector(0), { index: 1, embedding: Array(512).fill("1") }]],
  ])("rejects incomplete or malformed vector batches %#", async (data) => {
    reply(embeddings(data));
    await expect(ai.embed(["wet", "dry"])).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("uses named predicates and accounts for cache reads and writes once", async () => {
    const other = { name: "dry", instruction: "Is the road dry?" };
    reply({
      ...decision,
      answers: [{ ...answer, name: other.name, probability: 0 }, answer],
      usage: {
        ...usage,
        input_tokens_details: { cached_tokens: 40, cache_write_tokens: 40 },
      },
    });
    expect(await ai.decide(input, [question, other])).toEqual({
      dry: 0,
      relevant: 0.75,
    });
    expect(bodyFor("decisions")).toEqual({
      model,
      input,
      prompt_cache_options: { mode: "explicit" },
      questions: [question, other].map((q) => ({
        type: "predicate",
        instructions: q.instruction,
        name: q.name,
      })),
    });
    expect(settle).toHaveBeenCalledWith(8);
  });

  it.each([
    { answers: [] },
    { answers: [{ ...answer, probability: 1.01 }] },
    { answers: [{ ...answer, name: "unexpected" }] },
    { answers: [{ type: "refusal", name: question.name }] },
    { answers: [answer, answer] },
    { model: "gpt-6-luna-unexpected" },
  ])(
    "never interprets an unbound or refused answer as a probability %#",
    async (extra) => {
      reply({ ...decision, ...extra });
      await expect(ai.decide(input, [question])).rejects.toBeInstanceOf(
        MemoryAIError,
      );
    },
  );

  it("rejects duplicate answer names even if the answer count is correct", async () => {
    reply({ ...decision, answers: [answer, answer] });
    await expect(
      ai.decide(input, [question, { ...question, name: "other" }]),
    ).rejects.toBeInstanceOf(MemoryAIError);
  });

  it("requires a single structured assistant message, with tools and storage off", async () => {
    reply({ ...completion, output: [{ type: "reasoning" }, message] });
    expect(await ai.respond(input)).toEqual(proposal);
    expect(bodyFor("responses")).toMatchObject({
      model,
      input,
      store: false,
      tool_choice: "none",
      tools: [],
      reasoning: { effort: "none" },
      service_tier: "default",
      prompt_cache_options: { mode: "explicit" },
      max_output_tokens: 1536,
      text: {
        format: {
          type: "json_schema",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["summary", "proposals"],
          },
        },
      },
    });
    expect(settle).toHaveBeenCalledWith(16);
  });

  it.each([
    { status: "incomplete" },
    { incomplete_details: { reason: "length" } },
    { output: [{ ...message, status: "incomplete" }] },
    { output: [message, message] },
    { output: [{ ...message, content: [{ type: "refusal" }] }] },
    { output: [message, { type: "function_call" }] },
    ...[
      "malformed",
      JSON.stringify({ ...proposal, accepted: true }),
      JSON.stringify({ ...proposal, proposals: [{ text: "Claim", refs: [] }] }),
    ].map((text) => ({
      output: [{ ...message, content: [{ type: "output_text", text }] }],
    })),
  ])(
    "ignores incomplete, ambiguous or unsafe drafts while retaining billed usage %#",
    async (extra) => {
      reply({ ...completion, ...extra });
      await expect(ai.respond(input)).rejects.toBeInstanceOf(MemoryAIError);
      expect(settle).toHaveBeenCalledWith(16);
    },
  );
});

describe("ME-39 limits and failure isolation", () => {
  it("checks input before spending and never sends after a denied reservation", async () => {
    for (const promise of [
      ai.embed([]),
      ai.embed(["🟢".repeat(2048)]),
      ai.embed(Array(65).fill(input)),
      ai.decide(input, [question, question]),
      ai.decide(input, []),
      ai.respond("   "),
      ai.respond("x".repeat(192 * 1024)),
      createMemoryAI({ ...options, key: "bad\nheader" }).respond(input),
      createMemoryAI({
        ...options,
        signal: AbortSignal.abort("private"),
      }).respond(input),
    ])
      await expect(promise).rejects.toBeInstanceOf(MemoryAIError);
    expect(reserve).not.toHaveBeenCalled();
    reserve.mockImplementationOnce(() => {
      throw new MemoryAIError("budget");
    });
    await expect(ai.respond(input)).rejects.toMatchObject({ code: "budget" });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { ...usage, input_tokens: -1 },
    { ...usage, total_tokens: 99 },
    { ...usage, input_tokens: 1e8, total_tokens: 1e8 },
    { ...usage, input_tokens_details: { cached_tokens: 101 } },
  ])(
    "leaves the reservation in place with unusable usage %#",
    async (invalid) => {
      reply({ ...decision, usage: invalid });
      await expect(ai.decide(input, [question])).rejects.toMatchObject({
        code: "invalid_usage",
      });
      expect(settle).not.toHaveBeenCalled();
    },
  );

  it.each([401, 403, 429, 500, 307])(
    "does not propagate provider error bodies or retry HTTP %i",
    async (status) => {
      request.mockResolvedValueOnce(
        new Response("private response", { status }),
      );
      await expect(ai.respond(input)).rejects.toMatchObject({
        message:
          status === 429
            ? "rate_limited"
            : [401, 403].includes(status)
              ? "access_denied"
              : "provider_rejected",
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect(settle).not.toHaveBeenCalled();
    },
  );

  it("bounds streamed results without a Content-Length", async () => {
    request.mockResolvedValueOnce(new Response("x".repeat(128 * 1024 + 1)));
    await expect(ai.respond(input)).rejects.toMatchObject({
      code: "response_too_large",
    });
    expect(settle).not.toHaveBeenCalled();
  });

  it("sanitizes transport exceptions and enforces a deadline", async () => {
    request.mockRejectedValueOnce(new Error("private diagnostic"));
    await expect(ai.embed([input])).rejects.toMatchObject({
      message: "transport_error",
    });
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    request.mockImplementationOnce(
      (_, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () =>
            reject(new Error("private timeout")),
          );
        }),
    );
    const pending = ai.respond(input);
    deadline.abort();
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
    expect(request).toHaveBeenCalledTimes(2);
    expect(settle).not.toHaveBeenCalled();
  });
});

it("starts a separate I/O deadline per stage after reservation", async () => {
  const events: string[] = [];
  const startTimer = (stage: string) => {
    events.push(stage);
    return () => events.push("end " + stage);
  };
  const timeouts = vi.spyOn(AbortSignal, "timeout");
  const searchAI = createMemoryAI({ ...options, search: { expiresAt: performance.now() + 15000, startTimer } });
  reply(embeddings());
  reply(decision);
  await searchAI.embed([input]);
  await searchAI.decide(input, [question]);
  expect(timeouts.mock.calls.filter(([ms]) => ms === 6000)).toHaveLength(2);
  expect(events).toEqual(["embeddings", "decisions"].flatMap(stage => [
    "reserve", "end reserve", stage, "end " + stage, "settle", "end settle",
  ]));
});

it("does not dispatch after a slow reservation or refund uncertain I/O", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const searchAI = createMemoryAI({
    ...options,
    search: { expiresAt: 15000, startTimer: () => () => {} },
    reserve: () => {
      clock.mockReturnValue(15001);
      return settle;
    },
  });
  await expect(searchAI.embed([input])).rejects.toMatchObject({ code: "timeout" });
  expect(request).not.toHaveBeenCalled();
  expect(settle).toHaveBeenCalledWith(0);
  request.mockRejectedValueOnce(new Error("lost response"));
  await expect(ai.embed([input])).rejects.toMatchObject({ code: "transport_error" });
  expect(settle).toHaveBeenCalledTimes(1);
});
