import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, linkSync, truncateSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initializeMemoryLedger } from "../src/services/memory-ledger.js";
import { loadConfig } from "../src/config.js";
import {
  MemoryBudget,
  memoryRedactor,
  MemoryRuntime,
} from "../src/services/memory-runtime.js";
import { makeTestApp, type TestApp } from "./helpers.js";

const key = "synthetic-provider-only";
const settings = { projects: ["*"], key, monthlyMicroUsd: 5_000_000 };
const token = randomUUID();
const apps: TestApp[] = [];
const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ck-cost-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) await app.cleanup();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const t = await makeTestApp({ mcpToken: token, memoryAI: settings });
  apps.push(t);
  const projectId = (
    await t.post("/api/projects", { name: "Synthetic hill" })
  ).json<{ id: string }>().id;
  const rpc = async (method: string, params: unknown) => {
    const response = await t.app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        authorization: "Bearer " + token,
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: randomUUID(), method, params },
    });
    expect(response.statusCode).toBe(200);
    return response.json().result;
  };
  const call = async (name: string, args: object) =>
    (await rpc("tools/call", { name, arguments: args })).structuredContent;
  const note = await call("add_owner_note", {
    projectId,
    recordType: "decision",
    statement: "Icy rotor blades stop wind turbines.",
    idempotencyKey: randomUUID(),
  });
  expect(note.error).toBeUndefined();
  const task = await call("create_task", {
    projectId,
    title: "Winter maintenance",
    objective: "Inspect equipment",
    evidenceText: "Maintenance plan",
    status: "in_progress",
    clientId: "sample",
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  });
  expect(task.taskId).toBeTruthy();
  const args = {
    projectId,
    q: "Freezing weather shutdown",
    representation: "cards",
  };
  return { rpc, call, projectId, args, taskId: task.taskId, t };
}

function provider() {
  const request = vi.fn(async (url: string, opts: RequestInit) => {
    const b = JSON.parse(String(opts.body));
    const usage = { input_tokens: 100, output_tokens: 0, total_tokens: 100 };
    const out = url.endsWith("/embeddings")
      ? {
          data: b.input.map((_: unknown, index: number) => ({
            index,
            embedding: [1, ...Array(511).fill(0)],
          })),
          usage: { prompt_tokens: 20, total_tokens: 20 },
        }
      : url.endsWith("/decisions")
        ? {
            answers: b.questions.map(({ name }: { name: string }) => ({
              type: "predicate",
              name,
              probability: 0.99,
            })),
            usage,
          }
        : {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({
                      summary: "Check the evidence",
                      proposals: [{ text: "Inspect this", refs: ["r1"] }],
                    }),
                  },
                ],
              },
            ],
            usage,
          };
    return Response.json({ model: b.model, ...out });
  });
  vi.stubGlobal("fetch", request);
  return request;
}

