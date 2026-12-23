import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp, type TestApp } from "./helpers.js";
import { decideReview } from "../src/services/review.js";
import { previewMemory } from "../src/services/memory-advice.js";
import { recallIntent } from "../src/services/recall-concepts.js";
import type { MemoryRuntime } from "../src/services/memory-runtime.js";

const token = randomBytes(32).toString("hex");
let app: TestApp, projectId: string;
const identity = () => ({
  clientId: "example",
  sessionId: "example",
  idempotencyKey: randomUUID(),
});
async function rpc(
  method: string,
  params: unknown = {},
  compact = false,
  modern = false,
) {
  const r = await app.app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      authorization: "Bearer " + token,
      accept: "application/json, text/event-stream",
      ...(compact ? { "x-contextkeep-catalog": "compact" } : {}),
      ...(modern
        ? { "mcp-protocol-version": "2026-07-28", "mcp-method": method }
        : {}),
    },
    payload: {
      jsonrpc: "2.0",
      id: randomUUID(),
      method,
      params: modern
        ? {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": {
                name: "synthetic",
                version: "1",
              },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          }
        : params,
    },
  });
  expect(r.statusCode, r.payload.slice(0, 200)).toBe(200);
  expect(r.json().error).toBeUndefined();
  return r.json().result;
}
async function call(
  name: string,
  args: Record<string, unknown>,
  compact = false,
) {
  const v = await rpc("tools/call", { name, arguments: args }, compact);
  expect(v.structuredContent.error).toBeUndefined();
  return v.structuredContent;
}
async function project(name: string) {
  return (await app.post("/api/projects", { name, aliases: [] })).json<{
    id: string;
  }>().id;
}
beforeEach(async () => {
  app = await makeTestApp({ mcpToken: token });
  projectId = await project("Example shops");
});
afterEach(async () => {
  await app.cleanup();
});
const policyText =
  "Procedura pentru angajare, transfer sau demisie. Verifică data schimbării de personal.";
const focus = "Mutăm definitiv un agent la alt magazin";
const task = async (title = focus) =>
  (
    await call("create_task", {
      projectId,
      title,
      objective: "Example task " + randomUUID(),
      ...identity(),
    })
  ).taskId;
