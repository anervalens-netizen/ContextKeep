import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTestApp, type TestApp } from "./helpers.js";
import { captureWork } from "../src/services/capture-work.js";
import { createTask } from "../src/services/create-task.js";
import {
  analyzeMemory,
  MemoryAnalysisResult,
} from "../src/services/memory-analysis.js";
import { createProject } from "../src/services/memory-management.js";
import type { MemoryAI } from "../src/services/memory-openai.js";
import { reportTaskProgress } from "../src/services/operational-dossier.js";
import { decideReview } from "../src/services/review.js";
import { reserveRun } from "../src/services/workflow.js";

let app: TestApp;
afterEach(async () => {
  await app?.cleanup();
});
const ctx = () => ({ actor: "test:advisory", requestId: randomUUID() });
const sanitize = (s: string) =>
  s.includes("private-phrase") ? "" : s.replaceAll("restricted", "masked");
const fixture = async () => {
  app = await makeTestApp();
  const deps = app.app.ck.deps;
  const project = (name: string) =>
    createProject(
      deps,
      { name, aliases: [], description: null, parentId: null },
      ctx(),
    ).id;
  const projectId = project("Example library");
  const task = (title: string) =>
    createTask(
      deps,
      {
        projectId,
        title,
        objective: "historical objective",
        status: "in_progress",
        evidenceText: null,
        clientId: "test",
        sessionId: "example",
        idempotencyKey: randomUUID(),
      },
      ctx(),
    ).taskId;
  const taskId = task("Example collection restricted");
  const input = { projectId, taskId };
  const policy = (outcome: string, scope?: string, accept = true) => {
    const capture = captureWork(
      deps,
      {
        projectId,
        taskId: scope,
        subject: outcome,
        recordType: "decision",
        title: null,
        eventAt: null,
        progressUpdates: [],
        evidenceText: "private-phrase",
        outcome,
      },
      ctx(),
    );
    if (accept) {
      const { recordId, revision } = capture.outcome;
      const result = decideReview(
        deps,
        { action: "accept", items: [{ recordId, revision }], edits: {} },
        ctx(),
      );
      expect(result.blocked).toHaveLength(0);
    }
    return capture.outcome.recordId;
  };
  const ai: MemoryAI = {
    embed: vi.fn(async () => []),
    decide: vi.fn(async (_, questions) =>
      Object.fromEntries(questions.map((q) => [q.name, 0.9])),
    ),
    respond: vi.fn(async () => ({
      summary: "Check the evidence",
      proposals: [{ text: "Compare versions", refs: ["r1"] }],
    })),
  };
  return { deps, input, project, task, policy, ai };
};