describe("OpenAI memory policy, accounting and end-to-end MCP", () => {
  it("requires explicit project opt-in, an independent key and a positive limit", () => {
    const project = randomUUID();
    const env = { OPENAI_API_KEY: key, CK_MEMORY_AI_PROJECTS: project };
    expect(loadConfig(env).memoryAI).toEqual({
      ...settings,
      projects: [project],
    });
    expect(loadConfig({ OPENAI_API_KEY: key }).memoryAI).toBeUndefined();
    expect(loadConfig({ CK_MEMORY_AI_PROJECTS: "*" }).memoryAI).toBeUndefined();
    expect(
      loadConfig({ ...env, CK_MEMORY_AI_MONTHLY_USD: "0" }).memoryAI,
    ).toBeUndefined();
    expect(() => loadConfig({ ...env, CK_SESSION_SECRET: key })).toThrow(
      /independent/,
    );
    expect(() =>
      loadConfig({ ...env, CK_MEMORY_AI_PROJECTS: "*,bad" }),
    ).toThrow();
  });
  it("excludes secrets and removes common personal references", () => {
    const sanitize = memoryRedactor([key]);
    for (const text of [
      '{"password":"synthetic-value"}',
      '{"api_key":"synthetic-value"}',
      '{"access_token":"sample"}',
      key,
      "Bearer abcdefgh",
      "password=hunter23",
      "-----BEGIN EXAMPLE-----",
      "token=foo",
    ])
      expect(sanitize(text)).toBe("");
    expect(
      sanitize(
        "a@example.invalid https://example.invalid/path /home/test/code 192.0.2.1 " +
          randomUUID(),
      ),
    ).toBe("[email] [url] [path] [ip] [id]");
  });
  it("requires explicit reconciliation and cannot reinitialize or follow a replaced ledger", () => {
    const dir = temp();
    const month = new Date().toISOString().slice(0, 7);
    const file = path.join(dir, "memory-cost", "usage.sqlite");
    const a = new MemoryBudget(dir, 1000);
    expect(() => a.interaction()(1)).toThrow("ledger_unavailable");
    expect(() => initializeMemoryLedger(dir, "2000-01", 0)).toThrow();
    expect(() => initializeMemoryLedger(dir, month, -1)).toThrow();
    initializeMemoryLedger(dir, month, 997);
    expect(() => initializeMemoryLedger(dir, month, 0)).toThrow();
    expect(() => a.interaction()(4)).toThrow("budget");
    a.interaction()(3);
    a.close();
    const duplicate = path.join(dir, "link");
    linkSync(file, duplicate);
    expect(() => a.interaction()(1)).toThrow("ledger_unavailable");
    rmSync(duplicate);
    truncateSync(file);
    expect(() => a.interaction()(1)).toThrow("ledger_unavailable");
  });
  it("keeps local search on a fresh restore without a ledger and never contacts the provider", async () => {
    const { call, args, t, projectId, taskId } = await fixture();
    rmSync(path.join(t.dataDir, "memory-cost"), { recursive: true });
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const input = { ...args, q: "wind turbines" };
    const expected = await call("search_context", {
      ...input,
      localOnly: true,
    });
    expect(expected.records).toHaveLength(1);
    expect(await call("search_context", input)).toEqual(expected);
    expect(
      (await call("analyze_memory", { projectId, taskId })).error.code,
    ).toBe("memory_ai_ledger_unavailable");
    expect(request).not.toHaveBeenCalled();
  });
  it("distinguishes a reconciled but exhausted allowance from a missing ledger", async () => {
    const { call, t, projectId, taskId } = await fixture();
    rmSync(path.join(t.dataDir, "memory-cost"), { recursive: true });
    initializeMemoryLedger(
      t.dataDir,
      new Date().toISOString().slice(0, 7),
      settings.monthlyMicroUsd,
    );
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    expect(
      (await call("analyze_memory", { projectId, taskId })).error.code,
    ).toBe("memory_ai_budget");
    expect(request).not.toHaveBeenCalled();
  });
  it("reserves atomically across clients, restarts and ambiguous provider outcomes", () => {
    const dir = temp();
    initializeMemoryLedger(dir, new Date().toISOString().slice(0, 7), 0);
    const a = new MemoryBudget(dir, 1000),
      b = new MemoryBudget(dir, 1000);
    const settle = a.interaction()(900);
    expect(() => b.interaction()(101)).toThrow("budget");
    settle(90);
    expect(() => settle(0)).toThrow("invalid_usage");
    b.interaction()(910);
    a.close();
    b.close();
    const c = new MemoryBudget(dir, 1000);
    expect(() => c.interaction()(1)).toThrow("budget");
    c.close();
    const d = new MemoryBudget(dir, 100000);
    const reserve = d.interaction();
    reserve(24000)(100);
    expect(() => reserve(1001)).toThrow("budget");
    d.close();
  });
  it("bounds project, revision, request concurrency and shutdown", async () => {
    const runtime = new MemoryRuntime(
      { ...settings, projects: ["active"] },
      temp(),
      [],
    );
    runtime.cache("active", "v1").put("a", "value", [1]);
    expect(runtime.cache("active", "v1").get("a", "value")).toEqual([1]);
    expect(runtime.cache("active", "v2").get("a", "value")).toBeUndefined();
    expect(runtime.cache("other", "v1").get("a", "value")).toBeUndefined();
    const work = vi.fn(async () => 1);
    await expect(
      runtime.run("analysis", "other", undefined, work),
    ).rejects.toMatchObject({ code: "memory_ai_disabled" });
    await expect(
      runtime.run("search", "active", AbortSignal.abort(), work),
    ).rejects.toMatchObject({ code: "memory_ai_cancelled" });
    const jobs = Array.from({ length: 4 }, () =>
      runtime.run("search", "active", undefined, async () => 1),
    );
    await expect(
      runtime.run("analysis", "active", undefined, work),
    ).rejects.toMatchObject({ code: "memory_ai_busy" });
    await Promise.all(jobs);
    runtime.close();
    await expect(
      runtime.run("search", "active", undefined, work),
    ).rejects.toMatchObject({ code: "memory_ai_cancelled" });
    expect(work).not.toHaveBeenCalled();
  });
  it("negotiates the optional tool and calls all three APIs without writing the task", async () => {
    const { rpc, call, projectId, taskId, args, t } = await fixture();
    const tools = (await rpc("tools/list", {})).tools;
    expect(tools).toHaveLength(65);
    expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThan(200_000);
    for (const name of ["analyze_memory", "search_context"])
      expect(
        tools.find((tool: { name: string }) => tool.name === name).annotations,
      ).toMatchObject({
        openWorldHint: true,
        readOnlyHint: true,
        idempotentHint: false,
      });
    expect(JSON.stringify(await call("get_capabilities", {}))).not.toContain(
      key,
    );
    const request = provider();
    const rejected = await call("analyze_memory", {
      projectId,
      taskId,
      focus: '{"password":"synthetic-value"}',
    });
    expect(rejected.error.code).toBe("memory_analysis_input_rejected");
    const db = t.app.ck.handle.sqlite;
    const before = db.prepare("SELECT total_changes() n").get();
    const local = await call("search_context", { ...args, localOnly: true });
    expect(local.records).toHaveLength(0);
    await call("search_context", { q: args.q });
    await call("search_context", { ...args, match: "phrase" });
    await call("search_context", { ...args, q: "PR #17" });
    await call("resume_task", {
      projectId,
      taskId,
      depth: "compact",
      format: "structured",
      protectCurrent: true,
      totalContextBudgetChars: 12000,
    });
    expect(request).not.toHaveBeenCalled();
    const result = await call("search_context", args);
    expect(result.records).toHaveLength(1);
    expect(result.records[0].evidenceVersion).toBeTruthy();
    expect(result.budget.actualBytes).toBe(
      Buffer.byteLength(JSON.stringify(result)),
    );
    const advice = await call("analyze_memory", { projectId, taskId });
    expect(advice).toMatchObject({
      advisoryOnly: true,
      startsExecution: false,
      continuity: { nextAction: null },
      proposals: [{ refs: ["r1"] }],
    });
    for (const card of advice.evidence) {
      const evidence = await call("get_record", {
        projectId,
        recordId: card.recordId,
        expectedRevision: card.revision,
        expectedEvidenceVersion: card.evidenceVersion,
        includeUnreviewed: card.reviewStatus === "proposed",
      });
      expect(evidence.error).toBeUndefined();
      expect(evidence.evidenceVersion).toBe(card.evidenceVersion);
    }
    expect(request.mock.calls.map(([url]) => url.split("/").pop())).toEqual([
      "embeddings",
      "decisions",
      "decisions",
      "responses",
    ]);
    for (const [, init] of request.mock.calls) {
      const outbound = String(init.body);
      for (const value of [token, key, projectId, taskId])
        expect(outbound).not.toContain(value);
    }
    expect(db.prepare("SELECT total_changes() n").get()).toEqual(before);
  });
  it("cancels stalled provider I/O at the search deadline and returns local evidence only", async () => {
    const { call, args } = await fixture();
    const input = { ...args, q: "wind turbines" };
    const expected = await call("search_context", {
      ...input,
      localOnly: true,
    });
    const clock = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 6000 ? clock.signal : timeout(ms)));
    const request = vi.fn(
      async (_url: string, opts: RequestInit) =>
        new Promise<Response>((_, reject) => {
          opts.signal!.addEventListener(
            "abort",
            () => reject(new Error("synthetic transport abort")),
            { once: true },
          );
          clock.abort();
        }),
    );
    vi.stubGlobal("fetch", request);
    try {
      expect(await call("search_context", input)).toEqual(expected);
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0]![1].signal?.aborted).toBe(true);
    } finally {
      deadline.mockRestore();
    }
  });
  it("uses fresh local search on provider errors and suppresses retries", async () => {
    const { call, projectId, taskId, args } = await fixture();
    const request = vi.fn(async () => new Response(null, { status: 429 }));
    vi.stubGlobal("fetch", request);
    const input = { ...args, q: "wind turbines" };
    const local = await call("search_context", { ...input, localOnly: true });
    expect(local.records).toHaveLength(1);
    expect(await call("search_context", input)).toEqual(local);
    expect(
      (await call("analyze_memory", { projectId, taskId })).error,
    ).toMatchObject({
      code: "memory_ai_busy",
      retryable: false,
      nextAction: "use_resume_task_or_local_search",
    });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
