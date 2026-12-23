import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/server";
import type { ServiceDeps } from "../services/import.js";
import { checkMemory, relevantRules } from "../services/memory-advice.js";
import { readPanelPreferences } from "../services/panel-preferences.js";
import { safeValue } from "./safety.js";
import { ApiError } from "../lib/errors.js";

export const Discovery = z.strictObject({
  query: z.string().trim().min(1).max(100).optional(),
  toolName: z.string().trim().min(1).max(100).optional(),
});
const primary = new Set([
  "list_projects",
  "list_tasks",
  "resume_task",
  "search_context",
  "get_record",
  "get_work_context",
  "capture_work",
  "create_task",
  "report_task_progress",
  "check_memory",
  "get_capabilities",
  "open_task_panel",
  "settings.read",
  "settings.update",
]);
export function advertised(tools: Tool[], compact?: boolean) {
  return compact ? tools.filter((t) => primary.has(t.name)) : tools;
}

export function discovery(
  tools: Tool[],
  args: z.infer<typeof Discovery>,
  compact?: boolean,
) {
  const selected = tools.find((t) => t.name === args.toolName);
  if (args.toolName && !selected)
    throw new ApiError(404, "tool_not_found", "Unknown ContextKeep tool.");
  const terms = args.query?.toLowerCase().split(/[ _]+/).filter(Boolean);
  return {
    catalog: compact ? "compact" : "full",
    discovery:
      "Send X-ContextKeep-Catalog: compact for the core list. Use query to find tools and toolName to read an exact schema. Call the original name. Omit the header for a full list.",
    ...(selected ? { tool: selected } : {}),
    tools: tools
      .filter((t) =>
        selected
          ? t === selected
          : !terms ||
            terms.every((term) =>
              (t.name + " " + t.description).toLowerCase().includes(term),
            ),
      )
      .map((t) => ({
        name: t.name,
        readOnly: t.annotations?.readOnlyHint,
        ...(terms ? { description: t.description } : {}),
      })),
  };
}

export function personalPreferences(file: string | null) {
  if (!file) return;
  try {
    const { useContext, replyStyle, replyLanguage } =
      readPanelPreferences(file);
    const values = Object.fromEntries(
      Object.entries({ useContext, replyStyle, replyLanguage }).filter(
        ([, v]) => v && v !== "unspecified",
      ),
    );
    if (Object.keys(values).length)
      return { scope: "personal", advisoryOnly: true, values };
  } catch {
    // Surface corrupt settings without making protected resume unavailable.
    return { scope: "personal", unavailable: true };
  }
}

type Request = {
  projectId: string;
  taskId?: string;
  subject: string;
  recordType: string;
  outcome?: string;
  statement?: string;
  text?: string;
};
export function captureAdvice(
  deps: ServiceDeps,
  input: Request,
  secrets: string[],
) {
  if (!["decision", "constraint", "fact"].includes(input.recordType)) return;
  return checkMemory(
    deps,
    { ...input, text: input.outcome ?? input.text ?? input.statement ?? "" },
    secrets,
  );
}

type Read = {
  projectId: string;
  taskId?: string;
  focus?: string;
  task?: string;
  totalContextBudgetChars?: number;
};
export function withRecall(
  deps: ServiceDeps,
  input: Read,
  body: unknown,
  file: string | null,
  secrets: string[],
) {
  const value = body as {
    dossier?: { title?: string; nextAction?: string | null; state: string };
    contextBudgetChars?: number;
  };
  const budget =
    input.totalContextBudgetChars ?? value.contextBudgetChars ?? 12000;
  const personal = personalPreferences(file);
  const d = value.dossier;
  const focus =
    input.focus ??
    input.task ??
    (d && ["open", "in_progress", "blocked"].includes(d.state)
      ? [d.title, d.nextAction].filter(Boolean).join(" ")
      : "");
  let result = value;
  const fits = (v: unknown) =>
    JSON.stringify(safeValue(v, secrets)).length <= budget;
  if (personal && fits({ ...value, personalPreferences: personal }))
    result = Object.assign({}, value, { personalPreferences: personal });
  if (!focus.trim()) return result;
  const advisory = relevantRules(deps, input, focus, secrets);
  for (let n = advisory.matches.length; n > 0; n--) {
    const next = {
      ...result,
      relevantRules: {
        advisoryOnly: true,
        limited: advisory.limited || n < advisory.matches.length,
        matches: advisory.matches.slice(0, n),
      },
    };
    if (fits(next)) return next;
  }
  return result;
}
