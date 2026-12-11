import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { normalizeUtcIso } from "../src/lib/time.js";
import { makeTestApp, type TestApp } from "./helpers.js";

const TOKEN_PRIMARY = crypto.randomBytes(32).toString("hex");
const TOKEN_ANTIGRAVITY = crypto.randomBytes(32).toString("hex");
const TOKEN_CHATGPT = crypto.randomBytes(32).toString("hex");

const tracked: TestApp[] = [];
afterEach(async () => {
  for (const app of tracked.splice(0)) await app.cleanup();
});

async function rpc(t: TestApp, token: string, method: string, params: unknown = {}) {
  return t.app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
    },
    payload: { jsonrpc: "2.0", id: crypto.randomUUID(), method, params },
  });
}

async function call(t: TestApp, token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await rpc(t, token, "tools/call", { name, arguments: args });
  expect(response.statusCode).toBe(200);
  const body = response.json();
  expect(body.error).toBeUndefined();
  return body.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: any };
}

describe("ContextKeep MCP Antigravity ergonomics", () => {
  it("omits defaulted/nullable fields from inputSchema.required while keeping truly required fields", async () => {
    const t = await makeTestApp({ mcpToken: TOKEN_PRIMARY });
    tracked.push(t);

    const listed = await rpc(t, TOKEN_PRIMARY, "tools/list");
    expect(listed.statusCode).toBe(200);
    const byName = new Map(
      (listed.json().result.tools as Array<{ name: string; inputSchema: { required?: string[] } }>).map((tool) => [
        tool.name,
        tool.inputSchema.required ?? [],
      ]),
    );

    expect(byName.get("list_projects")).toEqual([]);
    expect(byName.get("get_portfolio")).toEqual([]);
    expect(byName.get("list_tasks")).toEqual(["projectId"]);
    expect(byName.get("resume_task")).toEqual(["projectId", "taskId"]);
    expect(byName.get("capture_work")).toEqual(
      expect.arrayContaining(["projectId", "outcome", "clientId", "sessionId", "idempotencyKey"]),
    );
    for (const optionalWithDefault of ["evidenceText", "title", "eventAt", "recordType", "subject", "progressUpdates"]) {
      expect(byName.get("capture_work")).not.toContain(optionalWithDefault);
    }
  });

  it("accepts ISO-8601 timezone offsets and normalizes them to UTC", async () => {
    const t = await makeTestApp({ mcpToken: TOKEN_PRIMARY });
    tracked.push(t);
    const projectRes = await t.post("/api/projects", { name: "Timezone ergonomics", aliases: [] });
    expect(projectRes.statusCode).toBe(200);
    const projectId = projectRes.json<{ id: string }>().id;

    const createdTask = await call(t, TOKEN_PRIMARY, "create_task", {
      projectId,
      title: "Verify timezone offset normalization",
      objective: "Ensure +02:00 timestamps normalize cleanly to UTC.",
      clientId: "antigravity",
      sessionId: "tz-session-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(createdTask.isError).not.toBe(true);
    const taskId = createdTask.structuredContent.taskId as string;

    const captured = await call(t, TOKEN_PRIMARY, "capture_work", {
      projectId,
      taskId,
      outcome: "Captured progress with local +02:00 offset.",
      eventAt: "2026-12-10T22:00:00+02:00",
      clientId: "antigravity",
      sessionId: "tz-session-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(captured.isError).not.toBe(true);

    const recordId = captured.structuredContent.outcome.recordId as string;
    const row = t.app.ck.handle.sqlite
      .prepare("SELECT source_event_at AS sourceEventAt FROM records WHERE id = ?")
      .get(recordId) as { sourceEventAt: string };
    expect(row.sourceEventAt).toBe("2026-12-10T20:00:00.000Z");

    const sourceImport = await call(t, TOKEN_PRIMARY, "add_source", {
      projectId,
      text: "Source note captured at Bucharest local time.",
      eventAt: "2026-12-10T22:00:00+02:00",
      clientId: "antigravity",
      sessionId: "tz-session-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(sourceImport.isError).not.toBe(true);
    const sourceRow = t.app.ck.handle.sqlite
      .prepare("SELECT event_at AS eventAt FROM sources WHERE id = ?")
      .get(sourceImport.structuredContent.source.id) as { eventAt: string };
    expect(sourceRow.eventAt).toBe("2026-12-10T20:00:00.000Z");

    const digest = await call(t, TOKEN_PRIMARY, "get_changes_digest", {
      projectId,
      since: "2026-12-10T00:00:00+02:00",
    });
    expect(digest.isError).not.toBe(true);
    expect(digest.structuredContent.items.length).toBeGreaterThan(0);
  });

  it("emits compact hashed stateToken and compact projections for get_portfolio and list_tasks", async () => {
    const t = await makeTestApp({ mcpToken: TOKEN_PRIMARY });
    tracked.push(t);
    const projectRes = await t.post("/api/projects", { name: "Compact projection test", aliases: [] });
    expect(projectRes.statusCode).toBe(200);
    const projectId = projectRes.json<{ id: string }>().id;

    const createdTask = await call(t, TOKEN_PRIMARY, "create_task", {
      projectId,
      title: "Compact projection task",
      objective: "A".repeat(1200),
      clientId: "antigravity",
      sessionId: "compact-session",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(createdTask.isError).not.toBe(true);
    const taskId = createdTask.structuredContent.taskId as string;

    const resumed = await call(t, TOKEN_PRIMARY, "resume_task", {
      projectId,
      taskId,
      format: "structured",
      depth: "compact",
      totalContextBudgetChars: 6000,
      protectCurrent: true,
    });
    expect(resumed.isError).not.toBe(true);
    expect(resumed.structuredContent.dossier.stateToken).toMatch(/^st1-[0-9a-f]{32}$/);
    expect(resumed.structuredContent.dossier.stateToken).toHaveLength(36);

    const fullPortfolio = await call(t, TOKEN_PRIMARY, "get_portfolio", {});
    const compactPortfolio = await call(t, TOKEN_PRIMARY, "get_portfolio", { projection: "compact" });
    expect(fullPortfolio.isError).not.toBe(true);
    expect(compactPortfolio.isError).not.toBe(true);
    expect(compactPortfolio.structuredContent.projection).toBe("compact");
    expect(compactPortfolio.structuredContent.items[0].attentionTasks).toBeUndefined();
    expect(compactPortfolio.structuredContent.items[0].tasks[0].stateToken).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(compactPortfolio.structuredContent))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(fullPortfolio.structuredContent)),
    );

    const fullTasks = await call(t, TOKEN_PRIMARY, "list_tasks", { projectId, selection: "actual_tasks" });
    const compactTasks = await call(t, TOKEN_PRIMARY, "list_tasks", {
      projectId,
      selection: "actual_tasks",
      projection: "compact",
    });
    expect(fullTasks.isError).not.toBe(true);
    expect(compactTasks.isError).not.toBe(true);
    expect(compactTasks.structuredContent.projection).toBe("compact");
    expect(compactTasks.structuredContent.items[0]).toEqual(
      expect.objectContaining({
        id: taskId,
        taskId,
        projectId,
        title: "Compact projection task",
        subject: "Compact projection task",
        state: "open",
        effectiveState: "open",
      }),
    );
    expect(compactTasks.structuredContent.items[0].text).toBeUndefined();
    expect(compactTasks.structuredContent.items[0].operationalProgress).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(compactTasks.structuredContent))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(fullTasks.structuredContent)),
    );
  });

  it("authenticates CK_MCP_CLIENT_TOKENS and attributes each bearer token to its clientId", async () => {
    const t = await makeTestApp({
      mcpToken: TOKEN_PRIMARY,
      mcpDefaultClientId: "legacy-default",
      mcpClientTokens: {
        antigravity: TOKEN_ANTIGRAVITY,
        chatgpt: TOKEN_CHATGPT,
      },
      mcpDelegateWorkingMemory: true,
    });
    tracked.push(t);

    const projectRes = await t.post("/api/projects", { name: "Attribution project", aliases: [] });
    expect(projectRes.statusCode).toBe(200);
    const projectId = projectRes.json<{ id: string }>().id;

    const agyCaps = await call(t, TOKEN_ANTIGRAVITY, "get_capabilities", {});
    expect(agyCaps.structuredContent.workingMemoryDelegation.clientId).toBe("antigravity");

    const gptCaps = await call(t, TOKEN_CHATGPT, "get_capabilities", {});
    expect(gptCaps.structuredContent.workingMemoryDelegation.clientId).toBe("chatgpt");

    const legacyCaps = await call(t, TOKEN_PRIMARY, "get_capabilities", {});
    expect(legacyCaps.structuredContent.workingMemoryDelegation.clientId).toBe("legacy-default");

    const agyWrite = await call(t, TOKEN_ANTIGRAVITY, "capture_working_memory", {
      projectId,
      outcome: "Captured using Antigravity token without explicit clientId.",
      checkpoint: { projectLevelIntent: "project_note", summary: "Token attribution check." },
      idempotencyKey: crypto.randomUUID(),
    });
    expect(agyWrite.isError).not.toBe(true);
    const agyAudit = t.app.ck.handle.sqlite
      .prepare("SELECT actor FROM audit_events WHERE target_id = ? ORDER BY timestamp DESC LIMIT 1")
      .get(agyWrite.structuredContent.outcome.recordId) as { actor: string } | undefined;
    expect(agyAudit?.actor).toContain("owner:mcp:antigravity:");

    const gptWrite = await call(t, TOKEN_CHATGPT, "capture_working_memory", {
      projectId,
      outcome: "Captured using ChatGPT token without explicit clientId.",
      checkpoint: { projectLevelIntent: "project_note", summary: "Token attribution check 2." },
      idempotencyKey: crypto.randomUUID(),
    });
    expect(gptWrite.isError).not.toBe(true);
    const gptAudit = t.app.ck.handle.sqlite
      .prepare("SELECT actor FROM audit_events WHERE target_id = ? ORDER BY timestamp DESC LIMIT 1")
      .get(gptWrite.structuredContent.outcome.recordId) as { actor: string } | undefined;
    expect(gptAudit?.actor).toContain("owner:mcp:chatgpt:");

    const badAuth = await rpc(t, "wrong-token", "tools/list");
    expect(badAuth.statusCode).toBe(401);

    const parsedConfig = loadConfig({
      CK_MCP_CLIENT_TOKENS: JSON.stringify({ antigravity: TOKEN_ANTIGRAVITY, chatgpt: TOKEN_CHATGPT }),
      CK_MCP_DELEGATE_WORKING_MEMORY: "true",
    });
    expect(parsedConfig.mcpClientTokens).toEqual({
      antigravity: TOKEN_ANTIGRAVITY,
      chatgpt: TOKEN_CHATGPT,
    });
  });

  it("keeps beta event cursors and principals independent of unrelated client tokens", async () => {
    const t1 = await makeTestApp({
      mcpClientTokens: {
        first: TOKEN_PRIMARY,
        antigravity: TOKEN_ANTIGRAVITY,
      },
    });
    tracked.push(t1);
    const projectRes = await t1.post("/api/projects", { name: "Event principal stability", aliases: [] });
    expect(projectRes.statusCode).toBe(200);
    const projectId = projectRes.json<{ id: string }>().id;
    const taskRes = await call(t1, TOKEN_ANTIGRAVITY, "create_task", {
      projectId,
      title: "Event cursor continuity",
      objective: "Ensure cursors remain valid when another client token changes.",
      clientId: "antigravity",
      sessionId: "events-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(taskRes.isError).not.toBe(true);
    const taskId = taskRes.structuredContent.taskId as string;

    const pollRequest = (cursor?: string) => ({
      method: "POST" as const,
      url: "/mcp/events-beta",
      headers: {
        authorization: `Bearer ${TOKEN_ANTIGRAVITY}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "events/poll",
        "mcp-name": "execution.finished",
      },
      payload: {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "events/poll",
        params: {
          name: "execution.finished",
          arguments: { projectId, taskId },
          ...(cursor ? { cursor } : {}),
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "antigravity-test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { "io.modelcontextprotocol/events": {} },
            },
          },
        },
      },
    });
    const firstPoll = await t1.app.inject(pollRequest());
    expect(firstPoll.statusCode).toBe(200);
    const cursor = firstPoll.json().result.cursor as string;
    expect(typeof cursor).toBe("string");

    // Restart server against the exact same SQLite DB with reordered/rotated unrelated client token.
    await t1.app.close();
    const restarted = await buildApp({
      config: {
        ...t1.config,
        mcpClientTokens: {
          antigravity: TOKEN_ANTIGRAVITY,
          rotatedOther: TOKEN_CHATGPT,
        },
      },
      logger: false,
    });
    try {
      const secondPoll = await restarted.inject(pollRequest(cursor));
      expect(secondPoll.statusCode).toBe(200);
      expect(secondPoll.json().error).toBeUndefined();
      expect(secondPoll.json().result.events).toEqual([]);
    } finally {
      await restarted.close();
    }
  });

  it("preserves sub-millisecond fractional precision when normalizing offset timestamps in observe_run", async () => {
    const t = await makeTestApp({ mcpToken: TOKEN_PRIMARY });
    tracked.push(t);
    const projectRes = await t.post("/api/projects", { name: "Sub-ms offset precision", aliases: [] });
    expect(projectRes.statusCode).toBe(200);
    const projectId = projectRes.json<{ id: string }>().id;

    const createdTask = await call(t, TOKEN_PRIMARY, "create_task", {
      projectId,
      title: "Sub-ms observe_run ordering",
      objective: "Preserve sub-millisecond precision across UTC Z and numeric offsets.",
      clientId: "antigravity",
      sessionId: "subms-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(createdTask.isError).not.toBe(true);
    const taskId = createdTask.structuredContent.taskId as string;

    const reserved = await call(t, TOKEN_PRIMARY, "reserve_run", {
      projectId,
      taskId,
      operationKey: "subms-op-1",
      inputHash: "b".repeat(64),
      device: "fixture",
      identity: "owner",
      criteria: ["Verify sub-ms ordering"],
      clientId: "antigravity",
      sessionId: "subms-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(reserved.isError).not.toBe(true);
    const runId = reserved.structuredContent.run.id as string;

    const begun = await call(t, TOKEN_PRIMARY, "begin_run", {
      projectId,
      taskId,
      runId,
      revision: reserved.structuredContent.run.revision,
      clientId: "antigravity",
      sessionId: "subms-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(begun.isError).not.toBe(true);

    const attached = await call(t, TOKEN_PRIMARY, "attach_run_job", {
      projectId,
      taskId,
      runId,
      leaseToken: begun.structuredContent.leaseToken,
      externalJobId: "job-1",
      clientId: "antigravity",
      sessionId: "subms-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(attached.isError).not.toBe(true);

    const firstObs = await call(t, TOKEN_PRIMARY, "observe_run", {
      projectId,
      taskId,
      runId,
      eventKey: "evt-1",
      externalJobId: "job-1",
      device: "fixture",
      identity: "owner",
      status: "lost",
      exitCode: null,
      observedAt: "2026-12-10T20:00:00.000100Z",
      clientId: "antigravity",
      sessionId: "subms-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(firstObs.isError).not.toBe(true);
    expect(firstObs.structuredContent.run.status).toBe("lost");

    const secondObs = await call(t, TOKEN_PRIMARY, "observe_run", {
      projectId,
      taskId,
      runId,
      eventKey: "evt-2",
      externalJobId: "job-1",
      device: "fixture",
      identity: "owner",
      status: "completed",
      exitCode: 0,
      observedAt: "2026-12-10T22:00:00.000200+02:00",
      clientId: "antigravity",
      sessionId: "subms-1",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(secondObs.isError).not.toBe(true);
    expect(secondObs.structuredContent.applied).toBe(true);
    expect(secondObs.structuredContent.run.status).toBe("completed");
    expect(normalizeUtcIso("2026-12-10T22:00:00.12+02:00")).toBe("2026-12-10T20:00:00.120Z");
    expect(normalizeUtcIso("2026-12-10T22:00:00.000200+02:00")).toBe("2026-12-10T20:00:00.000200Z");
  });
});
