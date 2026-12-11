import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  threadParentTag,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadFamilyEntry,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  deriveThreadSubagentsOverview,
  deriveThreadTurnSubagents,
  hasAnyThreadSubagents,
  resolveSubagentPillSegment,
  resolveSubagentStopTarget,
  subagentThreadTarget,
} from "./threadSubagents.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

function subagent(
  overrides: Omit<Partial<OrchestrationV2Subagent>, "id"> & { readonly id: string },
): OrchestrationV2Subagent {
  const { id, ...rest } = overrides;
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("node-1"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make("thread-child"),
    nativeTaskRef: null,
    prompt: "Do the thing",
    title: "Worker",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: at("2026-06-20T00:00:00.000Z"),
    completedAt: null,
    updatedAt: at("2026-06-20T00:00:01.000Z"),
    ...rest,
  };
}

const run = (
  id: string,
  status: "queued" | "running" | "completed" | "cancelled" | "rolled_back",
  overrides: { readonly ordinal?: number; readonly started?: boolean } = {},
) =>
  ({
    id: RunId.make(id),
    status,
    ordinal: overrides.ordinal ?? Number(id.slice("run-".length)),
    startedAt: overrides.started === false ? null : at("2026-06-20T00:00:00.000Z"),
  }) as never;
const activeRun = run("run-1", "running");
const finishedRun = run("run-1", "completed");