describe("task-scoped advisory memory analysis", () => {
  it.each(["action", "question"] as const)(
    "includes mandatory %s checkpoints without broadening the sibling scope",
    async (recordType) => {
      const { deps, input, task, ai } = await fixture();
      const save = (taskId: string, summary: string) =>
        captureWork(
          deps,
          {
            projectId: input.projectId,
            taskId,
            recordType,
            subject: "Edition",
            outcome: summary,
            title: null,
            eventAt: null,
            evidenceText: "Written confirmation",
            checkpoint: { summary, nextAction: "Verify title", blockers: [] },
            progressUpdates: [],
          },
          ctx(),
        ).outcome.recordId;
      const id = save(input.taskId, "Current edition");
      const sibling = save(task("Sibling task"), "Other edition");
      const result = await analyzeMemory(deps, input, ai, sanitize);
      const card = result.evidence.find((row) => row.recordId === id);
      expect(card).toMatchObject({
        mandatory: true,
        selected: true,
        type: recordType,
        reviewStatus: "proposed",
        scope: "task",
      });
      expect(result.continuity).toMatchObject({
        nextAction: "Verify title",
        actionRef: card!.ref,
        summaryRef: card!.ref,
      });
      expect(result.evidence.some((row) => row.recordId === sibling)).toBe(
        false,
      );
      for (const mock of [ai.decide, ai.respond]) {
        const prompt = vi.mocked(mock).mock.calls[0]![0];
        expect(prompt).toContain("Current edition");
        expect(prompt).not.toContain("Other edition");
      }
    },
  );

  it("uses the protected action, keeps authority and pending runs, and never writes", async () => {
    const { deps, input, ai, policy } = await fixture();
    const id = policy("Only label reviewed editions as final");
    for (let i = 0; i < 2; i++)
      captureWork(
        deps,
        {
          ...input,
          recordType: "fact",
          subject: "Edition",
          outcome: "Two editions",
          title: null,
          eventAt: null,
          evidenceText: "Witness " + i,
          checkpoint: {
            summary: "Two editions",
            nextAction: "obsolete instruction",
            blockers: ["Unverified edition"],
          },
          progressUpdates: [],
        },
        ctx(),
      );
    reportTaskProgress(
      deps,
      {
        ...input,
        taskRevision: 1,
        expectedProgressRecordId: null,
        status: "in_progress",
        summary: "The draft is final",
        nextAction: null,
        ownerAction: null,
        evidenceText: "Witness report",
      },
      ctx(),
    );
    reserveRun(deps, {
      ...input,
      operationKey: randomUUID(),
      inputHash: "a".repeat(64),
      device: "fixture",
      identity: "owner",
      criteria: ["Check edition"],
    });
    const changes = () => deps.sqlite.prepare("SELECT total_changes() n").get();
    const before = changes();
    const result = await analyzeMemory(deps, input, ai, sanitize);
    expect(changes()).toEqual(before);
    expect(MemoryAnalysisResult.parse(result)).toEqual(result);
    expect(result.continuity).toMatchObject({
      stateSource: "reported_progress",
      nextAction: null,
      activeBlockers: 2,
      unresolvedExecutionCount: 1,
    });
    expect(result.evidence).toContainEqual(
      expect.objectContaining({
        recordId: id,
        reviewStatus: "accepted",
        scope: "project",
      }),
    );
    expect(
      result.evidence.find((e) => e.ref === result.continuity.stateRef)
        ?.reviewStatus,
    ).toBe("proposed");
    expect(result.repeatedText).toHaveLength(1);
    expect(result.assessment.contradiction).toBe(0.9);
    expect(result.proposals[0]?.refs).toEqual(["r1"]);
    expect(result.evidence.find((e) => e.ref === "r1")?.selected).toBe(true);
    for (const text of [
      vi.mocked(ai.decide).mock.calls[0]![0],
      vi.mocked(ai.respond).mock.calls[0]![0],
    ]) {
      expect(text).not.toContain("obsolete instruction");
      expect(text).not.toContain("private-phrase");
      expect(text).not.toContain(input.taskId);
      expect(text).not.toContain(input.projectId);
      expect(text).not.toContain("historical objective");
      expect(text).not.toContain("restricted");
      expect(text).toContain("masked");
    }
  });

  it("filters inactive, unsafe, unrelated and unselected evidence before synthesis", async () => {
    const { deps, input, ai, policy, task } = await fixture();
    policy("other task only", task("Sibling task"));
    policy("unreviewed project", undefined, false);
    policy("private-phrase");
    const past = policy("expired policy");
    const future = policy("later policy");
    deps.sqlite
      .prepare("UPDATE records SET effective_to=? WHERE id=?")
      .run("2020-01-01T00:00:00Z", past);
    deps.sqlite
      .prepare("UPDATE records SET effective_from=? WHERE id=?")
      .run("2099-01-01T00:00:00Z", future);
    policy("optional decision");
    vi.mocked(ai.decide).mockImplementation(async (_, questions) =>
      Object.fromEntries(questions.map((q) => [q.name, 0.1])),
    );
    const result = await analyzeMemory(
      deps,
      { ...input, focus: "restricted" },
      ai,
      sanitize,
    );
    const client = vi.mocked(ai.decide).mock.calls[0]![0];
    expect(client).not.toMatch(
      /other task|unreviewed project|private-phrase|expired policy|later policy|restricted/,
    );
    expect(client).toContain("optional decision");
    expect(vi.mocked(ai.respond).mock.calls[0]![0]).not.toContain(
      "optional decision",
    );
    expect(result.assessment.contradiction).toBeNull();
    expect(result.evidence.filter((e) => e.selected)).toHaveLength(1);
  });

  it("keeps the complete current action in a bounded window without projecting identifiers", async () => {
    const { deps, input, ai, policy } = await fixture();
    const nextAction = "Review ".repeat(110) + "last item";
    captureWork(
      deps,
      {
        ...input,
        recordType: "fact",
        subject: "Review",
        outcome: "Latest report",
        title: null,
        eventAt: null,
        evidenceText: "Current checkpoint",
        checkpoint: { nextAction },
        progressUpdates: [],
      },
      ctx(),
    );
    for (let i = 0; i < 14; i++) policy("Policy " + i);
    const result = await analyzeMemory(deps, input, ai, sanitize);
    expect(result.continuity.nextAction).toBe(nextAction);
    expect(result.coverage).toMatchObject({ outsideWindow: 2, projected: 10 });
    expect(JSON.stringify(result).length).toBeLessThan(18000);
    const prompt = vi.mocked(ai.respond).mock.calls[0]![0];
    expect(prompt).toContain(nextAction);
    expect(prompt).not.toContain(input.projectId);
    expect(prompt).not.toContain(input.taskId);
  });

  it("rejects foreign tasks and sensitive focus without dispatch", async () => {
    const { deps, input, ai, project } = await fixture();
    await expect(
      analyzeMemory(
        deps,
        { ...input, projectId: project("Other library") },
        ai,
        sanitize,
      ),
    ).rejects.toMatchObject({ code: "task_project_mismatch" });
    await expect(
      analyzeMemory(deps, { ...input, focus: "private-phrase" }, ai, sanitize),
    ).rejects.toMatchObject({ code: "memory_analysis_input_rejected" });
    expect(ai.decide).not.toHaveBeenCalled();
  });

  it("will not send paused or retired projects and tolerates unrelated activity", async () => {
    const { deps, input, ai, project } = await fixture();
    vi.mocked(ai.respond).mockImplementation(async () => {
      project("Unrelated project");
      return { summary: "No action", proposals: [] };
    });
    await expect(
      analyzeMemory(deps, input, ai, sanitize),
    ).resolves.toMatchObject({ advisoryOnly: true });
    for (const lifecycle of ["paused", "retired"]) {
      deps.sqlite
        .prepare("UPDATE projects SET lifecycle=? WHERE id=?")
        .run(lifecycle, input.projectId);
      await expect(
        analyzeMemory(deps, input, ai, sanitize),
      ).rejects.toMatchObject({ code: "memory_analysis_inactive" });
    }
    expect(ai.decide).toHaveBeenCalledTimes(1);
  });

  it("refuses a stale revision between decisions and synthesis", async () => {
    const { deps, input, ai, policy } = await fixture();
    const id = policy("Review a new edition");
    vi.mocked(ai.decide).mockImplementation(async (_, questions) => {
      expect(deps.sqlite.inTransaction).toBe(false);
      deps.sqlite
        .prepare("UPDATE records SET revision=revision+1 WHERE id=?")
        .run(id);
      return Object.fromEntries(questions.map((q) => [q.name, 1]));
    });
    await expect(
      analyzeMemory(deps, input, ai, sanitize),
    ).rejects.toMatchObject({ code: "memory_analysis_stale" });
    expect(ai.respond).not.toHaveBeenCalled();
  });

  it("checks source membership again after synthesis", async () => {
    const { deps, input, ai, project } = await fixture();
    const other = project("Other library");
    vi.mocked(ai.respond).mockImplementation(async () => {
      expect(deps.sqlite.inTransaction).toBe(false);
      deps.sqlite
        .prepare("UPDATE sources SET project_id=? WHERE project_id=?")
        .run(other, input.projectId);
      return { summary: "Superseded", proposals: [] };
    });
    await expect(
      analyzeMemory(deps, input, ai, sanitize),
    ).rejects.toMatchObject({ code: "memory_analysis_stale" });
  });

  it("never relays fabricated or unselected citations, untrusted output or invalid probabilities", async () => {
    const { deps, input, ai, policy } = await fixture();
    policy("Optional");
    vi.mocked(ai.decide).mockImplementation(async (_, questions) =>
      Object.fromEntries(questions.map((q) => [q.name, 0])),
    );
    for (const refs of [[], ["r2"], ["r1", "unknown"], [input.taskId]]) {
      vi.mocked(ai.respond).mockResolvedValueOnce({
        summary: "Summary",
        proposals: [{ text: "Review", refs }],
      });
      await expect(
        analyzeMemory(deps, input, ai, sanitize),
      ).rejects.toMatchObject({ code: "memory_analysis_invalid" });
    }
    vi.mocked(ai.respond).mockResolvedValueOnce({
      summary: "private-phrase",
      proposals: [],
    });
    await expect(
      analyzeMemory(deps, input, ai, sanitize),
    ).rejects.toMatchObject({ code: "memory_analysis_invalid" });
    vi.mocked(ai.decide).mockResolvedValueOnce({ continuityGap: NaN });
    await expect(
      analyzeMemory(deps, input, ai, sanitize),
    ).rejects.toMatchObject({ code: "memory_analysis_invalid" });
  });
});
