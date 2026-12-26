import { TaskNavigationView } from "@contextkeep/shared";
import { listTasks, getTaskView } from "../services/workflow.js";
import {
  projectDossier,
  resumeTask,
  portfolioOverview,
  operationalTimeline,
} from "../services/operational-dossier.js";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import {
  ProjectCreateInput,
  ProjectUpdateInput,
  McpWorkContextResult,
} from "@contextkeep/shared";
import { projects } from "../db/schema.js";
import { ApiError } from "../lib/errors.js";
import { parseWith } from "../lib/validate.js";
import { buildBriefPayload, buildTimeline } from "../services/brief.js";
import { toProjectDto } from "../services/mappers.js";
import { createProject, updateProject } from "../services/memory-management.js";
import { ContextKeepMemoryService } from "../services/memory-context.js";
import { z } from "zod";

const TimelineQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(1024).optional(),
});

export function registerProjectRoutes(app: FastifyInstance): void {
  const { deps } = app.ck;
  const memory = new ContextKeepMemoryService(deps);
  const page = z.object({
    offset: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    selection: z.enum(["all_actions", "actual_tasks"]).default("all_actions"),
    q: z.string().trim().min(1).max(200).optional(),
    view: TaskNavigationView.optional(),
  });
  const dossierPage = page.extend({
    attentionOffset: z.coerce.number().int().min(0).optional(),
    attentionLimit: z.coerce.number().int().min(1).max(50).default(10),
  });
  app.get("/api/projects/:id/tasks", async (request) => {
    const p = z.object({ id: z.string().uuid() }).parse(request.params);
    const q = page.parse(request.query);
    return listTasks(deps, p.id, q.offset, q.limit, q.selection, q.q, q.view);
  });
  app.get("/api/projects/:id/tasks/:taskId", async (request) => {
    const p = z
      .object({ id: z.string().uuid(), taskId: z.string().uuid() })
      .parse(request.params);
    return getTaskView(deps, {
      projectId: p.id,
      taskId: p.taskId,
      ...page.parse(request.query),
    });
  });

  const dossierParams = z.object({ id: z.string().uuid() });
  app.get("/api/portfolio", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const q = page.parse(request.query);
    return portfolioOverview(deps, q.offset, q.limit, false, q.selection);
  });
  app.get("/api/projects/:id/dossier", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const p = dossierParams.parse(request.params),
      q = dossierPage.parse(request.query);
    return projectDossier(
      deps,
      p.id,
      q.offset,
      q.limit,
      q.attentionOffset ?? null,
      q.attentionLimit,
      q.selection,
      q.view,
      q.q,
    );
  });
  app.get("/api/projects/:id/tasks/:taskId/resume", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const p = dossierParams
      .extend({ taskId: z.string().uuid() })
      .parse(request.params);
    const { depth } = z.object({ depth: z.enum(["compact", "balanced", "deep"]).default("balanced") }).parse(request.query);
    return resumeTask(deps, p.id, p.taskId, 0, 20, depth, [app.ck.config.mcpToken ?? "", ...Object.values(app.ck.config.mcpClientTokens), app.ck.config.sessionSecret]);
  });
  app.get("/api/projects/:id/activity", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const p = dossierParams.parse(request.params);
    const q = page
      .extend({
        taskId: z.string().uuid().optional(),
        scope: z
          .enum(["all", "canonical", "working", "executions"])
          .default("all"),
      })
      .parse(request.query);
    return operationalTimeline(deps, {
      projectId: p.id,
      ...q,
      includeRetired: true,
    });
  });
  app.get("/api/projects", async () => {
    const rows = deps.db.select().from(projects).all();
    return rows.map(toProjectDto);
  });

  app.post("/api/projects", async (request) => {
    const input = parseWith(
      ProjectCreateInput,
      request.body,
      "project payload",
    );
    return createProject(deps, input, {
      actor: request.ckActor,
      requestId: request.id,
    });
  });

  app.get("/api/projects/:id", async (request) => {
    const { id } = request.params as { id: string };
    const row = deps.db
      .select()
      .from(projects)
      .where(eq(projects.id, id))
      .get();
    if (!row)
      throw new ApiError(404, "project_not_found", `Project ${id} not found.`);
    return toProjectDto(row);
  });

  app.get("/api/projects/:id/freshness", async (request, reply) => {
    const { id } = request.params as { id: string };
    const rawAfter = (request.query as { after?: string }).after;
    let after: number | undefined;
    if (rawAfter !== undefined) {
      after = Number(rawAfter);
      if (!Number.isSafeInteger(after) || after < 0) {
        throw new ApiError(
          400,
          "invalid_freshness_cursor",
          "Freshness cursor must be a non-negative safe integer.",
        );
      }
    }
    const row = deps.db
      .select({
        id: projects.id,
        revision: projects.revision,
        contentVersion: projects.contentVersion,
        workingMemoryVersion: projects.workingMemoryVersion,
      })
      .from(projects)
      .where(eq(projects.id, id))
      .get();
    if (!row)
      throw new ApiError(404, "project_not_found", `Project ${id} not found.`);
    const rawWorkingAfter = (request.query as { workingAfter?: string })
      .workingAfter;
    let workingAfter: number | undefined;
    if (rawWorkingAfter !== undefined) {
      workingAfter = Number(rawWorkingAfter);
      if (!Number.isSafeInteger(workingAfter) || workingAfter < 0) {
        throw new ApiError(
          400,
          "invalid_working_freshness_cursor",
          "Working freshness cursor must be a non-negative safe integer.",
        );
      }
    }
    const rawProjectRevisionAfter = (
      request.query as { projectRevisionAfter?: string }
    ).projectRevisionAfter;
    let projectRevisionAfter: number | undefined;
    if (rawProjectRevisionAfter !== undefined) {
      projectRevisionAfter = Number(rawProjectRevisionAfter);
      if (
        !Number.isSafeInteger(projectRevisionAfter) ||
        projectRevisionAfter < 0
      ) {
        throw new ApiError(
          400,
          "invalid_project_revision_cursor",
          "Project revision cursor must be a non-negative safe integer.",
        );
      }
    }
    const resetRequired = after !== undefined && after > row.contentVersion;
    const workingResetRequired =
      workingAfter !== undefined && workingAfter > row.workingMemoryVersion;
    const projectRevisionChanged =
      projectRevisionAfter !== undefined &&
      projectRevisionAfter !== row.revision;
    const projectRevisionResetRequired =
      projectRevisionAfter !== undefined && projectRevisionAfter > row.revision;
    reply.header("cache-control", "no-store");
    return {
      projectId: row.id,
      projectRevision: row.revision,
      cursor: row.contentVersion,
      contentCursor: row.contentVersion,
      workingCursor: row.workingMemoryVersion,
      workingMemoryVersion: row.workingMemoryVersion,
      changed: after !== undefined && after !== row.contentVersion,
      delta:
        after === undefined || resetRequired ? 0 : row.contentVersion - after,
      resetRequired,
      workingChanged:
        workingAfter !== undefined && workingAfter !== row.workingMemoryVersion,
      workingDelta:
        workingAfter === undefined || workingResetRequired
          ? 0
          : row.workingMemoryVersion - workingAfter,
      workingResetRequired,
      projectRevisionChanged,
      projectRevisionResetRequired,
    };
  });

  app.get("/api/projects/:id/work-context", async (request, reply) => {
    const { id } = request.params as { id: string };
    reply.header("cache-control", "no-store");
    return McpWorkContextResult.parse(
      memory.getWorkContext(
        { scope: "all", projectId: id },
        {
          projectId: id,
          limitPerSection: 5,
          totalContextBudgetChars: 20_000,
          diagnostics: false,
        },
      ),
    );
  });

  app.patch("/api/projects/:id", async (request) => {
    const { id } = request.params as { id: string };
    const input = parseWith(ProjectUpdateInput, request.body, "project update");
    return updateProject(
      deps,
      { projectId: id, ...input },
      { actor: request.ckActor, requestId: request.id },
    );
  });

  app.get("/api/projects/:id/brief", async (request, reply) => {
    const { id } = request.params as { id: string };
    // §10 hot path: pre-serialized cache with exact lazy invalidation.
    const payload = buildBriefPayload(deps, id);
    return reply.type("application/json; charset=utf-8").send(payload);
  });

  app.get("/api/projects/:id/timeline", async (request) => {
    const { id } = request.params as { id: string };
    const rawQuery = request.query as Record<string, unknown>;
    const paginated =
      rawQuery.limit !== undefined || rawQuery.cursor !== undefined;
    if (!paginated) return buildTimeline(deps, id);
    const query = parseWith(TimelineQuery, rawQuery, "timeline query");
    return buildTimeline(deps, id, query);
  });
}