describe("deriveThreadTurnSubagents", () => {
  it.each(["running"] as const)("keeps finished workflows after a later %s turn", (status) => {
    const workflow = subagent({
      id: "workflow",
      status: "completed",
      workflow: { phases: [], agents: [] },
    });
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", status)],
      subagents: [
        workflow,
        subagent({ id: "old", status: "completed" }),
        subagent({
          id: "recent",
          runId: RunId.make("run-2"),
          status,
          updatedAt: at("2026-06-20T00:00:09.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["recent", "workflow"]);
    expect(resolveSubagentPillSegment(turn)).not.toBeNull();
  });

  it("scopes the roster to the active run and orders it by start time", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [run("run-0", "completed"), activeRun],
      subagents: [
        subagent({ id: "b", startedAt: at("2026-06-20T00:00:05.000Z") }),
        subagent({ id: "old", runId: RunId.make("run-0"), status: "completed" }),
        subagent({ id: "a", startedAt: at("2026-06-20T00:00:02.000Z") }),
      ],
    });

    expect(turn?.runId).toBe("run-1");
    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(turn?.turnActive).toBe(true);
  });

  it("lists every live agent from earlier turns once no turn is running", () => {
    const turn = deriveThreadTurnSubagents({
      runs: ["run-103", "run-105", "run-107", "run-109"].map((id) => run(id, "completed")),
      subagents: [
        subagent({
          id: "settled-103",
          runId: RunId.make("run-103"),
          status: "completed",
          startedAt: at("2026-06-20T00:00:00.000Z"),
          updatedAt: at("2026-06-20T00:00:04.000Z"),
        }),
        subagent({
          id: "bg-103",
          runId: RunId.make("run-103"),
          startedAt: at("2026-06-20T00:00:01.000Z"),
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
        subagent({
          id: "bg-105",
          runId: RunId.make("run-105"),
          startedAt: at("2026-06-20T00:00:02.000Z"),
          updatedAt: at("2026-06-20T00:00:06.000Z"),
        }),
        subagent({
          id: "bg-107",
          runId: RunId.make("run-107"),
          startedAt: at("2026-06-20T00:00:03.000Z"),
          updatedAt: at("2026-06-20T00:00:07.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["bg-103", "bg-105", "bg-107"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("3/3");
  });

  it("keeps the active turn's roster and adds a live agent from an earlier turn", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [run("run-0", "completed"), activeRun],
      subagents: [
        subagent({ id: "background", runId: RunId.make("run-0") }),
        subagent({ id: "earlier-done", runId: RunId.make("run-0"), status: "completed" }),
        subagent({ id: "working", startedAt: at("2026-06-20T00:00:05.000Z") }),
        subagent({
          id: "done",
          status: "completed",
          startedAt: at("2026-06-20T00:00:06.000Z"),
        }),
      ],
    });

    expect(turn?.runId).toBe("run-1");
    expect(turn?.turnActive).toBe(true);
    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["background", "working", "done"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("2/3");
  });

  it("lists a workflow coordinator's members, which carry no run", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [],
      subagents: [
        subagent({ id: "member-0", runId: null, startedAt: at("2026-06-20T00:00:01.000Z") }),
        subagent({
          id: "member-1",
          runId: null,
          status: "completed",
          startedAt: at("2026-06-20T00:00:02.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["member-0", "member-1"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("1/2");
  });

  it("keeps the finished agents reachable while their turn is the latest", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun],
      subagents: [
        subagent({ id: "a", status: "completed" }),
        subagent({ id: "b", status: "failed" }),
      ],
    });

    expect(resolveSubagentPillSegment(turn)?.label).toBe("2 done");
  });

  it("drops finished agents from the pill once a later turn ran without any", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [subagent({ id: "a", status: "completed" })],
    });

    expect(resolveSubagentPillSegment(turn)).toBeNull();
  });

  it("keeps the latest turn's agents when an earlier turn's background agent finishes later", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [
        subagent({ id: "late", status: "completed", updatedAt: at("2026-06-20T00:00:09.000Z") }),
        subagent({
          id: "latest",
          runId: RunId.make("run-2"),
          status: "completed",
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["latest"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("1 done");
  });
});

const stopAgent = {
  id: NodeId.make("agent"),
  threadId: ThreadId.make("parent"),
  childThreadId: ThreadId.make("child"),
  status: "running" as const,
  origin: "app_owned" as const,
  driver: ProviderDriverKind.make("codex"),
  runId: RunId.make("run"),
  nativeTaskRef: null,
};

describe("resolveSubagentStopTarget", () => {
  it.each(["pending", "running", "waiting"] as const)(
    "stops the parent task and child of an app-owned %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toEqual({
        kind: "subagent",
        input: { threadId: stopAgent.threadId, subagentId: stopAgent.id },
      });
      expect(resolveSubagentStopTarget({ ...stopAgent, status, childThreadId: null })).toBeNull();
    },
  );

  it.each(["idle", "completed", "failed", "cancelled", "interrupted"] as const)(
    "offers no Stop for a %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toBeNull();
    },
  );

  const native = {
    ...stopAgent,
    origin: "provider_native" as const,
    driver: ProviderDriverKind.make("claudeAgent"),
    childThreadId: null,
    nativeTaskRef: {
      driver: ProviderDriverKind.make("claudeAgent"),
      strength: "strong" as const,
      nativeId: "native-task",
    },
  };

  it("targets a supported native task without interrupting its parent run", () => {
    expect(resolveSubagentStopTarget(native)).toEqual({
      kind: "subagent",
      input: { threadId: native.threadId, subagentId: native.id },
    });
  });

  it("hides native Stop when the task cannot be identified or stopped", () => {
    expect(resolveSubagentStopTarget({ ...native, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, strength: "weak" },
      }),
    ).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: null },
      }),
    ).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, runId: null })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, status: "completed" })).toBeNull();
    expect(
      resolveSubagentStopTarget({ ...native, driver: ProviderDriverKind.make("codex") }),
    ).toBeNull();
  });

  it("stops the whole workflow through its own command", () => {
    const workflow = { name: "Review", phases: [], agents: [] };
    expect(resolveSubagentStopTarget({ ...native, workflow })).toEqual({
      kind: "workflow",
      input: { threadId: native.threadId, subagentId: native.id },
    });
    expect(resolveSubagentStopTarget({ ...native, workflow, status: "waiting" })).toBeNull();
    expect(resolveSubagentStopTarget({ ...stopAgent, workflow })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, workflow, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        workflow,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: "" },
      }),
    ).toBeNull();
  });
});