async function note(
  statement = policyText,
  subject = "Schimbări de personal",
  id = projectId,
) {
  return (
    await call("add_owner_note", {
      projectId: id,
      statement,
      subject,
      recordType: "decision",
      ...identity(),
    })
  ).acceptedRecordIds[0];
}
function resume(taskId: string, options = {}) {
  return call("resume_task", {
    projectId,
    taskId,
    format: "structured",
    protectCurrent: true,
    depth: "compact",
    totalContextBudgetChars: 12000,
    ...options,
  });
}
describe("bounded recall", () => {
  it("reuses task matches within one generation and refreshes after a project write", async () => {
    const input = { projectId, task: focus, totalContextBudgetChars: 60000 };
    const prepare = vi.spyOn(app.app.ck.deps.sqlite, "prepare");
    const searched = () =>
      prepare.mock.calls.some(([query]) => /ck_records_fts MATCH/.test(query));
    try {
      await call("get_work_context", input);
      expect(searched()).toBe(true);
      prepare.mockClear();
      await call("get_work_context", input);
      expect(searched()).toBe(false);
      const recordId = await note();
      prepare.mockClear();
      const refreshed = await call("get_work_context", input);
      expect(searched()).toBe(true);
      expect(refreshed.relevantRules.matches[0].recordId).toBe(recordId);
    } finally {
      prepare.mockRestore();
    }
  });
  it("finds operational rules under paraphrases and preserves literal, project and temporal scope", async () => {
    const id = await note();
    await note(
      "Comision zilnic pentru agent la alt magazin",
      "Regula de comision",
    );
    const other = await project("Second shop");
    for (const q of [
      focus,
      "mutam un agent la alt magazin",
      "reassign employee to another shop",
      "transfer definitiv al unui angajat la alt magazin",
      "transfer agent",
    ]) {
      const r = await call("search_context", {
        projectId,
        q,
        localOnly: true,
        limit: 1,
      });
      expect(r.records[0]?.recordId, q).toBe(id);
    }
    for (const opts of [
      { projectId: other },
      { match: "phrase" },
      { scope: "working" },
      { recordType: "fact" },
      { recordedTo: "2001-01-01" },
    ]) {
      const r = await call("search_context", { projectId, q: focus, ...opts });
      expect(r.records.map((v: any) => v.recordId)).not.toContain(id);
    }
    for (const q of [
      "Mutăm temporar un agent la alt magazin",
      "transfer bancar magazin",
      "move software agent to another store",
      "mutăm fișiere la alt magazin",
      "comision pentru agent la alt magazin",
    ])
      expect(recallIntent(q)).toBeUndefined();
    expect(recallIntent("cum refacem dintr-o copie de backup")).toBe("restore");
    expect(recallIntent("publicăm în producție")).toBe("deployment");
  });
  it("adds at most two valid rules without changing state or bringing in sibling proposals", async () => {
    const id = await note();
    const taskId = await task(),
      sibling = await task("Independent");
    const args = {
      projectId,
      subject: "Personal",
      outcome: policyText + " Verifică separat.",
      recordType: "constraint",
      taskId: sibling,
      ...identity(),
    };
    const p = (await call("capture_work", args)).outcome;
    decideReview(
      app.app.ck.deps,
      {
        action: "accept",
        items: [{ recordId: p.recordId, revision: p.revision }],
        edits: {},
      },
      { actor: "test", requestId: randomUUID() },
    );
    await call("capture_work", {
      ...args,
      taskId,
      ...identity(),
      outcome: policyText + " Extra.",
    });
    const a = await resume(taskId);
    expect(a.dossier.nextAction).toBeNull();
    expect(a.relevantRules.matches.map((m: any) => m.recordId)).toEqual([id]);
    const w = await call("get_work_context", {
      projectId,
      taskId,
      task: focus,
    });
    expect(w.relevantRules.matches[0].recordId).toBe(id);
    expect(
      (await resume(taskId, { focus: "Actualizare index bibliotecă" }))
        .relevantRules,
    ).toBeUndefined();
    const budget = JSON.stringify(a).length - 100;
    const b = await resume(taskId, { totalContextBudgetChars: budget });
    expect(JSON.stringify(b).length).toBeLessThanOrEqual(budget);
    expect(b.dossier.stateToken).toBe(a.dossier.stateToken);
    app.app.ck.handle.sqlite
      .prepare("update records set effective_to=? where id=?")
      .run("2001-01-01T00:00:00Z", id);
    expect((await resume(taskId)).relevantRules).toBeUndefined();
  });
  it("abstains from staff policy even with strong overlapping shift terms", async () => {
    await note(
      policyText +
        " Pentru o tură temporară în alt magazin folosește regulile specifice.",
    );
    const taskId = await task();
    const read = await resume(taskId, {
      focus: "tură temporară în alt magazin",
    });
    expect(read.relevantRules).toBeUndefined();
    const notice = await resume(taskId, {
      focus: "mutăm definitiv un agent la alt magazin",
    });
    expect(notice.relevantRules.matches).toHaveLength(1);
  });
  it("retains the scope at the end of long rule titles in hints and preview", async () => {
    const subject = "📚".repeat(140) + " only for the eastern branch";
    const id = await note(policyText, subject);
    const taskId = await task();
    const hint = (await resume(taskId)).relevantRules.matches[0];
    const check = await call("check_memory", {
      projectId,
      subject,
      text: policyText,
    });
    for (const result of [hint, check.matches[0]]) {
      expect(result.recordId).toBe(id);
      expect(result.subject).toBe(subject);
    }
  });
  it("distinguishes duplication, overlap, polarity, changed quantities and replacement without merging", async () => {
    const subject = "Archive retention",
      text = "Keep backup copies for 30 days";
    const id = await note(text, subject);
    for (const [proposed, relation] of [
      [text, "duplicate"],
      ["Keep backup copies for 60 days", "possible_conflict"],
      ["Never keep backup copies for 30 days", "possible_conflict"],
      ["Replace the retention rule", "possible_replacement"],
      ["Use two independent media", "related"],
    ]) {
      const result = await call("check_memory", {
        projectId,
        subject,
        text: proposed,
      });
      expect(result.matches[0]).toMatchObject({
        recordId: id,
        relation,
        reviewStatus: "accepted",
      });
    }
    const write = {
      projectId,
      subject,
      outcome: "Keep backup copies for 60 days",
      recordType: "constraint",
      ...identity(),
    };
    const first = await call("capture_work", write);
    expect(first.memoryCheck.matches[0].relation).toBe("possible_conflict");
    expect(first.outcome.reviewStatus).toBe("proposed");
    expect(await call("capture_work", write)).toEqual(first);
    expect(
      (
        await call("check_memory", {
          projectId: await project("Elsewhere"),
          subject,
          text,
        })
      ).matches,
    ).toHaveLength(0);
  });
  it("drops semantic suggestions after a revision changes, and keeps model failures advisory", async () => {
    const id = await note();
    const args = {
      projectId,
      subject: "Schimbări de personal",
      text: policyText,
      semantic: true,
    };
    const runtime = {
      enabled: () => true,
      sanitize: (v: string) => v,
      run: vi.fn(async () => ({ possible_duplicate_0: 0.99 })),
    };
    const check = () =>
      previewMemory(
        app.app.ck.deps,
        args,
        [],
        runtime as unknown as MemoryRuntime,
      );
    expect((await check()).matches[0]).toHaveProperty(
      "modelSuggestion",
      "possible_duplicate",
    );
    runtime.run.mockImplementationOnce(async () => {
      app.app.ck.handle.sqlite
        .prepare("update records set revision=revision+1 where id=?")
        .run(id);
      return { possible_duplicate_0: 0.99 };
    });
    expect(await check()).toHaveProperty("semanticStatus", "stale");
    runtime.run.mockRejectedValueOnce(new Error("provider"));
    expect(await check()).toHaveProperty("semanticStatus", "unavailable");
  });
  it("keeps typed personal preferences separate across projects and clears them explicitly", async () => {
    const set = { useContext: "personal_noncommercial", replyStyle: "concise" };
    await call("settings.update", { set });
    await call("settings.update", { set: { language: "en" } });
    const first = await resume(await task());
    expect(first.personalPreferences.values).toEqual(set);
    projectId = await project("Another independent project");
    expect((await resume(await task())).personalPreferences.values).toEqual(
      set,
    );
    expect(
      (await call("search_context", { projectId, q: "personal_noncommercial" }))
        .records,
    ).toHaveLength(0);
    await call("settings.update", {
      set: { useContext: "unspecified", replyStyle: "unspecified" },
    });
    expect((await resume(await task())).personalPreferences).toBeUndefined();
  });
  it("discovers exact contracts and invokes the unchanged handlers on the slim connection", async () => {
    const full = (await rpc("tools/list")).tools;
    const slim = (await rpc("tools/list", {}, true)).tools;
    expect((await rpc("tools/list", {}, true, true)).tools).toEqual(slim);
    const bytes = (tools: unknown) => Buffer.byteLength(JSON.stringify(tools));
    console.log("catalog", full.length, bytes(full), slim.length, bytes(slim));
    expect(bytes(slim)).toBeLessThan(bytes(full) / 2);
    expect(slim).toEqual(
      full.filter((t: any) => slim.some((s: any) => t.name === s.name)),
    );
    const toolName = "list_records";
    expect(
      (
        await call("get_capabilities", { query: "list records" }, true)
      ).tools.map((t: any) => t.name),
    ).toContain(toolName);
    expect((await call("get_capabilities", { toolName }, true)).tool).toEqual(
      full.find((t: any) => t.name === toolName),
    );
    expect(await call(toolName, { projectId }, true)).toEqual(
      await call(toolName, { projectId }),
    );
  });
});
