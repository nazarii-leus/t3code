import appCss from "../index.css?inline";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type LocalApi,
  ProjectId,
  RunId,
  type SidebarFolderEntry,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, type Mock, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { openCommandPalette } from "../commandPaletteBus";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useSidebarFolderLayout } from "../hooks/useSidebarFolderLayout";
import { useThreadActions } from "../hooks/useThreadActions";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { orchestrationEnvironment } from "../state/orchestration";
import { toastManager } from "./ui/toast";
import { readLocalApi } from "../localApi";
import {
  readEnvironmentPreviewsThreadDeletion,
  readEnvironmentRefusesBusyArchive,
  readThreadShell,
  readThreadShells,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { makeThreadFixture } from "../test-fixtures";
import type { Project } from "../types";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useUiStateStore } from "../uiStateStore";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import { SidebarStateMark } from "./sidebar/SidebarStateMark";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../hooks/useSidebarFolderLayout", { spy: true });
vi.mock("../hooks/useThreadActions", { spy: true });
vi.mock("../state/use-atom-command", { spy: true });
vi.mock("../state/use-atom-query-runner", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "f8", command: "thread.nextAttention", when: "!terminalFocus" },
    { key: "alt+m", command: "thread.moveToFolder", when: "!terminalFocus && !editableFocus" },
    { key: "mod+alt+c", command: "thread.newSubSession", when: "!terminalFocus" },
    { key: "mod+1", command: "thread.jump.1", when: "!terminalFocus" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const { useThreadActions: realUseThreadActions } = await vi.importActual<
  typeof import("../hooks/useThreadActions")
>("../hooks/useThreadActions");

const { useAtomCommand: realUseAtomCommand } = await vi.importActual<
  typeof import("../state/use-atom-command")
>("../state/use-atom-command");

const { useAtomQueryRunner: realUseAtomQueryRunner } = await vi.importActual<
  typeof import("../state/use-atom-query-runner")
>("../state/use-atom-query-runner");

const ENV = EnvironmentId.make("local");
const PROJECT: Project = {
  id: ProjectId.make("work"),
  environmentId: ENV,
  title: "work",
  workspaceRoot: "/projects/work",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};

function thread(
  index: number,
  title: string,
  options: {
    tags?: ReadonlyArray<string>;
    forkOf?: number;
    hasPendingApprovals?: boolean;
    settled?: boolean;
    pinned?: boolean;
    archived?: boolean;
    /** A subagent of this thread, started by T3's delegate tool ("mcp") or the provider. */
    childOf?: { readonly parent: number; readonly by: "mcp" | "provider" };
    /** Running now, as the server marks a live subagent. */
    live?: boolean;
    /** What a subagent below asks, as the client lifts it to this thread. */
    childAsks?: boolean;
  } = {},
): EnvironmentThreadShell {
  const id = ThreadId.make(`thread-${index}`);
  const fixture = makeThreadFixture({
    environmentId: ENV,
    id,
    projectId: PROJECT.id,
    title,
    createdAt: `2026-11-19T10:${String(index).padStart(2, "0")}:00.000Z`,
    hasPendingApprovals: options.hasPendingApprovals ?? false,
    ...(options.settled
      ? { settledOverride: "settled" as const, settledAt: "2026-11-20T10:00:00.000Z" }
      : {}),
    ...(options.pinned ? { pinnedAt: "2026-11-20T09:00:00.000Z" } : {}),
    ...(options.archived ? { archivedAt: "2026-11-20T11:00:00.000Z" } : {}),
    ...(options.forkOf === undefined
      ? {}
      : {
          lineage: {
            rootThreadId: ThreadId.make(`thread-${options.forkOf}`),
            parentThreadId: ThreadId.make(`thread-${options.forkOf}`),
            relationshipToParent: "fork" as const,
          },
        }),
    ...(options.childOf === undefined
      ? {}
      : {
          lineage: {
            rootThreadId: ThreadId.make(`thread-${options.childOf.parent}`),
            parentThreadId: ThreadId.make(`thread-${options.childOf.parent}`),
            relationshipToParent: "subagent" as const,
          },
        }),
  });
  return {
    ...fixture,
    ...(options.childAsks ? { pendingSubagentRequest: "approval" as const } : {}),
    source: {
      ...fixture.source,
      tags: [...(options.tags ?? [])],
      ...(options.childOf === undefined ? {} : { creationSource: options.childOf.by }),
      ...(options.live ? { activityRunStatus: "running" as const } : {}),
    },
  };
}

const THREADS = [
  thread(1, "Daily plan", { tags: ["in:Team"] }),
  thread(2, "PuL incident", { tags: ["in:Customers/PuL"] }),
  thread(3, "Brummer camera", { tags: ["in:Customers/Brummer"] }),
  thread(4, "Brummer update", { tags: ["in:Customers/Brummer"], hasPendingApprovals: true }),
  thread(5, "Brummer camera fork", { forkOf: 3 }),
  thread(6, "Unfiled question"),
];

function setup(input: {
  threads: ReadonlyArray<EnvironmentThreadShell>;
  layout: ReadonlyArray<SidebarFolderEntry>;
  routeThread: number;
}) {
  const stack = new DisposableStack();
  // Fold state persists per device; every test starts with all folders open and shelves closed.
  useUiStateStore.setState({ projectExpandedById: {} });
  for (const shelf of ["settled", "snoozed", "working"])
    removeLocalStorageItem(`t3code:sidebar:${shelf}-expanded`);
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
  const threadRef = { environmentId: ENV, threadId: ThreadId.make(`thread-${input.routeThread}`) };
  const show = vi.fn().mockResolvedValue(null);
  vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
  vi.mocked(useProjects).mockReturnValue([PROJECT]);
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(ENV);
  vi.mocked(openCommandPalette).mockClear();
  vi.mocked(useQuietThreadShells).mockReturnValue([...input.threads]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
  const save = vi.fn();
  // Edits apply to the layout the test gives, as the app applies them to the saved one.
  const edit = (
    change: (layout: ReadonlyArray<SidebarFolderEntry>) => ReadonlyArray<SidebarFolderEntry>,
  ) => save(change(input.layout));
  const handleNewThread = vi.fn().mockResolvedValue(null);
  const moveThreadToFolder = vi.fn().mockResolvedValue(null);
  vi.mocked(useThreadActions).mockImplementation(() => ({
    ...realUseThreadActions(),
    moveThreadToFolder,
  }));
  stack.defer(() => vi.mocked(useThreadActions).mockImplementation(realUseThreadActions));
  vi.mocked(useSidebarFolderLayout).mockReturnValue({
    layout: input.layout,
    available: true,
    save,
    edit,
  });
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: { environmentId: ENV, projectId: PROJECT.id },
    defaultProjectFallbackReady: true,
    handleNewThread,
    routeDraftId: null,
    routeThreadRef: threadRef,
  });
  return { stack, show, save, edit, handleNewThread, moveThreadToFolder };
}

const renderSidebar = () =>
  render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      <ThreadContextDragGhost />
    </SidebarProvider>,
  );

function treeRows(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-sidebar-row]"))
    .map((row) => [row.dataset.sidebarRow!, row.dataset.sidebarParent ?? null] as const)
    .filter(([id]) => /^(ufolder|folder|local|finished):/.test(id))
    .map(
      ([id, parent]) =>
        `${id.startsWith("folder:") ? "folder:project" : id} <${
          parent?.startsWith("folder:") ? "folder:project" : parent
        }>`,
    );
}