describe("deriveThreadSubagentsOverview", () => {
  const parentId = ThreadId.make("thread-1");
  const shell = (
    id: string,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ): OrchestrationV2ThreadShell => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: id,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    ...overrides,
  });
  const entry = (
    id: string,
    overrides: Partial<OrchestrationV2ThreadFamilyEntry> = {},
  ): OrchestrationV2ThreadFamilyEntry => ({
    kind: "child_session",
    threadId: ThreadId.make(id),
    taskId: null,
    parentThreadId: parentId,
    depth: 1,
    title: `Entry ${id}`,
    state: "completed",
    finished: true,
    unreadResult: false,
    settled: false,
    archived: false,
    children: 0,
    ...overrides,
  });

  it("lists child sessions and forks next to tasks, live from loaded shells and from the family read", () => {
    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs: [activeRun], subagents: [subagent({ id: "task" })] },
      shells: [
        shell("thread-child", {
          status: "running",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        shell("session", { status: "running", tags: [threadParentTag(parentId)] }),
        shell("new-session", { tags: [threadParentTag(parentId)] }),
        shell("fork", {
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
          },
        }),
        shell("side-chat", {
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
            sideChat: true,
          },
        }),
      ],
      children: [
        entry("thread-child", { kind: "delegated_task", taskId: NodeId.make("task") }),
        entry("session", { children: 1 }),
        entry("grandchild", {
          parentThreadId: ThreadId.make("session"),
          depth: 2,
          state: "failed",
        }),
        entry("fork", { kind: "fork" }),
        entry("archived-session", { archived: true }),
      ],
    });

    const row = (id: string) => overview.rows.find((each) => each.childThreadId === id);
    expect(overview.rows.map((each) => each.childThreadId).toSorted()).toEqual([
      "archived-session",
      "fork",
      "grandchild",
      "new-session",
      "session",
      "thread-child",
    ]);
    // A loaded shell's live state wins over the read's copy.
    expect(row("session")).toMatchObject({ depth: 0, status: "running", childCount: 1 });
    expect(overview.rows.indexOf(row("grandchild")!)).toBe(
      overview.rows.indexOf(row("session")!) + 1,
    );
    expect(row("grandchild")).toMatchObject({
      depth: 1,
      parentThreadId: "session",
      status: "failed",
      childShell: null,
      entry: { title: "Entry grandchild" },
    });
    expect(row("archived-session")).toMatchObject({
      depth: 0,
      status: "completed",
      entry: { archived: true },
    });
    expect(row("fork")).toMatchObject({ depth: 0, status: "idle" });
    expect(row("new-session")).toMatchObject({ depth: 0, entry: null });
    expect(row("thread-child")?.subagent?.id).toBe("task");
    expect(overview.totalCount).toBe(6);
  });

  it("lists archived children, a task's thread among them, only when asked for", () => {
    const overview = (includeArchived: boolean) =>
      deriveThreadSubagentsOverview({
        currentThreadId: parentId,
        projection: {
          runs: [finishedRun],
          subagents: [
            subagent({
              id: "archived-task",
              childThreadId: ThreadId.make("archived-task-thread"),
              status: "completed",
            }),
          ],
        },
        shells: [],
        children: [
          entry("archived-task-thread", {
            kind: "delegated_task",
            taskId: NodeId.make("archived-task"),
            archived: true,
          }),
          entry("archived-session", { archived: true, children: 1 }),
          entry("under-archived", { parentThreadId: ThreadId.make("archived-session"), depth: 2 }),
        ],
        includeArchived,
      }).rows.map((row) => [row.childThreadId, row.entry?.archived ?? null]);

    expect(overview(false)).toEqual([]);
    expect(overview(true).toSorted()).toEqual([
      ["archived-session", true],
      ["archived-task-thread", true],
      ["under-archived", false],
    ]);
  });

  it("shows a restored child as soon as its live shell arrives", () => {
    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: null,
      shells: [shell("restored", { tags: [threadParentTag(parentId)] })],
      children: [entry("restored", { archived: true })],
      includeArchived: false,
    });
    expect(overview.rows.map((row) => row.childThreadId)).toEqual(["restored"]);
  });

  it("fills in family-only root tasks and reconciles rows with the projection when it arrives", () => {
    const remoteEnvironment = EnvironmentId.make("remote");
    const children = [
      entry("delegate-thread", {
        kind: "delegated_task",
        taskId: NodeId.make("delegate"),
        archived: true,
      }),
      entry("native", { kind: "provider_subagent", taskId: NodeId.make("native"), threadId: null }),
      entry("delegate-thread", {
        kind: "linked_task",
        taskId: NodeId.make("remote-task"),
        environmentId: remoteEnvironment,
        environmentLabel: "Remote",
      }),
    ];
    const overview = (
      projection: Parameters<typeof deriveThreadSubagentsOverview>[0]["projection"],
      includeArchived: boolean,
    ) =>
      deriveThreadSubagentsOverview({
        currentThreadId: parentId,
        projection,
        shells: [],
        children,
        includeArchived,
      }).rows;
    const absent = overview(null, true);
    expect(absent.map((row) => row.entry?.taskId).toSorted()).toEqual([
      "delegate",
      "native",
      "remote-task",
    ]);
    expect(
      overview(null, false)
        .map((row) => row.entry?.taskId)
        .toSorted(),
    ).toEqual(["native", "remote-task"]);

    const rows = overview(
      {
        runs: [activeRun],
        subagents: [
          subagent({ id: "delegate", childThreadId: null }),
          subagent({ id: "native", childThreadId: null, origin: "provider_native" }),
          subagent({
            id: "remote-follow-up",
            childThreadId: null,
            remoteChild: {
              environmentId: remoteEnvironment,
              threadId: ThreadId.make("delegate-thread"),
              label: "Remote",
            },
          }),
        ],
      },
      true,
    );
    expect(rows.map((row) => row.entry?.taskId).toSorted()).toEqual([
      "delegate",
      "native",
      "remote-task",
    ]);
    expect(rows.find((row) => row.entry?.taskId === "delegate")).toMatchObject({
      childThreadId: "delegate-thread",
      subagent: { id: "delegate" },
    });
    expect(rows.find((row) => row.entry?.taskId === "remote-task")?.subagent?.id).toBe(
      "remote-follow-up",
    );
  });

  it("keeps a nested linked task apart from a local thread with the same id", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-linked");
    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: null,
      shells: [
        shell("session", { tags: [threadParentTag(parentId)] }),
        shell("shared", { tags: [threadParentTag(parentId)] }),
      ],
      children: [
        entry("session", { children: 1 }),
        entry("shared"),
        entry("shared", {
          kind: "linked_task",
          taskId: NodeId.make("linked-task"),
          environmentId: remoteEnvironmentId,
          parentThreadId: ThreadId.make("session"),
          depth: 2,
          state: "running",
          finished: false,
          settled: null,
          archived: null,
          children: null,
        }),
      ],
    });

    const linked = overview.rows.find((row) => row.entry?.kind === "linked_task");
    expect(linked).toMatchObject({
      key: `remote:${remoteEnvironmentId}:shared`,
      depth: 1,
      parentThreadId: "session",
      childThreadId: null,
      childShell: null,
      status: "running",
      entry: { environmentId: remoteEnvironmentId },
    });
    expect(overview.rows.find((row) => row.childThreadId === "shared")?.entry?.kind).toBe(
      "child_session",
    );
  });

  it("opens each family row's thread where it lives", () => {
    const here = EnvironmentId.make("environment-here");
    const remoteEnvironmentId = EnvironmentId.make("environment-linked");
    const sessionId = ThreadId.make("session");
    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: null,
      shells: [shell("session", { tags: [threadParentTag(parentId)] })],
      children: [
        entry("session", { children: 2 }),
        entry("archived", { parentThreadId: sessionId, depth: 2, archived: true }),
        entry("remote", {
          kind: "linked_task",
          taskId: NodeId.make("linked-task"),
          environmentId: remoteEnvironmentId,
          environmentLabel: "Build box",
          parentThreadId: sessionId,
          depth: 2,
          settled: null,
          archived: null,
          children: null,
        }),
      ],
    });

    const targets = overview.rows.map((row) =>
      subagentThreadTarget(
        row,
        here,
        () => undefined,
        () => true,
      ),
    );
    expect(targets).toHaveLength(3);
    expect(targets).toEqual(
      expect.arrayContaining([
        { environmentId: here, threadId: sessionId },
        { environmentId: here, threadId: ThreadId.make("archived") },
        {
          environmentId: remoteEnvironmentId,
          threadId: ThreadId.make("remote"),
          linked: { viaEnvironmentId: here, label: "Build box" },
        },
      ]),
    );
  });

  it("offers the overview for a thread whose only child is a child session or a fork", () => {
    const offered = (child: OrchestrationV2ThreadShell) =>
      hasAnyThreadSubagents({ currentThreadId: parentId, projection: null, shells: [child] });
    expect(offered(shell("session", { tags: [threadParentTag(parentId)] }))).toBe(true);
    expect(
      offered(
        shell("fork", {
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
          },
        }),
      ),
    ).toBe(true);
    expect(
      offered(
        shell("side-chat", {
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
            sideChat: true,
          },
        }),
      ),
    ).toBe(false);
  });
});
