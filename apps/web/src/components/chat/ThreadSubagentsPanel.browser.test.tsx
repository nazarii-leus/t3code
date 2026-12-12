import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  threadParentTag,
  type OrchestrationV2ThreadFamilyEntry,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  shells: [] as unknown[],
  children: (_includeArchived: boolean): unknown[] | "unsupported" => [],
  childrenError: null as string | null,
  family: "settled" as "settled" | "failed",
  refreshChildren: vi.fn(),
  refreshFamily: vi.fn(),
  count: 0,
  close: vi.fn(),
  unhide: vi.fn(),
}));

vi.mock(import("../../state/entities"), () => ({
  readThreadShell: (() => null) as never,
  useDescendantSubagentShells: (() => state.shells) as never,
  useFamilyDescendantShells: (() => state.shells) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
  useProjects: (() => []) as never,
  useQuietThreadProjection: (() => null) as never,
  useQuietThreadShell: (() => null) as never,
  useReopenedRemoteTasks: () => new Set(),
  useServerConfigs: (() => new Map([["environment", {}]])) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironment: (() => null) as never,
  useEnvironmentIdentities: (() => []) as never,
  useEnvironmentProviders: (() => new Map()) as never,
}));
vi.mock(import("../../hooks/useCloseFinishedChildren"), () => ({
  useCloseFinishedChildren: () => ({
    count: state.count,
    busy: false,
    close: state.close,
    unhide: state.unhide,
  }),
}));
vi.mock(import("../../state/orchestration"), async (original) => ({
  ...(await original()),
  threadChildrenRead: (() => ({ children: { includeArchived: true } })) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { children?: { includeArchived: boolean } } | null) => ({
    data: atom?.children === undefined ? null : state.children(atom.children.includeArchived),
    isSuccess: atom?.children !== undefined,
    isPending: false,
    error: state.childrenError,
    refresh: state.refreshChildren,
  })) as never,
}));
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));
vi.mock(import("@t3tools/client-runtime/state/threads"), async (original) => ({
  ...(await original()),
  threadFamilyRead: () => state.family,
}));
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: { ...actual.threadFamilies, refresh: state.refreshFamily },
  };
});
vi.mock(import("../ThreadRouteView"), () => ({ useOpenThreadFamily: (() => {}) as never }));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => false) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => undefined) as never,
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ThreadSubagentsPanel } from "./ThreadSubagentsPanel";

const environmentId = EnvironmentId.make("environment");
const parentId = ThreadId.make("parent");