describe("sidebar folders", () => {
  it("draws the user's folders above the project folders as a tree", async () => {
    const { stack } = setup({
      threads: THREADS,
      layout: [{ path: "Team" }, { path: "Customers" }],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await expect.element(screen.getByText("Brummer camera fork")).toBeInTheDocument();
    expect(treeRows(screen.container)).toEqual([
      "ufolder:Team <null>",
      "local:thread-1 <ufolder:Team>",
      "ufolder:Customers <null>",
      "ufolder:Customers/Brummer <ufolder:Customers>",
      "local:thread-4 <ufolder:Customers/Brummer>",
      "local:thread-3 <ufolder:Customers/Brummer>",
      "local:thread-5 <local:thread-3>",
      "ufolder:Customers/PuL <ufolder:Customers>",
      "local:thread-2 <ufolder:Customers/PuL>",
      "ufolder:/unfiled <null>",
      "local:thread-6 <ufolder:/unfiled>",
    ]);
  });

  it("lists every session of a folder, with no preview cap", async () => {
    const tasks = [1, 2, 3, 4, 5, 6, 7, 8].map((index) =>
      thread(index, `Task ${index}`, { tags: ["in:Tasks"] }),
    );
    const { stack } = setup({
      threads: [...tasks, thread(9, "Loose")],
      layout: [],
      routeThread: 9,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await expect.element(screen.getByText("Task 1", { exact: true })).toBeInTheDocument();
    expect(
      treeRows(screen.container).filter((row) => row.endsWith("<ufolder:Tasks>")),
    ).toHaveLength(8);
  });

  it("lists every session of a project folder, with no preview cap", async () => {
    const loose = [1, 2, 3, 4, 5, 6, 7, 8].map((index) => thread(index, `Loose ${index}`));
    const { stack } = setup({ threads: loose, layout: [], routeThread: 1 });
    using _stack = stack;
    await using screen = await renderSidebar();
    await expect.element(screen.getByText("Loose 1", { exact: true })).toBeInTheDocument();
    expect(
      treeRows(screen.container).filter((row) => row.endsWith("<folder:project>")),
    ).toHaveLength(8);
  });

  it("sorts a folder from its menu, with no order label on its heading", async () => {
    const { stack, show, save } = setup({
      threads: THREADS,
      layout: [{ path: "Team" }, { path: "Customers" }],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    expect(screen.container.querySelector('[aria-label^="Order:"]')).toBeNull();
    show.mockResolvedValueOnce("sort:title");
    await userEvent.click(page.getByRole("button", { name: "Actions for Team" }));
    const menu = show.mock.calls[0]![0] as ReadonlyArray<{
      id: string;
      children?: ReadonlyArray<{ id: string; checked?: boolean }>;
    }>;
    const items = menu.find((item) => item.id.startsWith("sort:"))!.children!;
    expect(items.map((item) => [item.id, item.checked])).toEqual([
      ["sort:state", true],
      ["sort:activity", false],
      ["sort:created", false],
      ["sort:title", false],
      ["sort:manual", false],
    ]);
    await vi.waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith([
        { path: "Team", sort: "title" },
        { path: "Customers" },
      ]),
    );
  });

  it("re-sorts at once when the order changes while the pointer is over the list", async () => {
    const layout = [{ path: "Team" }, { path: "Customers" }];
    const { stack, show, save, edit } = setup({ threads: THREADS, layout, routeThread: 1 });
    using _stack = stack;
    await using screen = await renderSidebar();
    const brummerRows = () =>
      treeRows(screen.container).filter((row) => row.endsWith("<ufolder:Customers/Brummer>"));
    expect(brummerRows()).toEqual([
      "local:thread-4 <ufolder:Customers/Brummer>",
      "local:thread-3 <ufolder:Customers/Brummer>",
    ]);
    show.mockResolvedValueOnce("sort:title");
    // The click moves the pointer over the list, which holds the order.
    await userEvent.click(page.getByRole("button", { name: "Actions for Customers" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    vi.mocked(useSidebarFolderLayout).mockReturnValue({
      layout: save.mock.calls[0]![0],
      available: true,
      save,
      edit,
    });
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    expect(brummerRows()).toEqual([
      "local:thread-3 <ufolder:Customers/Brummer>",
      "local:thread-4 <ufolder:Customers/Brummer>",
    ]);
  });

  it("folds a folder to one mark for what needs you and keeps the open thread", async () => {
    const { stack } = setup({ threads: THREADS, layout: [], routeThread: 2 });
    using _stack = stack;
    await using screen = await renderSidebar();
    const customers = page.getByRole("button", { name: /^Customers/ });
    await expect.element(customers).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(customers);
    await expect.element(customers).toHaveAttribute("aria-expanded", "false");
    await expect
      .element(screen.getByText("Brummer camera", { exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("PuL incident")).toBeInTheDocument();
    // No number, only one mark for the one that needs you, which its buttons replace on hover;
    // ICU wraps the count in bidi isolates.
    expect(customers.element().textContent?.replace(/[^\w ]/gu, "")).toBe("Customers1 need you");
    const mark = customers.element().querySelector("[data-testid=sidebar-folder-mark]")!;
    expect(mark.className).toContain("group-hover/user-folder:hidden");
    await userEvent.click(customers);
    expect(customers.element().querySelector("[data-testid=sidebar-folder-mark]")).toBeNull();
  });

  it("jumps with F8, opens Move to folder with Alt+M and starts a child session with Ctrl+Alt+C", async () => {
    const { stack, show, handleNewThread } = setup({
      threads: THREADS,
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    const row = screen.getByText("PuL incident");
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{F8}");
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/thread-4"));
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Alt>}m{/Alt}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const [items, , source] = show.mock.lastCall!;
    expect(source).toBe("keyboard");
    expect(items.map((item: { id: string; checked?: boolean }) => [item.id, item.checked])).toEqual(
      [
        ["move-to-folder:path:Customers", false],
        ["move-to-folder:path:Customers/Brummer", false],
        ["move-to-folder:path:Customers/PuL", true],
        ["move-to-folder:path:Team", false],
        ["move-to-folder:new", undefined],
        ["move-to-folder:none", undefined],
      ],
    );
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Control>}{Alt>}c{/Alt}{/Control}");
    // One kind of child session: under its parent, in its folder, no menu to choose from.
    await vi.waitFor(() => expect(handleNewThread).toHaveBeenCalledOnce());
    expect(handleNewThread.mock.lastCall![1]).toMatchObject({
      tags: ["parent:thread-2", "in:Customers/PuL"],
    });
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("aims Ctrl+Alt+C and Alt+M at the open task, not at the parent row standing in for it", async () => {
    const { stack, show, handleNewThread } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"], pinned: true }),
        thread(2, "Running task", {
          tags: ["in:Team"],
          childOf: { parent: 1, by: "mcp" },
          live: true,
        }),
      ],
      layout: [],
      routeThread: 2,
    });
    using _stack = stack;
    using toast = vi.spyOn(toastManager, "add");
    await using screen = await renderSidebar();
    await vi.waitFor(() => expect(screen.container.querySelector("[aria-current]")).not.toBeNull());
    // Focus is in the chat, on no sidebar row.
    (document.activeElement as HTMLElement | null)?.blur();

    await userEvent.keyboard("{Control>}{Alt>}c{/Alt}{/Control}");
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "A delegated task or a subagent cannot have child sessions",
          description: "Start an ordinary thread instead, without a parent.",
        }),
      ),
    );
    await userEvent.keyboard("{Alt>}m{/Alt}");
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "A delegated task stays with the thread it works for" }),
      ),
    );

    expect(handleNewThread).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it("refuses a child session under a task a linked machine delegated here", async () => {
    const task: EnvironmentThreadShell = {
      ...thread(1, "Linked task", { tags: ["in:Team"] }),
      delegatedFrom: {
        environmentId: EnvironmentId.make("laptop"),
        threadId: ThreadId.make("thread-laptop"),
        title: "Coordinator",
      },
    };
    const { stack, handleNewThread } = setup({ threads: [task], layout: [], routeThread: 1 });
    using _stack = stack;
    using toast = vi.spyOn(toastManager, "add");
    await using screen = await renderSidebar();
    await vi.waitFor(() => expect(screen.container.querySelector("[aria-current]")).not.toBeNull());
    (document.activeElement as HTMLElement | null)?.blur();

    await userEvent.keyboard("{Control>}{Alt>}c{/Alt}{/Control}");
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "A delegated task or a subagent cannot have child sessions",
          description: "Start an ordinary thread instead, without a parent.",
        }),
      ),
    );
    expect(handleNewThread).not.toHaveBeenCalled();
  });

  it("starts a child session as deep as the thread's own machine allows", async () => {
    // Five levels deep already, past the default limit; the thread's machine allows ten.
    const chain = [1, 2, 3, 4, 5, 6].map((index) =>
      thread(index, `Level ${index}`, index === 1 ? {} : { tags: [`parent:thread-${index - 1}`] }),
    );
    const { stack, handleNewThread } = setup({ threads: chain, layout: [], routeThread: 6 });
    using _stack = stack;
    vi.mocked(readThreadShell).mockImplementation(
      (ref) => chain.find((shell) => shell.id === ref.threadId) ?? null,
    );
    stack.defer(() => vi.mocked(readThreadShell).mockReset());
    const settingsOf = serverEnvironment.settingsValueAtom;
    const deeper = Atom.make({ ...DEFAULT_SERVER_SETTINGS, childSessionMaxDepth: 10 });
    using _settings = vi
      .spyOn(serverEnvironment, "settingsValueAtom")
      .mockImplementation((environmentId) =>
        environmentId === ENV ? deeper : settingsOf(environmentId),
      );
    await using screen = await renderSidebar();
    await vi.waitFor(() => expect(screen.container.querySelector("[aria-current]")).not.toBeNull());
    (document.activeElement as HTMLElement | null)?.blur();

    await userEvent.keyboard("{Control>}{Alt>}c{/Alt}{/Control}");
    await vi.waitFor(() => expect(handleNewThread).toHaveBeenCalledOnce());
    expect(handleNewThread.mock.lastCall![1]).toMatchObject({ tags: ["parent:thread-6"] });
  });

  it("jumps with Ctrl+1 to the first row a counter's filter shows, also from a folded folder", async () => {
    const { stack } = setup({ threads: THREADS, layout: [], routeThread: 6 });
    using _stack = stack;
    useUiStateStore.setState({ projectExpandedById: { "ufolder:Customers": false } });
    await using screen = await renderSidebar();
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Needs you · 1 thread")).toBeInTheDocument();

    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/thread-4"));
  });

  it("draws no group heading under a counter's filter when none of its threads is shown", async () => {
    const grouped = (index: number) =>
      ({
        ...thread(index, `Grouped ${index}`, { tags: ["in:Team"], pinned: true }),
        group: { id: "g1", name: "Batch" },
      }) as never;
    const { stack } = setup({
      threads: [...THREADS, grouped(7), grouped(8)],
      layout: [],
      routeThread: 6,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await expect.element(screen.getByText("Batch")).toBeInTheDocument();
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Needs you · 1 thread")).toBeInTheDocument();

    await expect.element(screen.getByText("Batch")).not.toBeInTheDocument();
  });

  it("filters the tree by a counter, keeps answered rows, and shows all again on Esc", async () => {
    const { stack } = setup({ threads: THREADS, layout: [], routeThread: 1 });
    using _stack = stack;
    await using screen = await renderSidebar();
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    // The shift guard drops pointer presses on controls that just appeared; keys pass.
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Needs you · 1 thread")).toBeInTheDocument();
    // The same tree: the row sits under its folder heading, and nothing else is listed.
    expect(treeRows(screen.container)).toEqual([
      "ufolder:Customers <null>",
      "ufolder:Customers/Brummer <ufolder:Customers>",
      "local:thread-4 <ufolder:Customers/Brummer>",
    ]);
    // Answered: no longer needs you, but the row stays until the filter ends.
    vi.mocked(useQuietThreadShells).mockReturnValue(
      THREADS.map((entry) =>
        entry.id === ThreadId.make("thread-4") ? { ...entry, hasPendingApprovals: false } : entry,
      ),
    );
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Brummer update")).toBeInTheDocument();
    await expect.element(screen.getByText("Needs you · 1 thread")).toBeInTheDocument();
    await vi.waitFor(() => expect(treeRows(screen.container)).toHaveLength(3));
    counter.element().focus();
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByText("Daily plan")).toBeInTheDocument();
    expect(treeRows(screen.container).length).toBeGreaterThan(3);
  });

  it("drops a filtered row that gets settled, with no Settled rows or Show more under the filter", async () => {
    // More settled threads than the section first shows, so it has Show more before the filter.
    const threads = [
      ...THREADS,
      thread(7, "Old settled", { settled: true }),
      ...Array.from({ length: 11 }, (_, index) =>
        thread(40 + index, `Older settled ${index}`, { settled: true }),
      ),
    ];
    const { stack } = setup({ threads, layout: [], routeThread: 1 });
    using _stack = stack;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[ENV, { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig]]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    await using screen = await renderSidebar();
    await act(() =>
      document.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]')!.click(),
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-sidebar-row="settled:more"]')).not.toBeNull(),
    );
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Needs you · 1 thread")).toBeInTheDocument();

    vi.mocked(useQuietThreadShells).mockReturnValue(
      threads.map((entry) =>
        entry.id === ThreadId.make("thread-4")
          ? thread(4, "Brummer update", { tags: ["in:Customers/Brummer"], settled: true })
          : entry,
      ),
    );
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Brummer update")).not.toBeInTheDocument();
    expect(screen.container.querySelector('[data-sidebar-row="local:thread-7"]')).toBeNull();
    expect(screen.container.querySelector('[data-sidebar-row="settled:more"]')).toBeNull();
  });

  it("selects a range over the rows a counter's filter shows, not the ones it hides", async () => {
    const { stack, show } = setup({
      threads: [
        ...THREADS,
        thread(9, "Team approval", { tags: ["in:Team"], hasPendingApprovals: true }),
      ],
      layout: [],
      routeThread: 6,
    });
    using _stack = stack;
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    // A folded folder: the filter still draws its matching row.
    useUiStateStore.setState({ projectExpandedById: { "ufolder:Team": false } });
    await using screen = await renderSidebar();
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Needs you · 2 threads")).toBeInTheDocument();
    await userEvent.click(screen.getByText("Brummer update"), { modifiers: ["Control"] });
    await userEvent.click(screen.getByText("Team approval"), { modifiers: ["Shift"] });
    await vi.waitFor(() =>
      expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual([
        "local:thread-4",
        "local:thread-9",
      ]),
    );
    // The selection menu acts on both, the one in the folded folder too.
    await userEvent.click(screen.getByText("Team approval"), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalled());
    expect(JSON.stringify(show.mock.calls.at(-1)?.[0])).toContain("Settle (2)");
  });

  it("offers no Snooze on a delegated task, which follows the thread it works for", async () => {
    const { stack, show } = setup({
      threads: [
        thread(7, "Lead", { tags: ["in:Team"] }),
        thread(8, "Worker", { tags: ["in:Team"], childOf: { parent: 7, by: "mcp" }, live: true }),
      ],
      layout: [],
      routeThread: 7,
    });
    using _stack = stack;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          ENV,
          {
            scratchWorkspaceRoot: null,
            environment: { capabilities: {} },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    await using screen = await renderSidebar();
    const menuOf = async (title: string) => {
      show.mockClear();
      await userEvent.click(screen.getByText(title, { exact: true }), { button: "right" });
      await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
      return JSON.stringify(show.mock.calls[0]![0]);
    };
    expect(await menuOf("Lead")).toContain('"id":"snooze"');
    expect(await menuOf("Worker")).not.toContain('"id":"snooze"');

    // Nor on a selection that holds one.
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    await userEvent.click(screen.getByText("Lead", { exact: true }), { modifiers: ["Control"] });
    await userEvent.click(screen.getByText("Worker", { exact: true }), { modifiers: ["Control"] });
    await vi.waitFor(() =>
      expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(2),
    );
    const selection = await menuOf("Worker");
    expect(selection).toContain("(2)");
    expect(selection).not.toContain('"id":"snooze"');
  });

  it("acts on a delegated child a counter's filter draws in a folded folder", async () => {
    const { stack, show } = setup({
      threads: [
        ...THREADS,
        thread(7, "Lead", { tags: ["in:Team"], childAsks: true }),
        thread(8, "Worker", {
          tags: ["in:Team"],
          childOf: { parent: 7, by: "mcp" },
          live: true,
          hasPendingApprovals: true,
        }),
      ],
      layout: [],
      routeThread: 6,
    });
    using _stack = stack;
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    useUiStateStore.setState({ projectExpandedById: { "ufolder:Team": false } });
    await using screen = await renderSidebar();
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    // The worker's question counts once, at the worker, not again at its lead.
    await expect.element(screen.getByText("Needs you · 2 threads")).toBeInTheDocument();
    await userEvent.click(screen.getByText("Brummer update"), { modifiers: ["Control"] });
    await userEvent.click(screen.getByText("Worker"), { modifiers: ["Shift"] });
    await vi.waitFor(() =>
      expect(useThreadSelectionStore.getState().selectedThreadKeys).toContain("local:thread-8"),
    );
    const selected = useThreadSelectionStore.getState().selectedThreadKeys.size;
    await userEvent.click(screen.getByText("Worker"), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalled());
    expect(JSON.stringify(show.mock.calls.at(-1)?.[0])).toContain(`Delete (${selected})`);
  });

  it("opens a delegated child's own menu where a counter's filter draws it in a folded folder", async () => {
    const { stack, show } = setup({
      threads: [
        ...THREADS,
        thread(7, "Lead", { tags: ["in:Team"], childAsks: true }),
        thread(8, "Worker", {
          tags: ["in:Team"],
          childOf: { parent: 7, by: "mcp" },
          live: true,
          hasPendingApprovals: true,
        }),
      ],
      layout: [],
      routeThread: 6,
    });
    using _stack = stack;
    useUiStateStore.setState({ projectExpandedById: { "ufolder:Team": false } });
    await using screen = await renderSidebar();
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Worker")).toBeInTheDocument();
    await userEvent.click(screen.getByText("Worker"), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
    expect(JSON.stringify(show.mock.lastCall?.[0])).not.toContain("Delete (");
  });

  it("moves the focused row with Alt+M where a counter's filter draws it in a folded folder", async () => {
    const { stack, show } = setup({
      threads: [...THREADS, thread(9, "Asker", { tags: ["in:Team"], hasPendingApprovals: true })],
      layout: [],
      routeThread: 6,
    });
    using _stack = stack;
    useUiStateStore.setState({ projectExpandedById: { "ufolder:Team": false } });
    await using screen = await renderSidebar();
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    const row = screen.getByText("Asker");
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Alt>}m{/Alt}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
    const items = show.mock.lastCall![0] as Array<{ id: string; checked?: boolean }>;
    expect(items.find((item) => item.checked)?.id).toBe("move-to-folder:path:Team");
  });

  it("lets a selection with a filed thread go back to no folder, from its menu and Alt+M", async () => {
    const { stack, show } = setup({ threads: THREADS, layout: [], routeThread: 2 });
    using _stack = stack;
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    await using screen = await renderSidebar();
    await userEvent.click(screen.getByText("Unfiled question"), { modifiers: ["Control"] });
    await userEvent.click(screen.getByText("Daily plan"), { modifiers: ["Control"] });
    await vi.waitFor(() =>
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual(
        expect.arrayContaining(["local:thread-1", "local:thread-6"]),
      ),
    );
    await userEvent.click(screen.getByText("Unfiled question"), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
    type Item = { id: string; checked?: boolean; disabled?: boolean; children?: Item[] };
    const moveItems = (show.mock.lastCall![0] as Item[]).find(
      (item) => item.id === "move-to-folder",
    )!.children!;
    expect(moveItems.find((item) => item.id === "move-to-folder:none")?.disabled).toBe(false);
    // Two folders: neither is ticked.
    expect(moveItems.some((item) => item.checked)).toBe(false);

    screen
      .getByText("Unfiled question")
      .element()
      .closest<HTMLElement>("[data-sidebar-row]")!
      .focus();
    await userEvent.keyboard("{Alt>}m{/Alt}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    const altItems = show.mock.lastCall![0] as Item[];
    expect(altItems.find((item) => item.id === "move-to-folder:none")?.disabled).toBe(false);
  });

  it("acts only on selected rows still drawn after their folder folds", async () => {
    const { stack, show } = setup({ threads: THREADS, layout: [], routeThread: 6 });
    using _stack = stack;
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    await using screen = await renderSidebar();
    await userEvent.click(screen.getByText("Daily plan"), { modifiers: ["Control"] });
    await userEvent.click(screen.getByText("Brummer camera", { exact: true }), {
      modifiers: ["Control"],
    });
    await vi.waitFor(() =>
      expect(useThreadSelectionStore.getState().selectedThreadKeys).toContain("local:thread-3"),
    );
    const selected = useThreadSelectionStore.getState().selectedThreadKeys;
    expect(selected).toContain("local:thread-1");
    useUiStateStore.setState({ projectExpandedById: { "ufolder:Team": false } });
    await vi.waitFor(() => expect(screen.getByText("Daily plan").query()).toBeNull());
    await userEvent.click(screen.getByText("Brummer camera", { exact: true }), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalled());
    // The folded folder hides one of them: the menu leaves it out.
    expect(JSON.stringify(show.mock.calls.at(-1)?.[0])).toContain(`Delete (${selected.size - 1})`);
  });

  it("acts only on selected rows a counter's filter shows", async () => {
    const { stack, show } = setup({ threads: THREADS, layout: [], routeThread: 6 });
    using _stack = stack;
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    await using screen = await renderSidebar();
    await userEvent.click(screen.getByText("Daily plan"), { modifiers: ["Control"] });
    await userEvent.click(screen.getByText("Brummer update"), { modifiers: ["Control"] });
    await vi.waitFor(() =>
      expect(useThreadSelectionStore.getState().selectedThreadKeys).toContain("local:thread-4"),
    );
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toContain("local:thread-1");
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Needs you · 1 thread")).toBeInTheDocument();
    await userEvent.click(screen.getByText("Brummer update"), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalled());
    // The filter hides the other selected rows: the menu leaves them out.
    expect(JSON.stringify(show.mock.calls.at(-1)?.[0])).toContain("Delete (1)");
  });

  it("moves only the selected rows still drawn with Alt+M", async () => {
    const { stack, show, moveThreadToFolder } = setup({
      threads: THREADS,
      layout: [],
      routeThread: 6,
    });
    using _stack = stack;
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    await using screen = await renderSidebar();
    await userEvent.click(screen.getByText("Daily plan"), { modifiers: ["Control"] });
    await userEvent.click(screen.getByText("Brummer update"), { modifiers: ["Control"] });
    await vi.waitFor(() =>
      expect(useThreadSelectionStore.getState().selectedThreadKeys).toContain("local:thread-4"),
    );
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toContain("local:thread-1");
    useUiStateStore.setState({ projectExpandedById: { "ufolder:Team": false } });
    await vi.waitFor(() => expect(screen.getByText("Daily plan").query()).toBeNull());
    screen
      .getByText("Brummer update")
      .element()
      .closest<HTMLElement>("[data-sidebar-row]")!
      .focus();
    show.mockResolvedValueOnce("move-to-folder:none");
    await userEvent.keyboard("{Alt>}m{/Alt}");
    await vi.waitFor(() => expect(moveThreadToFolder).toHaveBeenCalled());
    // The folded folder hides Daily plan: only what is drawn moves (the open thread joined the
    // selection with the first Ctrl-click).
    const moved = moveThreadToFolder.mock.calls.map(
      ([ref]) => (ref as { threadId: string }).threadId,
    );
    expect(moved).toContain("thread-4");
    expect(moved).not.toContain("thread-1");
  });

  it("draws an asking task and its whole chain from a folded project folder, before any folder of yours", async () => {
    const { stack } = setup({
      threads: [
        ...Array.from({ length: 12 }, (_, index) => thread(index + 1, `Plain ${index + 1}`)),
        thread(13, "Lead"),
        thread(14, "Middle", { childOf: { parent: 13, by: "mcp" }, live: true }),
        thread(15, "Inner", {
          childOf: { parent: 14, by: "mcp" },
          live: true,
          hasPendingApprovals: true,
        }),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    const folder = document.querySelector<HTMLElement>('[data-sidebar-row^="folder:"]')!;
    await act(() => folder.click());
    await expect.element(screen.getByText("Inner")).not.toBeInTheDocument();

    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");

    await expect.element(screen.getByText("Inner")).toBeInTheDocument();
    for (const title of ["Lead", "Middle"])
      await expect.element(screen.getByText(title, { exact: true })).toBeInTheDocument();
    expect(folder.getAttribute("aria-expanded")).toBe("true");
  });

  it("acts on the parents a counter's filter draws above an asking task in folded Unfiled", async () => {
    const { stack, show, handleNewThread } = setup({
      threads: [
        ...THREADS,
        thread(7, "Lead"),
        thread(8, "Middle", { childOf: { parent: 7, by: "mcp" }, live: true }),
        thread(9, "Inner", {
          childOf: { parent: 8, by: "mcp" },
          live: true,
          hasPendingApprovals: true,
        }),
      ],
      layout: [],
      routeThread: 6,
    });
    using _stack = stack;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          ENV,
          {
            scratchWorkspaceRoot: null,
            environment: { capabilities: {} },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    useUiStateStore.setState({ projectExpandedById: { "ufolder:/unfiled": false } });
    await using screen = await renderSidebar();
    const counter = screen.getByRole("button", { name: /^Needs you/ });
    counter.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Inner")).toBeInTheDocument();
    // Each opens its own menu: the lead's offers Snooze, the delegated middle's does not.
    for (const [title, snooze] of [
      ["Lead", true],
      ["Middle", false],
    ] as const) {
      await expect.element(screen.getByText(title, { exact: true })).toBeInTheDocument();
      show.mockClear();
      await userEvent.click(screen.getByText(title, { exact: true }), { button: "right" });
      await vi.waitFor(() => expect(show, `${title} opens its menu`).toHaveBeenCalledOnce());
      expect(JSON.stringify(show.mock.lastCall![0]).includes('"id":"snooze"'), title).toBe(snooze);
    }
    // Ctrl+Alt+C on the drawn lead starts a child session under it.
    screen
      .getByText("Lead", { exact: true })
      .element()
      .closest<HTMLElement>("[data-sidebar-row]")!
      .focus();
    await userEvent.keyboard("{Control>}{Alt>}c{/Alt}{/Control}");
    await vi.waitFor(() => expect(handleNewThread).toHaveBeenCalledOnce());
    expect(handleNewThread.mock.lastCall![1]).toMatchObject({ tags: ["parent:thread-7"] });
    // Selected, the lead still opens its own menu: the selection's menu lists only matches.
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    await userEvent.click(screen.getByText("Lead", { exact: true }), { modifiers: ["Control"] });
    await vi.waitFor(() =>
      expect(useThreadSelectionStore.getState().selectedThreadKeys).toContain("local:thread-7"),
    );
    show.mockClear();
    await userEvent.click(screen.getByText("Lead", { exact: true }), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
    expect(JSON.stringify(show.mock.lastCall![0])).toContain('"id":"snooze"');
  });

  it("counts a delegated child under a pinned parent through its parent", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"], pinned: true, childAsks: true }),
        thread(3, "Worker", {
          tags: ["in:Team"],
          childOf: { parent: 1, by: "mcp" },
          live: true,
          hasPendingApprovals: true,
        }),
        thread(5, "Daily plan", { tags: ["in:Team"] }),
      ],
      layout: [],
      routeThread: 5,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    // The pinned lead asks for its child, so the strip counts one row, the one it can show.
    await expect.element(screen.getByRole("button", { name: "Needs you1" })).toBeInTheDocument();
  });

  it("lists the threads used last under Recent, without the open one, with their folder", async () => {
    const used = (index: number, at: string | null) => ({
      ...THREADS[index - 1]!,
      latestUserMessageAt: at,
    });
    const { stack } = setup({
      threads: [
        used(1, "2026-11-19T13:00:00.000Z"),
        used(2, "2026-11-19T11:00:00.000Z"),
        used(3, "2026-11-19T12:00:00.000Z"),
        ...THREADS.slice(3),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    screen.getByRole("button", { name: "Recent threads" }).element().focus();
    await userEvent.keyboard("{Enter}");
    const results = screen.getByRole("listbox", { name: "Thread search results" });
    await expect.element(results).toBeInTheDocument();
    const titles = Array.from(results.element().querySelectorAll("li")).map(
      (row) => row.textContent,
    );
    expect(titles[0]).toContain("Brummer camera");
    expect(titles[0]).toContain("Customers / Brummer");
    expect(titles[1]).toContain("PuL incident");
    expect(titles.join("|")).not.toContain("Daily plan");
    screen.getByRole("button", { name: "Recent threads" }).element().focus();
    await userEvent.keyboard("{Escape}");
    await expect.element(results).not.toBeInTheDocument();
  });

  it("shows the strip only with folders or 13 threads, and only its counters above zero", async () => {
    const plain = (count: number, asking: boolean) =>
      Array.from({ length: count }, (_, index) =>
        thread(index + 1, `Plain ${index + 1}`, { hasPendingApprovals: asking && index === 0 }),
      );
    {
      const { stack } = setup({ threads: plain(12, true), layout: [], routeThread: 1 });
      using _stack = stack;
      await using screen = await renderSidebar();
      await expect.element(screen.getByText("Plain 12")).toBeInTheDocument();
      await expect.element(screen.getByTestId("sidebar-attention-strip")).not.toBeInTheDocument();
    }
    {
      const { stack } = setup({ threads: plain(13, true), layout: [], routeThread: 1 });
      using _stack = stack;
      await using screen = await renderSidebar();
      const strip = screen.getByTestId("sidebar-attention-strip");
      await expect.element(strip).toBeInTheDocument();
      expect(strip.element().querySelectorAll("button")).toHaveLength(1);
    }
    {
      // Nothing to count: no strip of zeros.
      const { stack } = setup({ threads: plain(13, false), layout: [], routeThread: 1 });
      using _stack = stack;
      await using screen = await renderSidebar();
      await expect.element(screen.getByText("Plain 13")).toBeInTheDocument();
      await expect.element(screen.getByTestId("sidebar-attention-strip")).not.toBeInTheDocument();
    }
  });

  it("starts a thread inside a folder from its heading, in the folder's project", async () => {
    const { stack, handleNewThread } = setup({
      threads: THREADS,
      layout: [{ path: "Team", project: PROJECT.id }],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    const plus = screen.getByRole("button", { name: "New thread in Team" });
    plus.element().focus();
    await userEvent.keyboard("{Enter}");
    expect(handleNewThread).toHaveBeenCalledExactlyOnceWith(
      { environmentId: ENV, projectId: PROJECT.id },
      { tags: ["in:Team"] },
    );
    expect(openCommandPalette).not.toHaveBeenCalled();
  });

  it("asks for the project of a new thread in a folder that names none", async () => {
    const { stack, handleNewThread } = setup({ threads: THREADS, layout: [], routeThread: 1 });
    using _stack = stack;
    await using screen = await renderSidebar();
    const plus = screen.getByRole("button", { name: "New thread in Customers / PuL" });
    plus.element().focus();
    await userEvent.keyboard("{Enter}");
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({
      open: "new-thread-in",
      tags: ["in:Customers/PuL"],
    });
    expect(handleNewThread).not.toHaveBeenCalled();
  });

  it("sets a folder's project from its menu, and a subfolder follows its top folder", async () => {
    const { stack, show, save } = setup({
      threads: THREADS,
      layout: [{ path: "Customers", project: PROJECT.id }],
      routeThread: 1,
    });
    using _stack = stack;
    await using _screen = await renderSidebar();
    type Item = { id: string; label: string; checked?: boolean; children?: ReadonlyArray<Item> };
    const projectChoices = (call: number) =>
      (show.mock.calls[call]![0] as ReadonlyArray<Item>)
        .find((item) => item.id.startsWith("project:"))
        ?.children?.map((item) => [item.id, item.label, item.checked]);

    show.mockResolvedValueOnce("project:");
    await userEvent.click(page.getByRole("button", { name: "Actions for Customers" }));
    expect(projectChoices(0)).toEqual([
      ["project:", "Ask each time", false],
      [`project:${PROJECT.id}`, PROJECT.title, true],
    ]);
    await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith([{ path: "Customers" }]));

    show.mockResolvedValueOnce(`project:${PROJECT.id}`);
    await userEvent.click(page.getByRole("button", { name: "Actions for PuL" }));
    expect(projectChoices(1)).toEqual([
      ["project:", "Same as Customers", true],
      [`project:${PROJECT.id}`, PROJECT.title, false],
    ]);
    await vi.waitFor(() =>
      expect(save).toHaveBeenLastCalledWith([
        { path: "Customers", project: PROJECT.id },
        { path: "Customers/PuL", project: PROJECT.id },
      ]),
    );
  });

  it("makes a folder inside a subfolder from its menu", async () => {
    const { stack, show, save } = setup({
      threads: THREADS,
      layout: [{ path: "Customers" }, { path: "Customers/PuL" }],
      routeThread: 1,
    });
    using _stack = stack;
    await using _screen = await renderSidebar();

    show.mockResolvedValueOnce("new-subfolder");
    await userEvent.click(page.getByRole("button", { name: "Actions for PuL" }));
    const name = page.getByRole("textbox", { name: "Folder name" });
    await expect.element(name).toBeVisible();
    await userEvent.fill(name, "Migration");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(save).toHaveBeenLastCalledWith(
        expect.arrayContaining([{ path: "Customers/PuL/Migration" }]),
      ),
    );
  });

  /** Stands in for the server's folder edit: renames on the given layout, or refuses. */
  const answerFolderEdits = (
    stack: DisposableStack,
    answer: (input: unknown) =>
      | ReadonlyArray<SidebarFolderEntry>
      | {
          readonly layout: ReadonlyArray<SidebarFolderEntry>;
          readonly removed: ReadonlyArray<SidebarFolderEntry>;
          readonly moved: ReadonlyArray<{ readonly threadId: string; readonly from: string }>;
        }
      | Error,
  ) => {
    const edits = vi.fn(async (request: { readonly input: unknown }) => {
      const result = answer(request.input);
      return result instanceof Error
        ? AsyncResult.failure(Cause.fail(result))
        : AsyncResult.success(Array.isArray(result) ? { layout: result, removed: [] } : result);
    });
    vi.mocked(useAtomCommand).mockImplementation(((
      command: unknown,
      ...rest: ReadonlyArray<never>
    ) =>
      command === serverEnvironment.editSidebarFolder
        ? edits
        : (realUseAtomCommand as (...args: ReadonlyArray<unknown>) => unknown)(
            command,
            ...rest,
          )) as typeof useAtomCommand);
    stack.defer(() => vi.mocked(useAtomCommand).mockImplementation(realUseAtomCommand));
    return edits;
  };
  const renameFolder = async (button: string, name: string) => {
    await userEvent.click(page.getByRole("button", { name: button }));
    const box = page.getByRole("textbox", { name: "Folder name" });
    await expect.element(box).toBeVisible();
    await userEvent.fill(box, name);
    await userEvent.keyboard("{Enter}");
  };

  it("renames a folder through the server, with its fold and the drafts in it", async () => {
    const { stack, show, save, moveThreadToFolder } = setup({
      threads: THREADS,
      layout: [{ path: "Customers" }, { path: "Customers/Brummer" }],
      routeThread: 1,
    });
    using _stack = stack;
    const edits = answerFolderEdits(stack, () => [
      { path: "Customers" },
      { path: "Customers/Brummer GmbH" },
    ]);
    const draftId = DraftId.make("draft-in-brummer");
    const projectRef = { environmentId: ENV, projectId: PROJECT.id };
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(projectRef, draftId, { tags: ["in:Customers/Brummer"] });
    stack.defer(() => useComposerDraftStore.getState().clearProjectDraftThreadId(projectRef));
    useUiStateStore.setState({ projectExpandedById: { "ufolder:Customers/Brummer": false } });
    await using _screen = await renderSidebar();

    show.mockResolvedValueOnce("rename");
    await renameFolder("Actions for Brummer", "Brummer GmbH");
    await vi.waitFor(() =>
      expect(useUiStateStore.getState().projectExpandedById).toEqual({
        "ufolder:Customers/Brummer": true,
        "ufolder:Customers/Brummer GmbH": false,
      }),
    );
    expect(edits.mock.calls.map(([request]) => request.input)).toEqual([
      { action: "rename", from: "Customers/Brummer", to: "Customers/Brummer GmbH" },
    ]);
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.tags).toEqual([
      "in:Customers/Brummer GmbH",
    ]);
    // The server moved the threads and saved the layout; the app repeats neither.
    expect(moveThreadToFolder).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("changes nothing and says why when the server refuses a rename", async () => {
    const { stack, show, save, moveThreadToFolder } = setup({
      threads: THREADS,
      layout: [{ path: "Team" }],
      routeThread: 2,
    });
    using _stack = stack;
    answerFolderEdits(stack, () => new Error("That would put a folder over the length limit."));
    await using _screen = await renderSidebar();
    using toast = vi.spyOn(toastManager, "add");

    show.mockResolvedValueOnce("rename");
    await renameFolder("Actions for Team", "Crew");
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Folder not changed",
          description: "That would put a folder over the length limit.",
        }),
      ),
    );
    expect(moveThreadToFolder).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("asks before a rename merges two folders", async () => {
    const { stack, show } = setup({
      threads: THREADS,
      layout: [
        { path: "Team", context: "Us." },
        { path: "Customers", context: "Them." },
      ],
      routeThread: 1,
    });
    using _stack = stack;
    const edits = answerFolderEdits(stack, () => [{ path: "Customers" }]);
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show },
      dialogs: { confirm },
    } as unknown as LocalApi);
    await using _screen = await renderSidebar();

    show.mockResolvedValue("rename");
    await renameFolder("Actions for Team", "customers");
    await vi.waitFor(() =>
      expect(confirm).toHaveBeenCalledWith(
        expect.stringContaining('Merge folder "Team" into "Customers"?'),
      ),
    );
    expect(edits).not.toHaveBeenCalled();
    await renameFolder("Actions for Team", "customers");
    await vi.waitFor(() => expect(edits).toHaveBeenCalledOnce());
  });

  it("moves a folder by its menu through the server, then puts it in its place", async () => {
    const { stack, show, save, moveThreadToFolder } = setup({
      threads: THREADS,
      layout: [{ path: "Team" }, { path: "Customers" }, { path: "Customers/PuL", icon: "flag" }],
      routeThread: 1,
    });
    using _stack = stack;
    // The answer holds what changed meanwhile, which the app's own copy does not have yet.
    const edits = answerFolderEdits(stack, () => [
      { path: "Team", sort: "title" },
      { path: "Customers" },
      { path: "PuL", icon: "flag" },
    ]);
    await using _screen = await renderSidebar();
    show.mockResolvedValueOnce("move-to-top");
    await userEvent.click(page.getByRole("button", { name: "Actions for PuL" }));
    await vi.waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith([
        { path: "Team", sort: "title" },
        { path: "Customers" },
        { path: "PuL", icon: "flag" },
      ]),
    );
    expect(edits.mock.calls[0]![0].input).toEqual({
      action: "rename",
      from: "Customers/PuL",
      to: "PuL",
    });
    expect(moveThreadToFolder).not.toHaveBeenCalled();
  });

  it("offers a folder below a subfolder the moves that stay within four levels", async () => {
    const { stack, show } = setup({
      threads: THREADS,
      layout: [
        { path: "Customers" },
        { path: "Customers/PuL" },
        { path: "Customers/PuL/Logs" },
        { path: "Customers/PuL/Plans" },
      ],
      routeThread: 1,
    });
    using _stack = stack;
    await using _screen = await renderSidebar();
    await userEvent.click(page.getByRole("button", { name: /^Actions for Logs/ }));
    const items = show.mock.calls.at(-1)![0] as ReadonlyArray<{
      id: string;
      disabled?: boolean;
      children?: ReadonlyArray<{ label: string }>;
    }>;
    const item = (id: string) => items.find((entry) => entry.id === id);
    expect(item("move-up")?.disabled).toBe(true);
    expect(item("move-down")?.disabled).toBe(true);
    const targets = item("move-to")?.children?.map((child) => child.label);
    expect(targets).toContain("Customers / PuL / Plans");
    expect(targets).toContain("Customers");
    expect(targets).not.toContain("Customers / PuL");
    expect(targets?.at(-1)).toBe("Top level");
    expect(item("project:")?.children?.[0]?.label).toBe("Same as Customers / PuL");
  });

  it("does not save a context into a folder that went away under the dialog", async () => {
    const layout = [{ path: "Team" }, { path: "Notes" }];
    const { stack, show, save, edit } = setup({ threads: THREADS, layout, routeThread: 1 });
    using _stack = stack;
    await using screen = await renderSidebar();
    show.mockResolvedValueOnce("context");
    await userEvent.click(page.getByRole("button", { name: "Actions for Notes" }));
    const button = page.getByRole("button", { name: "Save" });
    await expect.element(button).toBeEnabled();
    vi.mocked(useSidebarFolderLayout).mockReturnValue({
      layout: [{ path: "Team" }],
      available: true,
      save,
      edit,
    });
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(button).toBeDisabled();
    await expect.element(page.getByText(/renamed or removed meanwhile/)).toBeInTheDocument();
  });

  it("counts a sub-session's question once and shows it on its parent's row too", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Sub", { tags: ["in:Team", "parent:thread-1"], hasPendingApprovals: true }),
        thread(3, "Task lead", { tags: ["in:Team"], childAsks: true }),
        thread(4, "Task", {
          tags: ["in:Team"],
          childOf: { parent: 3, by: "mcp" },
          live: true,
          hasPendingApprovals: true,
        }),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await expect.element(screen.getByRole("button", { name: "Needs you2" })).toBeInTheDocument();
    for (const name of [
      /^Lead, One of its sessions asks you/,
      /^Sub, Waits for your approval/,
      /^Task lead, One of its sessions asks you/,
    ]) {
      await expect.element(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("says a thread's own question first and a child session's approval as theirs", async () => {
    const { stack } = setup({
      threads: [
        { ...thread(1, "Lead", { tags: ["in:Team"] }), hasPendingUserInput: true },
        thread(2, "Sub", { tags: ["in:Team", "parent:thread-1"], hasPendingApprovals: true }),
      ],
      layout: [],
      routeThread: 2,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await expect
      .element(
        screen.getByRole("button", {
          name: /^Lead, Asks you a question, One of its sessions asks you/,
        }),
      )
      .toBeInTheDocument();
  });

  it("counts the question of a task's task once, at the one that asks", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"], childAsks: true }),
        thread(2, "Task", { childOf: { parent: 1, by: "mcp" }, live: true, childAsks: true }),
        thread(3, "Task below", {
          childOf: { parent: 2, by: "mcp" },
          live: true,
          hasPendingApprovals: true,
        }),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await expect.element(screen.getByText("Task below")).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Needs you1" })).toBeInTheDocument();
  });

  it("says whose child a session is in its name, not beside its title", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Away child", { tags: ["in:Tasks", "parent:thread-1"] }),
        thread(3, "Near child", { tags: ["in:Team", "parent:thread-1"] }),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    const row = (index: number) =>
      screen.container.querySelector(`[data-thread-item="local:thread-${index}"]`)!.textContent;
    await expect.element(screen.getByText("Away child")).toBeInTheDocument();
    // Filed apart or drawn under its parent, the row is its title; its card and name say whose.
    expect(row(2)).not.toContain("from Lead");
    await expect
      .element(screen.getByRole("button", { name: /^Away child, Child of “Lead”/ }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /^Near child, Child of “Lead”/ }))
      .toBeInTheDocument();
  });

  it("moves a settled child to the Settled section, saying whose it is", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Done child", { tags: ["parent:thread-1"], settled: true }),
        thread(3, "Live child", { tags: ["parent:thread-1"] }),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[ENV, { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig]]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    await using screen = await renderSidebar();
    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-thread-item="local:thread-${index}"]`);
    await vi.waitFor(() =>
      expect(treeRows(screen.container)).toContain("local:thread-3 <local:thread-1>"),
    );
    expect(row(2)).toBeNull();
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    await vi.waitFor(() =>
      expect(treeRows(screen.container)).toContain("local:thread-2 <shelf:settled>"),
    );
    await expect
      .element(screen.getByRole("button", { name: /^Done child, Child of “Lead”/ }))
      .toBeInTheDocument();
  });

  it("moves a child with what is below it, and keeps it with its parent otherwise", async () => {
    const { stack, show, moveThreadToFolder } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Sub", { tags: ["in:Team", "parent:thread-1"] }),
        thread(3, "Below", { tags: ["in:Team", "parent:thread-2"] }),
        thread(4, "Plan", { tags: ["in:Tasks"] }),
      ],
      layout: [],
      routeThread: 2,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await expect.element(screen.getByText("Below", { exact: true })).toBeInTheDocument();
    using toast = vi.spyOn(toastManager, "add");
    show.mockResolvedValueOnce("move-to-folder:path:Tasks");
    await userEvent.keyboard("{Alt>}m{/Alt}");
    await vi.waitFor(() => expect(moveThreadToFolder).toHaveBeenCalledTimes(2));
    expect(moveThreadToFolder.mock.calls.map(([ref, folder]) => [ref.threadId, folder])).toEqual([
      ["thread-2", "Tasks"],
      ["thread-3", "Tasks"],
    ]);
    moveThreadToFolder.mockClear();
    show.mockResolvedValueOnce("move-to-folder:none");
    await userEvent.keyboard("{Alt>}m{/Alt}");
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "A child session stays with its parent" }),
      ),
    );
    expect(moveThreadToFolder).not.toHaveBeenCalled();
  });

  it("removes a folder through the server and takes it back with Undo", async () => {
    const { stack, show, save, moveThreadToFolder } = setup({
      threads: THREADS,
      layout: [{ path: "Team", context: "Us." }],
      routeThread: 2,
    });
    using _stack = stack;
    answerFolderEdits(stack, () => ({
      layout: [],
      removed: [{ path: "Team", context: "Us." }],
      moved: [{ threadId: "thread-1", from: "Team" }],
    }));
    const confirm = vi.fn().mockResolvedValue(true);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show },
      dialogs: { confirm },
    } as unknown as LocalApi);
    await using _screen = await renderSidebar();
    using toast = vi.spyOn(toastManager, "add");

    show.mockResolvedValueOnce("remove");
    await userEvent.click(page.getByRole("button", { name: "Actions for Team" }));
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Removed folder "Team"' }),
      ),
    );
    const undo = toast.mock.calls.at(-1)![0].actionProps as { onClick: () => void };
    undo.onClick();
    await vi.waitFor(() => expect(moveThreadToFolder).toHaveBeenCalledOnce());
    expect(moveThreadToFolder).toHaveBeenCalledWith(
      { environmentId: ENV, threadId: "thread-1" },
      "Team",
      { undoable: false },
    );
    expect(save).toHaveBeenCalledWith([{ path: "Team", context: "Us." }]);
  });

  /** Answers the delete dialog's preview with `answer`, as a server with that query would. */
  function mockDeletionPreview(
    stack: DisposableStack,
    answer: AsyncResult.AsyncResult<unknown, unknown>,
  ) {
    const preview = vi.fn(async () => answer);
    vi.mocked(useAtomQueryRunner).mockImplementation(((
      family: unknown,
      ...rest: ReadonlyArray<never>
    ) =>
      family === orchestrationEnvironment.threadDeletionPreview
        ? preview
        : (realUseAtomQueryRunner as (...args: ReadonlyArray<unknown>) => unknown)(
            family,
            ...rest,
          )) as typeof useAtomQueryRunner);
    stack.defer(() => vi.mocked(useAtomQueryRunner).mockImplementation(realUseAtomQueryRunner));
    return preview;
  }

  /**
   * A server the user may change threads on, whether it previews deletions and refuses a busy
   * archive, and the shells this device knows.
   */
  function mockServer(
    stack: DisposableStack,
    server: { readonly guards: boolean; readonly threads: ReadonlyArray<EnvironmentThreadShell> },
  ) {
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(readEnvironmentPreviewsThreadDeletion).mockReturnValue(server.guards);
    vi.mocked(readEnvironmentRefusesBusyArchive).mockReturnValue(server.guards);
    vi.mocked(readThreadShells).mockReturnValue(server.threads);
    stack.defer(() => {
      vi.mocked(readEnvironmentPreviewsThreadDeletion).mockRestore();
      vi.mocked(readEnvironmentRefusesBusyArchive).mockRestore();
      vi.mocked(readThreadShells).mockRestore();
      vi.mocked(useEnvironmentScope).mockRestore();
      vi.mocked(readEnvironmentScope).mockRestore();
    });
  }

  const deleteParent = async (show: Mock) => {
    const confirm = vi.fn().mockResolvedValue(false);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show },
      dialogs: { confirm },
    } as unknown as LocalApi);
    await using screen = await renderSidebar();
    show.mockResolvedValueOnce("delete");
    await userEvent.click(screen.getByText("Parent", { exact: true }), { button: "right" });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    return confirm.mock.calls[0]![0] as string;
  };

  const PARENT_AND_CHILD = [
    thread(1, "Parent", { tags: ["in:Team"] }),
    thread(2, "Child session", { tags: ["parent:thread-1"] }),
  ];

  it("says in the delete dialog what the server deletes with a thread and what stays", async () => {
    const { stack, show } = setup({
      threads: PARENT_AND_CHILD,
      layout: [{ path: "Team" }],
      routeThread: 1,
    });
    using _stack = stack;
    mockServer(stack, { guards: true, threads: PARENT_AND_CHILD });
    const preview = mockDeletionPreview(
      stack,
      AsyncResult.success({ subagents: 2, sideChats: 1, working: 1, childSessions: 1, forks: 1 }),
    );

    expect(await deleteParent(show)).toBe(
      [
        'Delete thread "Parent"?',
        "This permanently clears conversation history for this thread.",
        "This also clears the histories of 2 subagents.",
        "This also clears 1 side chat.",
        "1 deleted thread has unfinished work (running, queued or waiting for an answer); it stops.",
        "1 child session stays, as a thread of its own.",
        "1 fork stays, as a thread of its own.",
      ].join("\n"),
    );
    expect(preview).toHaveBeenCalledWith(
      { environmentId: ENV, input: { threadIds: ["thread-1"] } },
      { signal: expect.any(AbortSignal) },
    );
  });

  it("counts the child sessions it knows in the delete dialog of a server without the preview", async () => {
    const { stack, show } = setup({
      threads: PARENT_AND_CHILD,
      layout: [{ path: "Team" }],
      routeThread: 1,
    });
    using _stack = stack;
    mockServer(stack, { guards: false, threads: PARENT_AND_CHILD });
    const preview = mockDeletionPreview(stack, AsyncResult.failure(Cause.fail("unknown method")));

    expect(await deleteParent(show)).toBe(
      [
        'Delete thread "Parent"?',
        "This permanently clears conversation history for this thread.",
        "T3 Code could not check the full impact on local. This deletion may also clear subagent histories and side chats, and stop unfinished work.",
        "This device found 1 child session that will stay on local.",
      ].join("\n"),
    );
    expect(preview).not.toHaveBeenCalled();
  });

  it("says in the delete dialog when the server could not preview the deletion", async () => {
    const { stack, show } = setup({
      threads: PARENT_AND_CHILD,
      layout: [{ path: "Team" }],
      routeThread: 1,
    });
    using _stack = stack;
    mockServer(stack, { guards: true, threads: PARENT_AND_CHILD });
    mockDeletionPreview(stack, AsyncResult.failure(Cause.fail("offline")));

    expect(await deleteParent(show)).toBe(
      [
        'Delete thread "Parent"?',
        "This permanently clears conversation history for this thread.",
        "T3 Code could not check the full impact on local. This deletion may also clear subagent histories and side chats, and stop unfinished work.",
        "This device found 1 child session that will stay on local.",
      ].join("\n"),
    );
  });

  it("warns before archiving a parent whose child session works only where the server would archive it", async () => {
    const threads = [
      thread(1, "Parent", { tags: ["in:Team"] }),
      {
        ...thread(2, "Child session", { tags: ["parent:thread-1"] }),
        runtime: {
          status: "running",
          activeRunId: RunId.make("run-2"),
          providerInstanceId: "claudeAgent",
          providerName: null,
          lastError: null,
          updatedAt: "2026-11-20T10:00:00.000Z",
        },
      } as never,
    ];
    const { stack, show } = setup({ threads, layout: [{ path: "Team" }], routeThread: 1 });
    using _stack = stack;
    const archiveThread = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useThreadActions).mockImplementation(() => ({
      ...realUseThreadActions(),
      archiveThread,
    }));
    const confirm = vi.fn().mockResolvedValue(false);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show },
      dialogs: { confirm },
    } as unknown as LocalApi);
    mockServer(stack, { guards: false, threads });
    await using screen = await renderSidebar();

    for (const guards of [false, true]) {
      vi.mocked(readEnvironmentRefusesBusyArchive).mockReturnValue(guards);
      show.mockResolvedValueOnce("archive");
      await userEvent.click(screen.getByText("Parent", { exact: true }), { button: "right" });
      await vi.waitFor(() =>
        expect(confirm.mock.calls.length + archiveThread.mock.calls.length).toBe(guards ? 2 : 1),
      );
    }
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      [
        'Archive thread "Parent"?',
        "One of its child sessions is still working; its answer will not reach it.",
      ].join("\n"),
    );
    expect(archiveThread).toHaveBeenCalledOnce();
  });

  it("draws child sessions as a tree hanging from the titles, always open", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Check the logs", { tags: ["in:Team", "parent:thread-1"] }),
        thread(3, "Run the tests", { tags: ["in:Team", "parent:thread-2"] }),
        thread(4, "Draft the fix", { tags: ["in:Team", "parent:thread-1"] }),
      ],
      layout: [],
      routeThread: 1,
    });
    const TITLES: Record<number, string> = {
      1: "Lead",
      2: "Check the logs",
      3: "Run the tests",
      4: "Draft the fix",
    };
    using _stack = stack;
    // The real styles, so positions are what the app draws.
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    useUiStateStore.setState({ projectExpandedById: {} });
    await using screen = await renderSidebar();

    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${ENV}:thread-${index}"]`);
    await vi.waitFor(() => expect(row(4)).not.toBeNull());
    // Where a title's text starts and where its row's middle is.
    const titleOf = (index: number) =>
      [...row(index)!.querySelectorAll("span")]
        .find((span) => span.textContent === TITLES[index])!
        .getBoundingClientRect();
    const middleOf = (index: number) => {
      const bounds = row(index)!.getBoundingClientRect();
      return bounds.top + bounds.height / 2;
    };
    const linesOf = (index: number) =>
      row(index)!.closest("li")!.querySelector("[data-testid=sidebar-branch-lines]")!;
    // Each child's branch leaves its parent's line, 3px into the parent's title, and stops 3px
    // short of its own title at its middle; a list that runs on passes the rows between.
    const near = (actual: number, expected: number) =>
      expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
    const part = (index: number, kinds: string) =>
      linesOf(index).querySelector(kinds)!.getBoundingClientRect();
    for (const [child, parent] of [
      [2, 1],
      [3, 2],
      [4, 1],
    ] as const) {
      near(part(child, "[data-branch=corner], [data-branch=trunk]").left, titleOf(parent).left + 3);
      const branch = part(child, "[data-branch=corner], [data-branch=stub]");
      near(branch.right, titleOf(child).left - 3);
      near(branch.bottom, middleOf(child));
      // A child's title sits one step (12px) further in than its parent's.
      near(titleOf(child).left - titleOf(parent).left, 12);
    }
    // The lead's line starts under its title; the line of its list runs past its child's child.
    expect(part(1, "[data-branch=opens]").top).toBeGreaterThan(middleOf(1) + 5);
    near(part(3, "[data-branch=through]").left, titleOf(1).left + 3);
    expect(linesOf(3).children).toHaveLength(2);
    expect(linesOf(4).children).toHaveLength(1);

    // Nothing folds a tree: → and ← only move between a parent and its first child.
    expect(row(1)!.closest("li")!.querySelector("button[aria-expanded]")).toBeNull();
    row(1)!.focus();
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => expect(document.activeElement).toBe(row(2)));
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => expect(document.activeElement).toBe(row(1)));
    expect(row(4)).not.toBeNull();
  });

  it("starts a folder's contents under its name, a subfolder a chevron in, a child 12px in", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Lead child", { tags: ["in:Team", "parent:thread-1"] }),
        thread(3, "Ops work", { tags: ["in:Team/Ops"] }),
        thread(4, "Deep work", { tags: ["in:Team/Ops/Deep"] }),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    // The real styles, so positions are what the app draws.
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await using screen = await renderSidebar();
    // Where a piece of text starts on screen.
    const textX = (root: Element, text: string) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if (node.textContent?.trim() !== text) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect().left;
      }
      throw new Error(`no text ${text}`);
    };
    const folder = (path: string) =>
      screen.container.querySelector(`[data-sidebar-row="ufolder:${path}"]`)!;
    const session = (index: number) =>
      screen.container.querySelector(`[data-sidebar-row="${ENV}:thread-${index}"]`)!;
    await vi.waitFor(() => expect(session(4)).not.toBeNull());
    const near = (actual: number, expected: number) =>
      expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
    // The list's own edge: a heading's item spans it.
    const listLeft = () => folder("Team").closest("li")!.getBoundingClientRect().left;
    // Every distance is in rem, so a larger interface font keeps the layout.
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    for (const rootPx of [16, 20]) {
      root.style.fontSize = `${rootPx}px`;
      const scale = rootPx / 16;
      // A top folder's name: inset, chevron, gap, icon, gap.
      await vi.waitFor(() => near(textX(folder("Team"), "Team") - listLeft(), 50 * scale));
      const team = textX(folder("Team"), "Team");
      const ops = textX(folder("Team/Ops"), "Ops");
      const deep = textX(folder("Team/Ops/Deep"), "Deep");
      near(textX(session(1), "Lead"), team);
      near(textX(session(2), "Lead child"), team + 12 * scale);
      near(ops, team + 18 * scale);
      near(textX(session(3), "Ops work"), ops);
      near(deep, ops + 18 * scale);
      near(textX(session(4), "Deep work"), deep);
    }
  });

  it("lists a child session under its parent before its first message, one step in", async () => {
    const { stack } = setup({ threads: THREADS, layout: [], routeThread: 1 });
    using _stack = stack;
    const draftId = DraftId.make("draft-child-of-pul");
    const projectRef = { environmentId: ENV, projectId: PROJECT.id };
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
      tags: ["parent:thread-2", "in:Customers/PuL"],
    });
    useComposerDraftStore.getState().setPrompt(draftId, "Check the camera logs.");
    stack.defer(() => useComposerDraftStore.getState().clearProjectDraftThreadId(projectRef));
    // The real styles, so the indents are what the app draws.
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await using screen = await renderSidebar();

    const draftRow = screen.getByTestId("sidebar-child-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    const parentRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${ENV}:thread-2"]`,
    )!;
    // Right after its parent, and not again among the drafts at the top.
    expect(parentRow.closest("li")!.nextElementSibling).toBe(draftRow.element());
    expect(screen.container.querySelector('[data-testid="sidebar-draft-row"]')).toBeNull();
    const inset = (element: Element) =>
      Number.parseFloat(getComputedStyle(element).paddingInlineStart);
    const fontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    expect(inset(draftRow.element().querySelector("[role=button]")!) - inset(parentRow)).toBe(
      0.75 * fontSize,
    );
    // → and ← move between the parent and its draft, as with any first child.
    parentRow.focus();
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(draftRow.element().querySelector("[role=button]")),
    );
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => expect(document.activeElement).toBe(parentRow));
  });

  it("ends a folder row with its state, no time or ask word, and puts ⋯ on it on hover", async () => {
    const { stack } = setup({ threads: THREADS, layout: [], routeThread: 1 });
    using _stack = stack;
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await using screen = await renderSidebar();
    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${ENV}:thread-${index}"]`)!;
    await vi.waitFor(() => expect(row(4)).not.toBeNull());
    const state = (index: number) => row(index).querySelector("[data-testid=sidebar-row-state]")!;
    // Idle says nothing; waiting for approval is one mark, without the word.
    expect(state(1).querySelector("svg")).toBeNull();
    expect(state(4).querySelector("svg")).not.toBeNull();
    expect(row(4).textContent).not.toContain("Approval");
    const item = row(4).closest("li")!;
    expect(item.querySelector('[aria-label="New child session"]')).toBeNull();
    expect(item.querySelector('[aria-label="Snooze thread"]')).toBeNull();
    // The menu button sits on the mark, centred on it, at the row's end.
    const center = (bounds: DOMRect) => bounds.left + bounds.width / 2;
    const menu = item.querySelector('[aria-label="Thread actions"]')!.getBoundingClientRect();
    const mark = state(4).getBoundingClientRect();
    expect(Math.abs(center(menu) - center(mark))).toBeLessThanOrEqual(1);
    expect(row(4).getBoundingClientRect().right - mark.right).toBeLessThanOrEqual(11);
  });

  it("takes a merge back with Undo, subfolders and the folder merged into as they were", async () => {
    // The saved layout as the merge left it: Team's subfolder now under Customers.
    const { stack, show, save } = setup({
      threads: THREADS,
      layout: [
        { path: "Customers", context: "Us." },
        { path: "Customers/Only", context: "Inner." },
      ],
      routeThread: 2,
    });
    using _stack = stack;
    answerFolderEdits(stack, () => ({
      layout: [
        { path: "Customers", context: "Us." },
        { path: "Customers/Only", context: "Inner." },
      ],
      removed: [
        { path: "Team", context: "Us." },
        { path: "Team/Only", context: "Inner." },
        { path: "Customers" },
      ],
      moved: [{ threadId: "thread-1", from: "Team" }],
    }));
    const confirm = vi.fn().mockResolvedValue(true);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show },
      dialogs: { confirm },
    } as unknown as LocalApi);
    await using _screen = await renderSidebar();
    using toast = vi.spyOn(toastManager, "add");

    show.mockResolvedValue("rename");
    await renameFolder("Actions for Team", "customers");
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Merged "Team" into "Customers"' }),
      ),
    );
    const undo = toast.mock.calls.at(-1)![0].actionProps as { onClick: () => void };
    undo.onClick();
    await vi.waitFor(() =>
      expect(save).toHaveBeenLastCalledWith([
        { path: "Customers" },
        { path: "Team", context: "Us." },
        { path: "Team/Only", context: "Inner." },
      ]),
    );
  });

  it("edits a folder's context from its menu and revokes agents' standing permission", async () => {
    const { stack, show, save } = setup({
      threads: THREADS,
      layout: [
        { path: "Customers", context: "Customer sites." },
        { path: "Customers/PuL", agentContextEdits: "allowed" },
      ],
      routeThread: 1,
    });
    using _stack = stack;
    await using _screen = await renderSidebar();

    show.mockResolvedValueOnce("context");
    await userEvent.click(page.getByRole("button", { name: "Actions for PuL" }));
    await vi.waitFor(() =>
      expect(document.querySelector("[role=dialog]")?.textContent).toContain("Customer sites."),
    );
    await userEvent.fill(page.getByRole("textbox", { name: "Folder context" }), "Site PuL.");
    // The harness leaves the dialog library's inert layer over the popup; the live run clicks it.
    (page.getByRole("button", { name: "Save" }).element() as HTMLElement).click();
    await vi.waitFor(() =>
      expect(save).toHaveBeenLastCalledWith([
        { path: "Customers", context: "Customer sites." },
        { path: "Customers/PuL", agentContextEdits: "allowed", context: "Site PuL." },
      ]),
    );

    show.mockResolvedValueOnce("agent-context-off");
    await userEvent.click(page.getByRole("button", { name: "Actions for PuL" }));
    await vi.waitFor(() =>
      expect(save).toHaveBeenLastCalledWith([
        { path: "Customers", context: "Customer sites." },
        { path: "Customers/PuL" },
      ]),
    );
  });

  it("lists a delegated child under the thread that started it, but not a provider's own subagent", async () => {
    const { stack } = setup({
      threads: [
        ...THREADS,
        thread(7, "Worker", {
          tags: ["in:Customers/PuL"],
          childOf: { parent: 1, by: "mcp" },
          live: true,
        }),
        thread(8, "Explore", { tags: ["in:Team"], childOf: { parent: 1, by: "provider" } }),
      ],
      layout: [],
      routeThread: 2,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await vi.waitFor(() => {
      const rows = treeRows(screen.container);
      const parent = rows.indexOf("local:thread-1 <ufolder:Team>");
      expect(rows.slice(parent, parent + 2)).toEqual([
        "local:thread-1 <ufolder:Team>",
        "local:thread-7 <local:thread-1>",
      ]);
    });
    expect(screen.container.querySelector('[data-sidebar-row="local:thread-8"]')).toBeNull();
    // Nothing sits between a child's title and its state slot.
    const worker = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="local:thread-7"]',
    )!;
    const extraIcons = [...worker.querySelectorAll("svg")].filter(
      (icon) =>
        !icon.closest("[data-testid=sidebar-row-state]") && !icon.closest("[data-row-menu]"),
    );
    expect(extraIcons).toHaveLength(0);
  });

  it("draws a delegated child only under a parent its folder draws", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"], pinned: true }),
        thread(2, "Old lead", { tags: ["in:Team"], archived: true }),
        thread(3, "Worker", { tags: ["in:Team"], childOf: { parent: 1, by: "mcp" } }),
        thread(4, "Orphan", { tags: ["in:Team"], childOf: { parent: 2, by: "mcp" } }),
        thread(5, "Daily plan", { tags: ["in:Team"] }),
      ],
      layout: [],
      routeThread: 5,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await vi.waitFor(() =>
      expect(treeRows(screen.container)).toContain("local:thread-5 <ufolder:Team>"),
    );
    expect(screen.container.querySelector('[data-sidebar-row="local:thread-3"]')).toBeNull();
    expect(screen.container.querySelector('[data-sidebar-row="local:thread-4"]')).toBeNull();
    expect(page.getByRole("button", { name: "Settled", exact: true }).query()).toBeNull();
  });

  it("draws nothing as the state mark of an idle session", async () => {
    await using idle = await render(<SidebarStateMark cls="idle" />);
    expect(idle.container.querySelector("svg")).toBeNull();
    await using working = await render(<SidebarStateMark cls="working" />);
    expect(working.container.querySelector("svg")).not.toBeNull();
  });

  it("keeps an unread task under its parent and folds the read ones into a row that unfolds", async () => {
    // A task that finished at 10:00, seen before (unread) or after (read).
    const finished = (shell: EnvironmentThreadShell, seenAt: string): EnvironmentThreadShell => ({
      ...shell,
      latestRun: {
        runId: RunId.make(`run-${shell.id}`),
        status: "completed",
        requestedAt: "2026-11-20T09:30:00.000Z",
        startedAt: "2026-11-20T09:30:00.000Z",
        completedAt: "2026-11-20T10:00:00.000Z",
        assistantMessageId: null,
      },
      lastVisitedAt: seenAt,
    });
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        finished(
          thread(2, "Unread task", { tags: ["in:Team"], childOf: { parent: 1, by: "mcp" } }),
          "2026-11-20T09:45:00.000Z",
        ),
        finished(
          thread(3, "Read task", { tags: ["in:Team"], childOf: { parent: 1, by: "mcp" } }),
          "2026-11-20T11:00:00.000Z",
        ),
        thread(4, "Unfiled lead"),
        finished(
          thread(5, "Unfiled task", { childOf: { parent: 4, by: "mcp" } }),
          "2026-11-20T11:00:00.000Z",
        ),
        thread(6, "Quiet lead", { tags: ["in:Quiet"] }),
        finished(
          thread(7, "Quiet task", { tags: ["in:Quiet"], childOf: { parent: 6, by: "mcp" } }),
          "2026-11-20T11:00:00.000Z",
        ),
        finished(
          thread(8, "Second read task", { tags: ["in:Team"], childOf: { parent: 1, by: "mcp" } }),
          "2026-11-20T11:00:00.000Z",
        ),
      ],
      layout: [{ path: "Team" }, { path: "Quiet", hideSettled: true }],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    const row = (id: string) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${id}"]`);
    const focusedRow = () =>
      document.activeElement?.closest<HTMLElement>("[data-sidebar-row]")?.dataset.sidebarRow;
    await vi.waitFor(() => {
      const rows = treeRows(screen.container);
      const parent = rows.indexOf("local:thread-1 <ufolder:Team>");
      expect(rows.slice(parent, parent + 3)).toEqual([
        "local:thread-1 <ufolder:Team>",
        "local:thread-2 <local:thread-1>",
        "finished:local:thread-1 <local:thread-1>",
      ]);
    });
    // Unread, it stays a row and says so; read ones fold into one muted row, counted nowhere.
    expect(
      row("local:thread-2")!.querySelector("[data-testid=sidebar-row-state] svg"),
    ).not.toBeNull();
    const fold = row("finished:local:thread-1")!;
    expect(fold.textContent).toBe("2 finished");
    expect(fold.className).toContain("text-sidebar-muted-foreground");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(row("local:thread-3")).toBeNull();
    await expect.element(page.getByRole("button", { name: /^Unread\s*1$/ })).toBeInTheDocument();
    // Never lost: the Settled section lists no tasks, so a parent anywhere keeps its row.
    expect(row("finished:local:thread-4")?.dataset.sidebarParent).toBe("local:thread-4");
    expect(row("finished:local:thread-6")?.dataset.sidebarParent).toBe("local:thread-6");

    // The arrow keys unfold it, go into it and back, and fold it again.
    fold.focus();
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => expect(fold.getAttribute("aria-expanded")).toBe("true"));
    expect(treeRows(screen.container)).toEqual(
      expect.arrayContaining([
        "local:thread-3 <finished:local:thread-1>",
        "local:thread-8 <finished:local:thread-1>",
      ]),
    );
    expect(row("local:thread-3")!.className).toContain("text-sidebar-muted-foreground");
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => expect(focusedRow()).toBe("local:thread-3"));
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => expect(focusedRow()).toBe("finished:local:thread-1"));
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => expect(row("local:thread-3")).toBeNull());
    expect(fold.getAttribute("aria-expanded")).toBe("false");
  });

  it("lists a settled parent in the Settled section and leaves its unread task to its Subagents tab, uncounted", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Old lead", { tags: ["in:Team"], settled: true }),
        {
          ...thread(2, "Unread task", { tags: ["in:Team"], childOf: { parent: 1, by: "mcp" } }),
          latestRun: {
            runId: RunId.make("run-thread-2"),
            status: "completed",
            requestedAt: "2026-11-20T09:30:00.000Z",
            startedAt: "2026-11-20T09:30:00.000Z",
            completedAt: "2026-11-20T10:00:00.000Z",
            assistantMessageId: null,
          },
          lastVisitedAt: "2026-11-20T09:45:00.000Z",
        },
        thread(3, "Daily plan", { tags: ["in:Team"] }),
      ],
      layout: [],
      routeThread: 3,
    });
    using _stack = stack;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[ENV, { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig]]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    await using screen = await renderSidebar();
    await vi.waitFor(() =>
      expect(treeRows(screen.container)).toContain("local:thread-3 <ufolder:Team>"),
    );
    // Neither is drawn in the folder, and the unread task is not counted.
    expect(treeRows(screen.container)).not.toContain("local:thread-1 <ufolder:Team>");
    expect(screen.container.querySelector('[data-sidebar-row="local:thread-2"]')).toBeNull();
    expect(page.getByRole("button", { name: /^Unread/ }).query()).toBeNull();
    // The parent is listed at the bottom; its tasks are in its Subagents tab.
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    await vi.waitFor(() =>
      expect(treeRows(screen.container)).toContain("local:thread-1 <shelf:settled>"),
    );
  });

  it("marks a settled parent's row as open while its task, drawn nowhere, is open", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Old lead", { tags: ["in:Team"], settled: true }),
        {
          ...thread(2, "Finished task", { tags: ["in:Team"], childOf: { parent: 1, by: "mcp" } }),
          latestRun: {
            runId: RunId.make("run-thread-2"),
            status: "completed",
            requestedAt: "2026-11-20T09:30:00.000Z",
            startedAt: "2026-11-20T09:30:00.000Z",
            completedAt: "2026-11-20T10:00:00.000Z",
            assistantMessageId: null,
          },
          lastVisitedAt: "2026-11-20T11:00:00.000Z",
        },
        thread(3, "Daily plan", { tags: ["in:Team"] }),
      ],
      layout: [],
      // Opened from the parent's Subagents tab.
      routeThread: 2,
    });
    using _stack = stack;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[ENV, { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig]]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    await using screen = await renderSidebar();
    const shelf = await vi.waitFor(() =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]')!,
    );
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    await vi.waitFor(() => {
      const open = Array.from(screen.container.querySelectorAll("[aria-current]")).map(
        (row) => row.closest<HTMLElement>("[data-sidebar-row]")?.dataset.sidebarRow,
      );
      expect(open).toEqual(["local:thread-1"]);
    });
  });

  it("keeps the open delegated task under its parent after it is read", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        {
          ...thread(2, "Open task", { tags: ["in:Team"], childOf: { parent: 1, by: "mcp" } }),
          latestRun: {
            runId: RunId.make("run-thread-2"),
            status: "completed",
            requestedAt: "2026-11-20T09:30:00.000Z",
            startedAt: "2026-11-20T09:30:00.000Z",
            completedAt: "2026-11-20T10:00:00.000Z",
            assistantMessageId: null,
          },
          // Opening it marked it read.
          lastVisitedAt: "2026-11-20T11:00:00.000Z",
        },
      ],
      layout: [],
      routeThread: 2,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await vi.waitFor(() =>
      expect(treeRows(screen.container)).toContain("local:thread-2 <local:thread-1>"),
    );
  });

  it("keeps a read delegated task open as a tab in the right panel under its parent", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        {
          ...thread(2, "Open task", { tags: ["in:Team"], childOf: { parent: 1, by: "mcp" } }),
          latestRun: {
            runId: RunId.make("run-thread-2"),
            status: "completed",
            requestedAt: "2026-11-20T09:30:00.000Z",
            startedAt: "2026-11-20T09:30:00.000Z",
            completedAt: "2026-11-20T10:00:00.000Z",
            assistantMessageId: null,
          },
          // Viewing it in the panel marked it read.
          lastVisitedAt: "2026-11-20T11:00:00.000Z",
        },
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    const lead = scopeThreadRef(ENV, ThreadId.make("thread-1"));
    const panels = useRightPanelStore.getState().byThreadKey;
    stack.defer(() => useRightPanelStore.setState({ byThreadKey: panels }));
    useRightPanelStore.getState().openThread(lead, ThreadId.make("thread-2"));
    await using screen = await renderSidebar();
    await vi.waitFor(() =>
      expect(treeRows(screen.container)).toContain("local:thread-2 <local:thread-1>"),
    );
    // Its tab closed, it folds into the finished row.
    await act(() => useRightPanelStore.getState().closeSurface(lead, "thread:thread-2"));
    await vi.waitFor(() => {
      expect(treeRows(screen.container)).toContain("finished:local:thread-1 <local:thread-1>");
      expect(treeRows(screen.container)).not.toContain("local:thread-2 <local:thread-1>");
    });
  });

  it("marks an open delegated task as the open row, not its parent", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Running task", {
          tags: ["in:Team"],
          childOf: { parent: 1, by: "mcp" },
          live: true,
        }),
      ],
      layout: [],
      routeThread: 2,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    await vi.waitFor(() => {
      const open = Array.from(screen.container.querySelectorAll("[aria-current]")).map(
        (row) => row.closest<HTMLElement>("[data-sidebar-row]")?.dataset.sidebarRow,
      );
      expect(open).toEqual(["local:thread-2"]);
    });
  });

  it.each(["pinned", "snoozed"] as const)(
    "marks a %s parent as the open row while its task is open",
    async (place) => {
      const lead = thread(1, "Lead", { tags: ["in:Team"], pinned: place === "pinned" });
      const { stack } = setup({
        threads: [
          place === "snoozed"
            ? ({
                ...lead,
                snoozedUntil: "2099-01-01T08:00:00.000Z",
                snoozedAt: "2026-11-20T08:00:00.000Z",
              } as never)
            : lead,
          thread(2, "Running task", {
            tags: ["in:Team"],
            childOf: { parent: 1, by: "mcp" },
            live: true,
          }),
        ],
        layout: [],
        routeThread: 2,
      });
      using _stack = stack;
      // Snooze applies once the server's config has loaded.
      vi.mocked(useServerConfigs).mockReturnValue(
        new Map([[ENV, { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig]]),
      );
      stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
      await using screen = await renderSidebar();
      await vi.waitFor(() => {
        const open = Array.from(screen.container.querySelectorAll("[aria-current]")).map(
          (row) => row.closest<HTMLElement>("[data-sidebar-row]")?.dataset.sidebarRow,
        );
        expect(open).toEqual(["local:thread-1"]);
      });
    },
  );

  it("starts a parent's tree line in a project folder too", async () => {
    const { stack } = setup({
      threads: [thread(1, "Lead"), thread(2, "Child", { tags: ["parent:thread-1"] })],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${ENV}:thread-${index}"]`);
    await vi.waitFor(() => expect(row(2)).not.toBeNull());
    expect(row(1)!.closest("li")!.querySelector("[data-branch=opens]")).not.toBeNull();
  });

  it("draws no tree lines on a child kept alone under folded Unfiled", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Unfiled lead"),
        thread(2, "Unfiled child", { tags: ["parent:thread-1"] }),
        thread(3, "Second child", { tags: ["parent:thread-1"] }),
        // One filed thread, so the sidebar draws folders and Unfiled.
        thread(4, "Filed", { tags: ["in:Team"] }),
      ],
      layout: [],
      routeThread: 2,
    });
    using _stack = stack;
    await using screen = await renderSidebar();
    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${ENV}:thread-${index}"]`);
    await vi.waitFor(() => expect(row(3)).not.toBeNull());
    await userEvent.click(page.getByRole("button", { name: /^Unfiled/, expanded: true }));
    await vi.waitFor(() => expect(row(3)).toBeNull());
    expect(row(2)).not.toBeNull();
    expect(row(2)!.closest("li")!.querySelector("[data-testid=sidebar-branch-lines]")).toBeNull();
  });

  it("files a dragged row into the folder it is dropped on, and out again on Unfiled", async () => {
    const { stack, moveThreadToFolder } = setup({ threads: THREADS, layout: [], routeThread: 2 });
    using _stack = stack;
    // Rows drag only for a connected environment this client may change.
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([ENV]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[ENV, { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig]]),
    );
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useConnectedEnvironmentIds).mockRestore();
      vi.mocked(useServerConfigs).mockRestore();
      vi.mocked(useEnvironmentScope).mockRestore();
      vi.mocked(readEnvironmentScope).mockRestore();
    });
    await using screen = await renderSidebar();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    const drag = async (rowTitle: string, target: Element) => {
      const row = screen.getByText(rowTitle, { exact: true }).element();
      const from = row.getBoundingClientRect();
      const to = target.getBoundingClientRect();
      await act(() => {
        row.dispatchEvent(pointer("pointerdown", from.x + 20, from.y + 5));
        document.dispatchEvent(pointer("pointermove", from.x + 20, from.y + 20));
        document.dispatchEvent(pointer("pointermove", to.x + 30, to.y + to.height / 2));
        document.dispatchEvent(pointer("pointerup", to.x + 30, to.y + to.height / 2));
      });
    };
    await expect.element(screen.getByText("Unfiled question")).toBeInTheDocument();
    await drag("Unfiled question", page.getByRole("button", { name: /^Team/ }).element());
    expect(moveThreadToFolder).toHaveBeenCalledExactlyOnceWith(
      { environmentId: ENV, threadId: ThreadId.make("thread-6") },
      "Team",
    );
    moveThreadToFolder.mockClear();
    await drag(
      "Daily plan",
      page.getByRole("button", { name: /^Unfiled/, expanded: true }).element(),
    );
    expect(moveThreadToFolder).toHaveBeenCalledExactlyOnceWith(
      { environmentId: ENV, threadId: ThreadId.make("thread-1") },
      null,
    );
    moveThreadToFolder.mockClear();
    // Brummer sorts by state, so a drop on its own folder's row is refused with the reason.
    const row = screen.getByText("Brummer camera", { exact: true }).element();
    const target = screen.getByText("Brummer update", { exact: true }).element();
    const from = row.getBoundingClientRect();
    const to = target.getBoundingClientRect();
    await act(() => {
      row.dispatchEvent(pointer("pointerdown", from.x + 20, from.y + 5));
      document.dispatchEvent(pointer("pointermove", from.x + 20, from.y + 20));
      document.dispatchEvent(pointer("pointermove", to.x + 30, to.y + to.height / 2));
    });
    await expect
      .element(page.getByTestId("thread-drag-note"))
      .toHaveTextContent("Customers is sorted by state. Choose My order to arrange by hand");
    await act(() => {
      document.dispatchEvent(pointer("pointerup", to.x + 30, to.y + to.height / 2));
    });
    expect(moveThreadToFolder).not.toHaveBeenCalled();
  });

  it("drags only the selected rows still drawn, not one a folded folder hides", async () => {
    const { stack, moveThreadToFolder } = setup({ threads: THREADS, layout: [], routeThread: 2 });
    using _stack = stack;
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([ENV]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[ENV, { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig]]),
    );
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useConnectedEnvironmentIds).mockRestore();
      vi.mocked(useServerConfigs).mockRestore();
      vi.mocked(useEnvironmentScope).mockRestore();
      vi.mocked(readEnvironmentScope).mockRestore();
    });
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    await using screen = await renderSidebar();
    await expect.element(screen.getByText("Unfiled question")).toBeInTheDocument();
    await userEvent.click(screen.getByText("Daily plan"), { modifiers: ["Control"] });
    await userEvent.click(screen.getByText("Unfiled question"), { modifiers: ["Control"] });
    // Team folds, hiding its selected row.
    await userEvent.click(page.getByRole("button", { name: /^Team/, expanded: true }));
    await expect.element(screen.getByText("Daily plan", { exact: true })).not.toBeInTheDocument();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    const row = screen.getByText("Unfiled question", { exact: true }).element();
    const target = page.getByRole("button", { name: /^Customers/ }).element();
    const from = row.getBoundingClientRect();
    const to = target.getBoundingClientRect();
    await act(() => {
      row.dispatchEvent(pointer("pointerdown", from.x + 20, from.y + 5));
      document.dispatchEvent(pointer("pointermove", from.x + 20, from.y + 20));
      document.dispatchEvent(pointer("pointermove", to.x + 30, to.y + to.height / 2));
      document.dispatchEvent(pointer("pointerup", to.x + 30, to.y + to.height / 2));
    });

    // The open thread joined the selection with the first Ctrl-click; Daily plan is not drawn.
    expect(
      moveThreadToFolder.mock.calls.map(([ref, folder]) => `${ref.threadId} ${folder}`).toSorted(),
    ).toEqual(["thread-2 Customers", "thread-6 Customers"]);
  });

  it("keeps Unfiled as a drop target even when every thread is filed", async () => {
    const { stack } = setup({ threads: THREADS.slice(0, 5), layout: [], routeThread: 1 });
    using _stack = stack;
    await using screen = await renderSidebar();
    await expect.element(screen.getByText("Daily plan")).toBeInTheDocument();
    expect(treeRows(screen.container).at(-1)).toBe("ufolder:/unfiled <null>");
    expect(
      screen.container.querySelector('[data-sidebar-row="ufolder:/unfiled"]')?.closest("li")
        ?.dataset.sidebarDrop,
    ).toBe("project");
  });

  it("says at the pointer what a folder drop will do, and nests no deeper than four levels", async () => {
    const { stack } = setup({
      threads: THREADS,
      layout: [{ path: "Team" }, { path: "Team/A" }, { path: "Team/A/B" }, { path: "Customers" }],
      routeThread: 1,
    });
    using _stack = stack;
    const edits = answerFolderEdits(stack, () => []);
    await using _screen = await renderSidebar();
    const at = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    const customers = page.getByRole("button", { name: /^Customers/ }).element();
    const deep = document
      .querySelector('[data-sidebar-row="ufolder:Team/A/B"]')!
      .getBoundingClientRect();
    const from = customers.getBoundingClientRect();
    // Customers holds subfolders, so inside Team / A / B they would be a fifth level; beside B
    // it joins Team / A.
    customers.dispatchEvent(at("pointerdown", from.x + 20, from.y + 5));
    document.dispatchEvent(at("pointermove", from.x + 20, from.y + 20));
    document.dispatchEvent(at("pointermove", deep.x + 30, deep.y + deep.height * 0.6));
    await expect.element(page.getByText("Move into Team / A")).toBeInTheDocument();
    await expect.element(page.getByText("Folders go four levels deep at most")).toBeInTheDocument();
    document.dispatchEvent(at("pointerup", deep.x + 30, deep.y + deep.height * 0.6));
    await vi.waitFor(() =>
      expect(edits.mock.calls[0]![0].input).toEqual({
        action: "rename",
        from: "Customers",
        to: "Team/A/Customers",
      }),
    );
    await expect.element(page.getByText("Move into Team / A")).not.toBeInTheDocument();
  });

  it("reorders folders by dragging a heading onto the top of another", async () => {
    const { stack, save } = setup({ threads: THREADS, layout: [], routeThread: 1 });
    using _stack = stack;
    await using _screen = await renderSidebar();
    // A real mouse drag: the heading must move on pointer events, not on a synthetic DragEvent.
    await userEvent.dragAndDrop(
      page.getByRole("button", { name: /^Team/ }),
      page.getByRole("button", { name: /^Customers/ }),
      { targetPosition: { x: 20, y: 2 } },
    );
    expect(save).toHaveBeenCalledExactlyOnceWith([{ path: "Team" }, { path: "Customers" }]);
  });
  it("keeps a folded folder's mark after the click that folds it", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Approve the update", {
          tags: ["in:Customers/Brummer"],
          hasPendingApprovals: true,
        }),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await using screen = await renderSidebar();
    const heading = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLElement>(
        '[data-sidebar-row="ufolder:Customers"]',
      );
      expect(element).not.toBeNull();
      return element!;
    });
    await userEvent.click(heading);
    await userEvent.unhover(heading);
    // The click leaves focus in the heading; the pointer has gone, so the mark shows.
    await vi.waitFor(() => {
      const mark = heading
        .closest("li")!
        .querySelector<HTMLElement>("[data-testid=sidebar-folder-mark]");
      expect(mark).not.toBeNull();
      expect(getComputedStyle(mark!).display).not.toBe("none");
    });
  });

  it("draws as many marks of each state as the counters count", async () => {
    const running = (shell: EnvironmentThreadShell) =>
      ({
        ...shell,
        runtime: {
          status: "running",
          activeRunId: RunId.make(`run-${shell.id}`),
          providerInstanceId: "claudeAgent",
          providerName: null,
          lastError: null,
          updatedAt: "2026-11-20T10:00:00.000Z",
        },
      }) as never;
    const threads = [
      running(thread(1, "Running lead", { tags: ["in:Team"] })),
      running(thread(2, "Running child", { tags: ["in:Team", "parent:thread-1"] })),
      thread(3, "Grandchild asks", {
        tags: ["in:Team", "parent:thread-2"],
        hasPendingApprovals: true,
      }),
      thread(4, "Other lead", { tags: ["in:Team"] }),
      // A read delegated task its usage limit stopped: folded under its parent, muted when
      // unfolded, counted by no counter.
      thread(5, "Task lead", { tags: ["in:Team"] }),
      {
        ...thread(6, "Limited task", { tags: ["in:Team"], childOf: { parent: 5, by: "mcp" } }),
        runtime: {
          status: "failed",
          activeRunId: null,
          providerInstanceId: "claudeAgent",
          providerName: null,
          lastError: "usage limit",
          lastErrorClass: "usage_limit",
          updatedAt: "2026-11-20T10:00:00.000Z",
        },
        lastVisitedAt: "2026-11-20T11:00:00.000Z",
      } as never,
    ];
    // Opening the read task does not make it counted again.
    for (const routeThread of [4, 6]) {
      const { stack } = setup({ threads, layout: [], routeThread });
      using _stack = stack;
      await using screen = await renderSidebar();
      if (routeThread === 4) await userEvent.click(screen.getByText("1 finished"));
      await expect.element(screen.getByText("Limited task")).toBeInTheDocument();
      // The counter beside each mark shape, and the rows' marks of that shape.
      const counted = (shape: string) => {
        const buttons = screen.container.querySelectorAll(
          "[data-testid=sidebar-attention-strip] button",
        );
        const button = [...buttons].find((entry) => entry.querySelector(`svg.lucide-${shape}`));
        return button ? Number(/\d+/.exec(button.textContent ?? "")?.[0] ?? 0) : 0;
      };
      const drawn = (shape: string) =>
        screen.container.querySelectorAll(`[data-testid=sidebar-row-state] svg.lucide-${shape}`)
          .length;
      await vi.waitFor(() => expect(counted("diamond"), `open ${routeThread}`).toBe(1));
      expect(drawn("diamond"), `open ${routeThread}`).toBe(counted("diamond"));
      expect(counted("circle-dashed")).toBe(2);
      expect(drawn("circle-dashed")).toBe(counted("circle-dashed"));
      expect(drawn("circle")).toBe(counted("circle"));
    }
  });

  it("says a thread in the Working section is running, outside folders too", async () => {
    const { stack } = setup({
      threads: [
        {
          ...thread(1, "Busy"),
          runtime: {
            status: "running",
            activeRunId: RunId.make("run-busy"),
            providerInstanceId: "claudeAgent",
            providerName: null,
            lastError: null,
            updatedAt: "2026-11-20T10:00:00.000Z",
          },
        } as never,
        thread(2, "Open"),
      ],
      layout: [],
      routeThread: 2,
    });
    using _stack = stack;
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
      sidebarWorkingShelfEnabled: true,
    });
    await using screen = await renderSidebar();
    const shelf = screen.getByRole("button", { name: /^Working/ });
    if (shelf.element().getAttribute("aria-expanded") !== "true") await userEvent.click(shelf);
    await expect
      .element(screen.getByRole("button", { name: /^Busy, Running/ }))
      .toBeInTheDocument();
  });

  it("keeps a woke outline row's label clickable on hover", async () => {
    const { stack } = setup({
      threads: [
        {
          ...thread(1, "Grouped and woke", { tags: ["in:Team"], pinned: true }),
          group: { id: "g1", name: "Release" },
          snoozedUntil: "2026-11-20T08:00:00.000Z",
          lastVisitedAt: "2026-11-19T00:00:00.000Z",
        } as never,
        thread(2, "Lead", { tags: ["in:Team"] }),
      ],
      layout: [],
      routeThread: 2,
    });
    using _stack = stack;
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await using screen = await renderSidebar();
    const dismiss = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLElement>(
        '[data-sidebar-row="local:thread-1"] [aria-label="Dismiss Woke notification"]',
      );
      expect(element).not.toBeNull();
      return element!;
    });
    await userEvent.hover(dismiss.closest<HTMLElement>("[data-sidebar-row]")!);
    await vi.waitFor(() => {
      let opacity = 1;
      for (let node: Element | null = dismiss; node !== null; node = node.parentElement) {
        opacity *= Number(getComputedStyle(node).opacity);
      }
      expect(opacity).toBeGreaterThan(0.5);
      const bounds = dismiss.getBoundingClientRect();
      const hit = document.elementFromPoint(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2,
      );
      expect(dismiss.contains(hit)).toBe(true);
    });
  });
  it("opens a folder row's menu from its ⋯", async () => {
    const { stack, show } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Asks for approval", { tags: ["in:Team"], hasPendingApprovals: true }),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await using screen = await renderSidebar();
    for (const index of [1, 2]) {
      const row = await vi.waitFor(() => {
        const element = screen.container.querySelector<HTMLElement>(
          `[data-sidebar-row="${ENV}:thread-${index}"]`,
        );
        expect(element).not.toBeNull();
        return element!;
      });
      await userEvent.hover(row);
      const menu = row.closest("li")!.querySelector<HTMLElement>('[aria-label="Thread actions"]')!;
      show.mockClear();
      await userEvent.click(menu);
      await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    }
  });
  it("draws each state's mark in every place a session row can be, and counts what it draws", async () => {
    const runtime = (
      status: "idle" | "running" | "failed",
      lastErrorClass: string | null = null,
    ) => ({
      status,
      activeRunId: status === "running" ? RunId.make("run-live") : null,
      providerInstanceId: "claudeAgent",
      providerName: null,
      lastError: status === "failed" ? "boom" : null,
      lastErrorClass,
      updatedAt: "2026-11-20T10:00:00.000Z",
    });
    const completed = {
      runId: RunId.make("run-done"),
      status: "completed",
      requestedAt: "2026-11-20T09:30:00.000Z",
      startedAt: "2026-11-20T09:30:00.000Z",
      completedAt: "2026-11-20T10:00:00.000Z",
      assistantMessageId: null,
    };
    const seen = "2026-11-20T11:00:00.000Z";
    const unseen = "2026-11-20T09:00:00.000Z";
    // Each state: how a thread gets it, and the mark its folder row draws (null: none).
    const states = [
      ["approval", { hasPendingApprovals: true }, "diamond"],
      ["question", { hasPendingUserInput: true }, "diamond"],
      ["guest request", { pendingGuestMessageCount: 1 }, "diamond"],
      [
        "plan",
        {
          interactionMode: "plan",
          hasActionableProposedPlan: true,
          latestRun: completed,
          lastVisitedAt: seen,
        },
        "diamond",
      ],
      ["usage limit", { runtime: runtime("failed", "usage_limit") }, "diamond"],
      ["failed", { runtime: runtime("failed") }, "triangle"],
      ["unread", { latestRun: completed, lastVisitedAt: unseen }, "circle"],
      [
        "woke",
        { snoozedUntil: "2026-11-20T08:00:00.000Z", lastVisitedAt: "2026-11-19T00:00:00.000Z" },
        "circle",
      ],
      ["running", { runtime: runtime("running") }, "circle-dashed"],
      ["waiting", { runtime: runtime("idle") }, "circle-dot-dashed"],
      ["idle", { latestRun: completed, lastVisitedAt: seen }, null],
    ] as const;
    const places = [
      ["folder", { tags: ["in:Matrix"] }],
      ["subfolder", { tags: ["in:Matrix/Sub"] }],
      ["child", { tags: ["in:Matrix", "parent:thread-1"] }],
      ["grandchild", { tags: ["in:Matrix", "parent:thread-2"] }],
      ["fork", { tags: ["in:Matrix"], forkOf: 1 }],
      ["unfiled", {}],
    ] as const;
    const expected = new Map<string, string | null>();
    const threads: EnvironmentThreadShell[] = [
      thread(1, "Lead", { tags: ["in:Matrix"] }),
      thread(2, "Child lead", { tags: ["in:Matrix", "parent:thread-1"] }),
    ];
    let index = 10;
    const add = (title: string, shell: EnvironmentThreadShell, mark: string | null) => {
      threads.push(shell);
      expected.set(`local:${shell.id}`, mark);
      return title;
    };
    for (const [place, options] of places) {
      for (const [state, seed, mark] of states) {
        const title = `${state} · ${place}`;
        add(title, { ...thread(index++, title, options), ...seed } as never, mark);
      }
    }
    // Delegated tasks are drawn while they run, and once finished until read.
    const task = { tags: ["in:Matrix"], childOf: { parent: 1, by: "mcp" } } as const;
    add(
      "task running",
      {
        ...thread(index++, "task running", { ...task, live: true }),
        runtime: runtime("running"),
      } as never,
      "circle-dashed",
    );
    add(
      "task approval",
      thread(index++, "task approval", { ...task, live: true, hasPendingApprovals: true }),
      "diamond",
    );
    add(
      "task unread",
      {
        ...thread(index++, "task unread", task),
        latestRun: completed,
        lastVisitedAt: unseen,
      } as never,
      "circle",
    );
    // Folded folders: one mark for what needs you, else for a failure, else none.
    threads.push(
      thread(90, "asks inside", { tags: ["in:Asking"], hasPendingApprovals: true }),
      {
        ...thread(91, "fails inside", { tags: ["in:Broken"] }),
        runtime: runtime("failed"),
      } as never,
      {
        ...thread(92, "unread inside", { tags: ["in:Quiet"] }),
        latestRun: completed,
        lastVisitedAt: unseen,
      } as never,
      thread(93, "Nest lead", { tags: ["in:Nest"] }),
      thread(94, "asks deeper", { tags: ["in:Nest/Deep"], hasPendingApprovals: true }),
      // The sections: settled and snoozed threads leave the tree; a pinned one says its state.
      thread(3, "settled filed", { tags: ["in:Matrix"], settled: true }),
      thread(4, "settled unfiled", { settled: true }),
      {
        ...thread(5, "snoozed filed", { tags: ["in:Matrix"] }),
        snoozedUntil: "2099-01-01T08:00:00.000Z",
        snoozedAt: "2026-11-20T08:00:00.000Z",
      } as never,
      thread(6, "pinned asks", { tags: ["in:Matrix"], pinned: true, hasPendingApprovals: true }),
    );
    const { stack } = setup({ threads, layout: [], routeThread: 1 });
    using _stack = stack;
    // Settling and snoozing apply on a machine whose server the app knows.
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[ENV, { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig]]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    useUiStateStore.setState({
      projectExpandedById: {
        "ufolder:Asking": false,
        "ufolder:Broken": false,
        "ufolder:Quiet": false,
        "ufolder:Nest/Deep": false,
      },
    });
    await using screen = await renderSidebar();
    const markOf = (key: string) => {
      const row = screen.container.querySelector(`[data-sidebar-row="${key}"]`);
      if (row === null) return "not drawn";
      const svg = row.querySelector("[data-testid=sidebar-row-state] svg");
      return svg
        ? ([...svg.classList].find((name) => name.startsWith("lucide-"))?.slice(7) ?? "?")
        : null;
    };
    await vi.waitFor(() => expect(markOf(`local:thread-${index - 1}`)).toBe("circle"));
    const titleOf = new Map<string, string>(
      threads.map((shell) => [`local:${shell.id}`, shell.title] as const),
    );
    expect([...expected].map(([key]) => `${titleOf.get(key)}: ${markOf(key)}`)).toEqual(
      [...expected].map(([key, mark]) => `${titleOf.get(key)}: ${mark}`),
    );

    // The counters count the marks drawn, the rows folded folders hide (asks inside, asks deeper,
    // fails inside, unread inside), and the pinned row, which says its state in words.
    const counted = (shape: string) => {
      const buttons = screen.container.querySelectorAll(
        "[data-testid=sidebar-attention-strip] button",
      );
      const button = [...buttons].find((entry) => entry.querySelector(`svg.lucide-${shape}`));
      return button ? Number(/\d+/.exec(button.textContent ?? "")?.[0] ?? 0) : 0;
    };
    const drawn = (shape: string) =>
      screen.container.querySelectorAll(`[data-testid=sidebar-row-state] svg.lucide-${shape}`)
        .length;
    const hidden: Record<string, number> = { diamond: 3, triangle: 1, circle: 1 };
    // Waiting asks nothing of the user and runs no turn: it has a mark but no counter.
    expect(drawn("circle-dot-dashed")).toBe(6);
    expect(counted("circle-dot-dashed")).toBe(0);
    for (const shape of ["diamond", "triangle", "circle", "circle-dashed"]) {
      expect(`${shape}: ${counted(shape)}`).toBe(
        `${shape}: ${drawn(shape) + (hidden[shape] ?? 0)}`,
      );
    }
    const pinned = screen.getByRole("button", { name: /^pinned asks, Waits for your approval/ });
    await expect.element(pinned).toBeInTheDocument();
    expect(pinned.element().textContent).toContain("Approval");

    // Folded headings.
    const headingMark = (name: RegExp) =>
      page
        .getByRole("button", { name })
        .element()
        .querySelector("[data-testid=sidebar-folder-mark] svg")
        ?.getAttribute("class")
        ?.match(/lucide-([a-z-]+)/)?.[1] ?? null;
    expect(headingMark(/^Asking/)).toBe("diamond");
    expect(headingMark(/^Broken/)).toBe("triangle");
    expect(headingMark(/^Quiet/)).toBeNull();
    expect(headingMark(/^Deep/)).toBe("diamond");
    const unfiled = page.getByRole("button", { name: /^Unfiled/ });
    await userEvent.click(unfiled);
    await expect.element(unfiled).toHaveAttribute("aria-expanded", "false");
    expect(headingMark(/^Unfiled/)).toBe("diamond");

    // Settled and snoozed threads are drawn in their sections only, as rows without a mark.
    for (const section of ["settled", "snoozed"]) {
      const shelf = screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="shelf:${section}"]`,
      )!;
      if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    }
    for (const [key, section] of [
      ["local:thread-3", "shelf:settled"],
      ["local:thread-4", "shelf:settled"],
      ["local:thread-5", "shelf:snoozed"],
    ] as const) {
      const rows = await vi.waitFor(() => {
        const found = screen.container.querySelectorAll(`[data-sidebar-row="${key}"]`);
        expect(found).toHaveLength(1);
        return found;
      });
      expect(`${key} ${rows[0]!.getAttribute("data-sidebar-parent")}`).toBe(`${key} ${section}`);
      expect(rows[0]!.querySelector("[data-testid=sidebar-row-state]")).toBeNull();
    }
  });

  it("opens a pinned, a settled and a snoozed row's own menu from its ⋯", async () => {
    const { stack, show } = setup({
      threads: [
        thread(1, "Pinned", { tags: ["in:Team"], pinned: true }),
        thread(2, "Settled", { tags: ["in:Team"], settled: true }),
        {
          ...thread(3, "Snoozed", { tags: ["in:Team"] }),
          snoozedUntil: "2099-01-01T08:00:00.000Z",
          snoozedAt: "2026-11-20T08:00:00.000Z",
        } as never,
        thread(4, "Live", { tags: ["in:Team"] }),
        // Settled together in a group, drawn as outline rows.
        ...[5, 6].map(
          (index) =>
            ({
              ...thread(index, `Grouped settled ${index}`, { tags: ["in:Team"], settled: true }),
              group: { id: "g2", name: "Batch" },
            }) as never,
        ),
      ],
      layout: [],
      routeThread: 4,
    });
    using _stack = stack;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          ENV,
          {
            scratchWorkspaceRoot: null,
            environment: { capabilities: {} },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await using screen = await renderSidebar();
    for (const section of ["settled", "snoozed"]) {
      const shelf = await vi.waitFor(() => {
        const found = screen.container.querySelector<HTMLElement>(
          `[data-sidebar-row="shelf:${section}"]`,
        );
        expect(found).not.toBeNull();
        return found!;
      });
      if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    }
    for (const [index, own] of [
      [1, "unpin"],
      [2, "unsettle"],
      [3, "unsnooze"],
      [5, "unsettle"],
    ] as const) {
      const row = await vi.waitFor(() => {
        const element = screen.container.querySelector<HTMLElement>(
          `[data-sidebar-row="${ENV}:thread-${index}"]`,
        );
        expect(element).not.toBeNull();
        return element!;
      });
      await userEvent.hover(row);
      const menu = row.closest("li")!.querySelector<HTMLElement>('[aria-label="Thread actions"]');
      expect(menu, `thread ${index} has ⋯`).not.toBeNull();
      // On top under the pointer; the bottom sections lie below the test frame's clickable area.
      const bounds = menu!.getBoundingClientRect();
      expect(
        document
          .elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
          ?.closest("button"),
      ).toBe(menu);
      show.mockClear();
      await act(() => menu!.click());
      await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
      expect(JSON.stringify(show.mock.lastCall?.[0])).toContain(`"id":"${own}"`);
    }
  });

  it("lists a folder's settled threads only in the bottom Settled section", async () => {
    const { stack } = setup({
      threads: [
        thread(1, "Lead", { tags: ["in:Team"] }),
        thread(2, "Done in Team", { tags: ["in:Team"], settled: true }),
        thread(3, "Done in Ops", { tags: ["in:Team/Ops"], settled: true }),
        thread(4, "Ops live", { tags: ["in:Team/Ops"] }),
      ],
      layout: [],
      routeThread: 1,
    });
    using _stack = stack;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[ENV, { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig]]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    await using screen = await renderSidebar();
    await vi.waitFor(() =>
      expect(treeRows(screen.container)).toContain("local:thread-4 <ufolder:Team/Ops>"),
    );
    // No folder draws a Settled list.
    expect(page.getByRole("button", { name: "Settled", exact: true }).query()).toBeNull();
    expect(screen.container.textContent).not.toContain("Only the newest are loaded");
    // The bottom section lists them.
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    await vi.waitFor(() =>
      expect(
        [
          ...screen.container.querySelectorAll<HTMLElement>(
            '[data-sidebar-parent="shelf:settled"][data-sidebar-row]',
          ),
        ]
          .map((element) => element.dataset.sidebarRow)
          .toSorted(),
      ).toEqual(["local:thread-2", "local:thread-3"]),
    );
  });
});
