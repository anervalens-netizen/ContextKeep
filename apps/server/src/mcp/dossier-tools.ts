import { TaskNavigationView } from "@contextkeep/shared";
import { protectedTaskResume } from "../services/protected-context.js";
import { safeValue } from "./safety.js";
import { ApiError } from "../lib/errors.js";
import { normalizeUtcIso } from "../lib/time.js";
import { workflowResults } from "./workflow-results.js";
import { structuredResume } from "../services/resume-response.js";
import { createTaskHandoff } from "../services/task-handoff.js";
import { z } from "zod";
import type { ActorCtx, ServiceDeps } from "../services/import.js";
import {
  projectDossier,
  resumeTask,
  reportTaskProgress,
  portfolioOverview,
  operationalTimeline,
  projectLinks,
  linkProject,
} from "../services/operational-dossier.js";
import {
  setContinuationPolicy,
  claimContinuation,
  finishContinuation,
  reconcileContinuation,
} from "../services/continuation.js";

type Define = <S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  readOnly: boolean,
  run: (input: z.output<S>) => unknown | Promise<unknown>,
  contract: z.ZodType,
) => void;
const uuid = z.string().uuid();
const scope = { projectId: uuid, taskId: uuid };
const page = {
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(50).default(20),
};
const write = {
  idempotencyKey: uuid,
  clientId: z.string().min(1).max(80),
  sessionId: z.string().min(1).max(160),
};