it("shows when the host does not support family entries", async () => {
  state.children = () => "unsupported";
  await using screen = await render(
    <ThreadSubagentsPanel threadRef={scopeThreadRef(environmentId, parentId)} />,
  );
  await expect
    .element(screen.getByText("This host does not support the full family list."))
    .toBeVisible();
  await expect.element(screen.getByText("No entries shown")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
});

it("retries both failed family reads", async () => {
  state.children = () => [];
  state.childrenError = "Children read failed";
  state.family = "failed";
  try {
    await using screen = await render(
      <ThreadSubagentsPanel threadRef={scopeThreadRef(environmentId, parentId)} />,
    );
    await screen.getByRole("button", { name: "Retry" }).click();
    expect(state.refreshChildren).toHaveBeenCalledOnce();
    expect(state.refreshFamily).toHaveBeenCalledOnce();
  } finally {
    state.childrenError = null;
    state.family = "settled";
  }
});

const shell = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShell =>
  ({
    ...makeThreadProjectionFixture().thread,
    id: ThreadId.make(id),
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const entry = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadFamilyEntry>,
): OrchestrationV2ThreadFamilyEntry => ({
  kind: "child_session",
  threadId: ThreadId.make(id),
  taskId: null,
  parentThreadId: parentId,
  depth: 1,
  title: id,
  state: "completed",
  finished: true,
  unreadResult: false,
  settled: false,
  archived: false,
  children: 0,
  ...overrides,
});

it("lists child sessions and forks, and archived ones on request", async () => {
  state.shells = [
    shell("session", { title: "Review the parser", tags: [threadParentTag(parentId)] }),
    shell("fork", {
      title: "Try the other approach",
      lineage: { rootThreadId: parentId, parentThreadId: parentId, relationshipToParent: "fork" },
    }),
  ];
  const read = [
    entry("session", { children: 1 }),
    entry("grandchild", { parentThreadId: ThreadId.make("session"), depth: 2, title: "Fix it" }),
    entry("fork", { kind: "fork" }),
  ];
  state.children = (includeArchived) =>
    includeArchived ? [...read, entry("old", { title: "Old attempt", archived: true })] : read;

  await using screen = await render(
    <ThreadSubagentsPanel threadRef={scopeThreadRef(environmentId, parentId)} />,
  );

  const list = screen.getByRole("list", { name: "Subagents" });
  await expect.element(list.getByText("Review the parser")).toBeVisible();
  await expect.element(list.getByText("Try the other approach")).toBeVisible();
  await expect.element(list.getByText("Fix it")).toBeVisible();
  await expect.element(screen.getByText(/3 family entries/)).toBeVisible();
  await expect.element(list.getByText("Old attempt")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Show archived" }).click();
  await expect.element(list.getByText("Old attempt")).toBeVisible();
  await expect.element(list.getByText("Archived", { exact: true })).toBeVisible();
  const archive = list.getByRole("link", { name: "View in Archive" });
  await expect.element(archive).toHaveAttribute("href", "/settings/archived");
  await archive.click();
  expect(screen.router?.history.location.pathname).toBe("/settings/archived");
});

it("offers Show archived when a branch with a live grandchild is hidden", async () => {
  state.shells = [];
  state.children = () => [
    entry("old", { title: "Old attempt", archived: true }),
    entry("live-grandchild", {
      parentThreadId: ThreadId.make("old"),
      title: "Still running",
      state: "running",
    }),
  ];

  await using screen = await render(
    <ThreadSubagentsPanel threadRef={scopeThreadRef(environmentId, parentId)} />,
  );

  await expect.element(screen.getByText("No entries shown")).toBeVisible();
  await screen.getByRole("button", { name: "Show archived" }).click();
  await expect
    .element(screen.getByRole("list", { name: "Subagents" }).getByText("Old attempt"))
    .toBeVisible();
  await expect
    .element(screen.getByRole("list", { name: "Subagents" }).getByText("Still running"))
    .toBeVisible();
});

it("shows a linked task under a child session as on its own environment", async () => {
  state.shells = [
    shell("session", { title: "Review the parser", tags: [threadParentTag(parentId)] }),
  ];
  const read = [
    entry("session", { children: 1 }),
    entry("session", {
      kind: "linked_task",
      taskId: NodeId.make("linked-task"),
      environmentId: EnvironmentId.make("environment-linked"),
      environmentLabel: "Build box",
      parentThreadId: ThreadId.make("session"),
      depth: 2,
      title: "Run the build",
      state: "running",
      finished: false,
      settled: null,
      archived: null,
      children: null,
    }),
  ];
  state.children = () => read;

  await using screen = await render(
    <ThreadSubagentsPanel threadRef={scopeThreadRef(environmentId, parentId)} />,
  );

  const list = screen.getByRole("list", { name: "Subagents" });
  await expect.element(list.getByText("Review the parser")).toBeVisible();
  await expect.element(list.getByText("Run the build")).toBeVisible();
  await expect.element(list.getByText("on Build box")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Show archived" }))
    .not.toBeInTheDocument();
});

it("closes the parent's finished children and can restore a hidden task", async () => {
  state.shells = [];
  state.count = 1;
  state.children = () => [
    entry("done", { title: "Completed child" }),
    entry("task", {
      title: "Hidden task",
      kind: "provider_subagent",
      threadId: null,
      taskId: NodeId.make("hidden-task"),
      dismissed: true,
    }),
  ];

  await using screen = await render(
    <ThreadSubagentsPanel threadRef={scopeThreadRef(environmentId, parentId)} />,
  );
  try {
    await screen.getByRole("button", { name: "Close finished children (1)" }).click();
    expect(state.close).toHaveBeenCalledOnce();
    await expect.element(screen.getByText("Hidden task")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Show archived" }).click();
    await expect.element(screen.getByText("Hidden task")).toBeVisible();
    await screen.getByRole("button", { name: "Unhide task" }).click();
    expect(state.unhide).toHaveBeenCalledWith(parentId, NodeId.make("hidden-task"));
  } finally {
    state.count = 0;
  }
});
