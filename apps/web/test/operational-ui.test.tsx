import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { PanelLocale } from "../src/lib/panel-locale.js";
import {
  TaskPanel,
  type TaskTransport,
  type TaskView,
} from "../src/components/TaskPanel.js";
import {
  ProjectNow,
  TaskNow,
  type TaskDossier,
  type ProjectDossier,
} from "../src/components/OperationalDossier.js";
afterEach(cleanup);
const dossier: TaskDossier = {
  projectId: "fixture-project",
  taskId: "fixture-task",
  title: "Synthetic task",
  objective: "Synthetic original goal",
  taskRevision: 1,
  state: "in_progress",
  stateSource: "reported_progress",
  summary: "Synthetic current result",
  nextAction: "Inspect existing artifact",
  ownerAction: "Choose fixture input",
  progress: null,
  lastReported: {
    recordId: "report",
    recordedAt: "2026-01-01T00:00:00.000Z",
    reviewStatus: "proposed",
    evidenceBasis: "agent_report",
  },
  execution: {
    id: "fixture-run",
    status: "completed",
    verification: "pending",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  blockers: { activeCount: 0 },
  continuation: {
    policy: { mode: "verify_and_report", objective: "Inspect" },
    activeSubscriptions: 0,
    ready: false,
  },
  warnings: [],
  stateToken: "state-1",
};
const task = {
  id: "fixture-task",
  subject: "Synthetic task",
  taskStatus: null,
  reviewStatus: "proposed",
  revision: 1,
};
const view: TaskView = {
  task,
  dossier,
  latestCheckpoint: null,
  blockers: { active: [] },
  runs: [],
  records: [],
  pagination: { nextOffset: null },
};
const transport = (resume: TaskTransport["resume"]): TaskTransport => ({
  projects: async () => [],
  tasks: async () => ({ items: [task], nextOffset: null }),
  task: async () => view,
  resume,
});
describe("operational UI", () => {
  it("shows reported steps without changing provenance or interpreting markup", () => {
    const summary = "Sample plan\r\n✓ Build\r\n◐ Check preview\r\n○ <b>Notes</b>\r\n! Await fixture\r\n";
    render(<TaskNow dossier={{ ...dossier, summary }} />);
    expect(screen.getByText("Sample plan")).toBeTruthy();
    expect(screen.getByText("1/4")).toBeTruthy();
    const list = within(screen.getByRole("list", { name: "Pași raportați" }));
    const steps = list.getAllByRole("listitem");
    expect(steps).toHaveLength(4);
    ["Finalizat", "În lucru", "De făcut", "Blocat"].forEach((state, index) => {
      expect(within(steps[index]!).getByText(state)).toBeTruthy();
    });
    expect(list.getByText("<b>Notes</b>")).toBeTruthy();
    expect(list.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText(/proposed · agent_report/)).toBeTruthy();
    expect(screen.getByText(/Starea raportată nu modifică/)).toBeTruthy();
  });

  it("supports title-free Markdown steps and translates only the UI", () => {
    const summary = "- [x] În lucru\n- [ ] Preview\n- [X] Done";
    render(
      <PanelLocale.Provider value="en">
        <TaskNow dossier={{ ...dossier, summary }} />
      </PanelLocale.Provider>,
    );
    const list = within(screen.getByRole("list", { name: "Reported steps" }));
    expect(screen.getByText("Steps completed")).toBeTruthy();
    expect(screen.getByText("2/3")).toBeTruthy();
    expect(list.getAllByText("Completed")).toHaveLength(2);
    expect(list.getByText("To do")).toBeTruthy();
    expect(list.getByText("În lucru")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it.each([
    "* [ ] Other task",
    "+ [ ] Other task",
    "☐ Other task",
    "- Other task",
    "  • Other task",
    "1. Other task",
    "2) Other task",
    "a) Other task",
    "IV. Other task",
    "Plan\u2028☐ Other task",
  ])("never counts an unrecognized first step as a title (%#)", (first) => {
    const summary = first + "\n✓ Done\n✓ Done again";
    const { container } = render(<TaskNow dossier={{ ...dossier, summary }} />);
    expect(screen.queryByText("2/2")).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
    expect(container.querySelector(".ck-now-summary")?.textContent).toBe(summary);
  });

  it.each([
    ["✓ One\n○ Two".padEnd(900, "a"), ""],
    ["✓ One\n○ Two".padEnd(899, "a"), "🧪".slice(0, 1)],
    ["✓ One\n○ Two".padEnd(898, "a") + "🧪", ""],
  ])("labels older clipped summaries and omits only broken surrogate halves (%#)", (prefix, half) => {
    const summary = prefix + half + "…";
    const { container } = render(<TaskNow dossier={{ ...dossier, summary }} />);
    expect(screen.getByText("Rezumat incomplet")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
    expect(container.querySelector(".ck-now-summary")?.textContent).toBe(prefix + "…");
  });

  it("counts a complete report at the limit with a non-ASCII heading", () => {
    const summary = "Încercare\n✓ First\n○ Second".padEnd(898, "a") + "🧪";
    render(<TaskNow dossier={{ ...dossier, summary }} />);
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(screen.queryByText("Rezumat incomplet")).toBeNull();
  });

  it.each([
    "Plain text\n  keeps spacing",
    "Title\n✓ Only step",
    "✓No space\n○ Two\n! Three",
    "✓ One\n○ Two\nAdditional context",
    "✓ One\n○ Two\n!  ",
    "✓ One\n- [~] Two",
    "✓ One\n○ Two...",
  ])("preserves ordinary, mixed or clipped text without counting steps (%#)", (summary) => {
    const { container } = render(<TaskNow dossier={{ ...dossier, summary }} />);
    expect(container.querySelector(".ck-now-summary")?.textContent).toBe(summary);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText("Pași finalizați")).toBeNull();
  });

  it.each([{ summaryOmitted: true }, { summaryTruncated: true }])(
    "respects summary omission metadata (%#)",
    (metadata) => {
      const summary = "✓ First\n✓ Second";
      const { container } = render(<TaskNow dossier={{ ...dossier, summary, ...metadata }} />);
      expect(container.querySelector(".ck-now-summary")?.textContent).toBe(summary);
      expect(screen.getByText("Rezumat incomplet")).toBeTruthy();
      expect(screen.queryByRole("list")).toBeNull();
    },
  );

  it("distinguishes an omitted summary from a missing report", () => {
    render(<TaskNow dossier={{ ...dossier, summary: null, summaryOmitted: true }} />);
    expect(screen.getByText("Rezumat incomplet")).toBeTruthy();
    expect(screen.queryByText(/Nu există încă un raport/)).toBeNull();
  });

  it("shows outcome, verification and missing subscription separately; resume is read-only", async () => {
    const resume = vi.fn(async () => ({
      dossier,
      resumeText: "Inspect the retained synthetic result; never rerun it.",
      startsExecution: false as const,
    }));
    const onResume = vi.fn(),
      onSelection = vi.fn();
    render(
      <TaskPanel
        projectId="fixture-project"
        transport={transport(resume)}
        onResume={onResume}
        onSelection={onSelection}
      />,
    );
    await screen.findByRole("option", { name: /Synthetic task/ });
    fireEvent.change(screen.getByLabelText("Task"), {
      target: { value: "fixture-task" },
    });
    await screen.findByText("Synthetic current result");
    expect(screen.getByText("Proces terminat · Neverificat")).toBeTruthy();
    expect(screen.getByText(/abonarea ChatGPT lipsește/)).toBeTruthy();
    expect(screen.getByText("Choose fixture input")).toBeTruthy();
    expect(resume).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reia lucrarea" }));
    expect(
      ((await screen.findByLabelText("Resume context")) as HTMLTextAreaElement)
        .value,
    ).toContain("never rerun");
    expect(resume).toHaveBeenCalledExactlyOnceWith(
      "fixture-project",
      "fixture-task",
      "balanced",
    );
    expect(onSelection).toHaveBeenCalledWith({
      projectId: "fixture-project",
      taskId: "fixture-task",
      revision: 1,
      stateToken: "state-1",
    });
    expect(onResume).toHaveBeenCalledTimes(1);
  });
  it("shows an actionless post-closure follow-up summary instead of a blank value", () => {
    render(
      <TaskNow
        dossier={{
          ...dossier,
          state: "done",
          nextAction: null,
          followUp: {
            nextAction: null,
            summary: "Evidence-only follow-up requires reconciliation",
            checkpointRecordId: "follow-up-checkpoint",
            recordedAt: "2026-10-04T09:00:00.000Z",
            provenance: "agent_report",
          },
        }}
      />,
    );
    expect(
      screen.getByText("Evidence-only follow-up requires reconciliation"),
    ).toBeTruthy();
  });

  it("discards late resume context when another task is selected", async () => {
    let resolve: (v: {
      dossier: TaskDossier;
      resumeText: string;
      startsExecution: false;
    }) => void = () => {};
    const promise = new Promise<{
      dossier: TaskDossier;
      resumeText: string;
      startsExecution: false;
    }>((r) => {
      resolve = r;
    });
    const onResume = vi.fn();
    render(
      <TaskPanel
        projectId="fixture-project"
        transport={transport(() => promise)}
        onResume={onResume}
      />,
    );
    await screen.findByRole("option", { name: /Synthetic task/ });
    fireEvent.change(screen.getByLabelText("Task"), {
      target: { value: "fixture-task" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Reia lucrarea" }),
    );
    fireEvent.change(screen.getByLabelText("Task"), { target: { value: "" } });
    resolve({ dossier, resumeText: "Obsolete resume", startsExecution: false });
    await waitFor(() =>
      expect(screen.queryByLabelText("Resume context")).toBeNull(),
    );
    expect(onResume).not.toHaveBeenCalled();
  });
  it("does not call an unavailable project empty", async () => {
    render(
      <ProjectNow
        projectId="fixture-project"
        load={async () => {
          throw new Error("Fixture outage");
        }}
        onTask={vi.fn()}
      />,
    );
    await screen.findByRole("alert");
    expect(
      screen.queryByText("Nu există lucrări în acest proiect."),
    ).toBeNull();
  });
  it("keeps closed tasks out of active cards without losing access to their history", async () => {
    const data: ProjectDossier = {
      project: {
        id: "fixture-project",
        name: "Synthetic",
        lifecycle: "active",
      },
      goals: [],
      tasks: [
        {
          taskId: "fixture-task",
          title: "Closed fixture",
          state: "done",
          summary: "Verified fixture complete",
          nextAction: null,
          ownerAction: null,
          lastActivityAt: "2026-01-01T00:00:00.000Z",
          activeBlockers: 0,
          executionStatus: "completed",
          verification: "passed",
          stateToken: "state",
          taskRevision: 1,
        },
      ],
      pagination: { total: 1, nextOffset: null },
      historicalUnscopedCheckpoints: 2,
      links: { items: [] },
    };
    const select = vi.fn();
    render(
      <ProjectNow
        projectId="fixture-project"
        load={async () => data}
        onTask={select}
      />,
    );
    await screen.findByText(/Nicio lucrare activă/);
    fireEvent.click(screen.getByRole("button", { name: "Toate", exact: true }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Closed fixture/ }),
    );
    expect(select).toHaveBeenCalledWith("fixture-task");
  });
});

describe("needs-attention projection", () => {
  it("surfaces attention that is outside the loaded recent-task page", async () => {
    const attentionTask = {
      taskId: "older-attention",
      title: "Older verified task",
      state: "done",
      summary: "Historical proof changed",
      nextAction: null,
      ownerAction: null,
      lastActivityAt: "2025-12-01T00:00:00.000Z",
      activeBlockers: 0,
      executionStatus: "completed",
      verification: "passed",
      currentEvidenceValidity: "valid",
      unresolvedExecutionCount: 1,
      needsAttention: true,
      attentionReasons: ["unresolved_execution"],
      stateToken: "attention",
      taskRevision: 1,
    };
    const data: ProjectDossier = {
      project: {
        id: "fixture-project",
        name: "Synthetic",
        lifecycle: "active",
      },
      goals: [],
      tasks: [
        {
          ...attentionTask,
          taskId: "recent-done",
          title: "Recent completed task",
          unresolvedExecutionCount: 0,
          needsAttention: false,
          attentionReasons: [],
          stateToken: "recent",
          lastActivityAt: "2026-01-02T00:00:00.000Z",
        },
      ],
      attention: {
        count: 1,
        offset: 0,
        limit: 10,
        tasks: [attentionTask],
        nextOffset: null,
        truncated: false,
        recovery: null,
      },
      pagination: { total: 4, nextOffset: 1 },
      historicalUnscopedCheckpoints: 0,
      links: { items: [] },
    };
    const select = vi.fn();
    render(
      <ProjectNow
        projectId="fixture-project"
        load={async () => data}
        onTask={select}
      />,
    );
    expect(await screen.findByText("Necesită atenție (1)")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: /Older verified task/ }),
    );
    expect(select).toHaveBeenCalledWith("older-attention");
  });
});

it("loads additional attention pages without requiring later ordinary task pages to carry attention", async () => {
  const baseTask = {
    title: "Needs attention",
    state: "done",
    summary: "Historical proof changed",
    nextAction: null,
    ownerAction: null,
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    activeBlockers: 0,
    executionStatus: "completed",
    verification: "passed",
    currentEvidenceValidity: "valid",
    unresolvedExecutionCount: 1,
    needsAttention: true,
    attentionReasons: ["unresolved_execution"],
    stateToken: "attention",
    taskRevision: 1,
  };
  const first = {
    project: { id: "fixture-project", name: "Synthetic", lifecycle: "active" },
    goals: [],
    tasks: [],
    attention: {
      count: 3,
      offset: 0,
      limit: 2,
      tasks: [
        { ...baseTask, taskId: "attention-1", title: "Attention item 1" },
        { ...baseTask, taskId: "attention-2", title: "Attention item 2" },
      ],
      nextOffset: 2,
      truncated: true,
      recovery: {
        tool: "get_project_dossier",
        projectId: "fixture-project",
        offset: 0,
        limit: 10,
        attentionOffset: 2,
        attentionLimit: 2,
      },
    },
    pagination: { total: 0, nextOffset: null },
    historicalUnscopedCheckpoints: 0,
    links: { items: [] },
  } satisfies ProjectDossier;
  const second = {
    ...first,
    attention: {
      count: 3,
      offset: 2,
      limit: 2,
      tasks: [
        { ...baseTask, taskId: "attention-3", title: "Attention item 3" },
      ],
      nextOffset: null,
      truncated: false,
      recovery: null,
    },
  } satisfies ProjectDossier;
  const load = vi.fn(
    async (_projectId: string, _offset = 0, attentionOffset?: number) =>
      attentionOffset === 2 ? second : first,
  );
  render(
    <ProjectNow
      projectId="fixture-project"
      load={load}
      onTask={() => undefined}
    />,
  );
  expect(await screen.findByText("Necesită atenție (3)")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Mai multe de verificat" }),
  );
  expect(
    await screen.findByRole("button", { name: /Attention item 3/i }),
  ).toBeTruthy();
  expect(load).toHaveBeenCalledWith("fixture-project", 0, 2);
});

it("omits an absent next-action provenance row for terminal tasks", () => {
  render(<TaskNow dossier={{ ...dossier, state: "done", nextAction: null, summarySource: { recordId: "summary-record", recordedAt: "2026-01-01", provenance: "agent_report", reviewStatus: "proposed" }, nextActionSource: null }} />);
  expect(screen.getByText(/summary-record/)).toBeTruthy();
  expect(screen.queryByText(/^Pas următor:/)).toBeNull();
});