type Identity = { idempotencyKey: string; clientId: string; sessionId: string };
export function registerDossierTools(
  define: Define,
  deps: ServiceDeps,
  actorFor: (input: Identity) => ActorCtx,
  secrets: string[] = [],
) {
  define(
    "get_project_dossier",
    "Task state and next steps. Separate current, deferred and history views. attention.triage counts the full project.",
    z.strictObject({
      projectId: uuid,
      ...page,
      view: TaskNavigationView.optional(),
      q: z.string().trim().min(1).max(200).optional(),
      attentionOffset: z.number().int().min(0).optional(),
      attentionLimit: z.number().int().min(1).max(50).default(10),
      selection: z.enum(["all_actions", "actual_tasks"]).default("all_actions"),
    }),
    true,
    (i) =>
      projectDossier(
        deps,
        i.projectId,
        i.offset,
        i.limit,
        i.attentionOffset ?? null,
        i.attentionLimit,
        i.selection,
        i.view,
        i.q,
      ),
    workflowResults.get_project_dossier!,
  );
  define(
    "resume_task",
    "Read current task state once. Use protectCurrent for budgeted structured results with a full current action. Legacy both preserves text exports. Never starts a job.",
    z.strictObject({
      ...scope,
      focus: z.string().trim().min(1).max(500).optional(),
      depth: z.enum(["compact", "balanced", "deep"]).default("balanced"),
      format: z.enum(["both", "structured"]).optional(),
      protectCurrent: z.boolean().optional(),
      totalContextBudgetChars: z.number().int().min(2000).max(60000).optional(),
      unresolvedOffset: z.number().int().min(0).optional(),
      unresolvedLimit: z.number().int().min(1).max(50).optional(),
    }),
    true,
    (i) => {
      if (i.protectCurrent) {
        if (i.format === "both")
          throw new ApiError(400, "protected_context_requires_structured", "Use format=structured or omit format when protectCurrent is enabled.");
        return protectedTaskResume(deps, i.projectId, i.taskId, i.unresolvedOffset, i.unresolvedLimit,
          i.depth, i.totalContextBudgetChars ?? 12_000, value => safeValue(value, secrets) as typeof value);
      }
      const resumed = resumeTask(deps, i.projectId, i.taskId, i.unresolvedOffset, i.unresolvedLimit, i.depth, secrets);
      if (i.format === "structured") return structuredResume(resumed.dossier, i.depth, i.totalContextBudgetChars ?? 6000, resumed.omitted);
      if (i.totalContextBudgetChars !== undefined && JSON.stringify(resumed).length > i.totalContextBudgetChars) throw new ApiError(413, "context_budget_unrepresentable", "Use format=structured or increase the resume budget.");
      return resumed;
    },
    workflowResults.resume_task!,
  );
  define(
    "create_task_handoff",
    "Persist a task-scoped operational working export from its dossier. Separates accepted/proposed task identity, reported progress, blockers and execution verification. Never accepts material or starts a job; create_handoff remains canonical only.",
    z.strictObject({ ...scope, ...write }),
    false,
    (i) => createTaskHandoff(deps, i, actorFor(i)),
    workflowResults.create_task_handoff!,
  );
  define(
    "report_task_progress",
    "Evidence-backed progress with revision fences; accepted task unchanged.",
    z.strictObject({
      ...scope,
      ...write,
      taskRevision: z.number().int().min(1),
      expectedProgressRecordId: uuid.nullable(),
      status: z.enum(["open", "in_progress", "blocked", "done", "cancelled"]),
      summary: z.string().trim().min(1).max(2000),
      nextAction: z.string().trim().min(1).max(2000).nullable(),
      ownerAction: z.string().trim().min(1).max(2000).nullable(),
      evidenceText: z.string().trim().min(1).max(64000),
    }),
    false,
    (i) => reportTaskProgress(deps, i, actorFor(i)),
    workflowResults.report_task_progress!,
  );
  define(
    "get_portfolio",
    "Paginated recent tasks across projects; retired excluded by default.",
    z.strictObject({
      ...page,
      includeRetired: z.boolean().default(false),
      selection: z.enum(["all_actions", "actual_tasks"]).default("all_actions"),
      projection: z.enum(["full", "compact"]).default("full"),
    }),
    true,
    (i) => portfolioOverview(deps, i.offset, i.limit, i.includeRetired, i.selection, i.projection),
    workflowResults.get_portfolio!,
  );
  define(
    "get_operational_timeline",
    "Task/project activity with provenance; never auto-accepts reports.",
    z.strictObject({
      projectId: uuid,
      taskId: uuid.optional(),
      ...page,
      scope: z
        .enum(["all", "canonical", "working", "executions"])
        .default("all"),
    }),
    true,
    (i) => operationalTimeline(deps, { ...i, includeRetired: true }),
    workflowResults.get_operational_timeline!,
  );
  define(
    "get_changes_digest",
    "Dated changes, with pagination. Missing data is not success.",
    z.strictObject({
      projectId: uuid.optional(),
      since: z.iso.datetime({ offset: true }),
      until: z.iso.datetime({ offset: true }).optional(),
      ...page,
      includeRetired: z.boolean().default(false),
    }),
    true,
    (i) => operationalTimeline(deps, {
      ...i,
      since: normalizeUtcIso(i.since)!,
      until: i.until ? normalizeUtcIso(i.until)! : undefined,
    }),
    workflowResults.get_changes_digest!,
  );
  define(
    "get_project_links",
    "Identity-backed incoming/outgoing dependencies with provenance.",
    z.strictObject({ projectId: uuid, ...page }),
    true,
    (i) => projectLinks(deps, i.projectId, i.offset, i.limit),
    workflowResults.get_project_links!,
  );
  define(
    "link_project",
    "Propose a link to exactly one project ID or device ID, with evidence.",
    z.strictObject({
      projectId: uuid,
      targetProjectId: uuid.nullable(),
      deviceId: z.string().trim().min(1).max(100).nullable(),
      relation: z.enum(["depends_on", "blocks", "affects", "runs_on"]),
      evidenceText: z.string().trim().min(1).max(64000),
      ...write,
    }),
    false,
    (i) => linkProject(deps, i, actorFor(i)),
    workflowResults.link_project!,
  );
  define(
    "set_task_continuation",
    "Set a bounded continuation policy; does not create a host subscription.",
    z.strictObject({
      ...scope,
      ...write,
      expectedPolicyRecordId: uuid.nullable(),
      mode: z.enum(["off", "verify_and_report", "continue_authorized"]),
      objective: z.string().trim().min(1).max(2000),
      evidenceText: z.string().trim().min(1).max(64000),
    }),
    false,
    (i) => setContinuationPolicy(deps, i, actorFor(i)),
    workflowResults.set_task_continuation!,
  );
  define(
    "claim_continuation",
    "Claim one terminal run revision. Never replay duplicate or stale jobs.",
    z.strictObject({
      ...scope,
      ...write,
      runId: uuid,
      runRevision: z.number().int().min(1),
      consumerId: z.string().min(1).max(160),
    }),
    false,
    (i) => claimContinuation(deps, i),
    workflowResults.claim_continuation!,
  );
  define(
    "finish_continuation",
    "Finish from verified same-task evidence; does not close the task.",
    z.strictObject({
      ...scope,
      ...write,
      runId: uuid,
      runRevision: z.number().int().min(1),
      token: uuid,
      resultRecordId: uuid,
      result: z.enum(["reported", "needs_owner"]),
    }),
    false,
    (i) => finishContinuation(deps, i),
    workflowResults.finish_continuation!,
  );
  define(
    "reconcile_continuation",
    "Resolve an expired claim with fresh evidence and a fence; no job replay.",
    z.strictObject({
      ...scope,
      ...write,
      runId: uuid,
      runRevision: z.number().int().min(1),
      expectedClaimUpdatedAt: z.iso.datetime({ offset: true }),
      resultRecordId: uuid,
      result: z.enum(["reported", "needs_owner"]),
    }),
    false,
    (i) => reconcileContinuation(deps, { ...i, expectedClaimUpdatedAt: normalizeUtcIso(i.expectedClaimUpdatedAt)! }),
    workflowResults.reconcile_continuation!,
  );
}
