import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, render } from "../../test/render";
import { CommandPalette } from "./CommandPalette";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { primaryServerKeybindingsAtom } from "../state/server";
import { filesystemEnvironment } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";

const createdProject = {
  _tag: "Success",
  value: { projectId: "project-created", workspaceRoot: "/workspace/new-project" },
} as const;

const scopes = vi.hoisted(() => ({
  denied: undefined as string | undefined,
  sourceControl: undefined as unknown,
  isBrowsePending: false,
  lookupRepository: vi.fn(),
  hasRemote: false,
  browse: vi.fn().mockResolvedValue({ _tag: "Success", value: { entries: [] } }),
  moveWorkspace: vi.fn().mockResolvedValue({ _tag: "Success" }),
  createNewProject: vi.fn<() => Promise<typeof createdProject>>(),
  openDraft: vi.fn<(projectRef?: ReturnType<typeof scopeProjectRef>) => Promise<void>>(),
  addProject:
    vi.fn<
      (command?: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly projectId: ProjectId; readonly workspaceRoot: string };
      }) => Promise<{ _tag: "Success"; value: Partial<EnvironmentProject> }>
    >(),
  waitForProject: vi.fn<() => Promise<EnvironmentProject | undefined>>(),
  projects: [] as ReadonlyArray<EnvironmentProject>,
  threads: [] as ReadonlyArray<ReturnType<typeof makeThreadFixture>>,
  sidebarFolders: [] as ReadonlyArray<{ readonly path: string; readonly project?: string }>,
}));
const setup = (deniedScope?: string, sourceControl?: unknown, isBrowsePending = false) => {
  scopes.denied = deniedScope;
  scopes.sourceControl = sourceControl;
  scopes.hasRemote = false;
  scopes.browse.mockClear();
  scopes.moveWorkspace.mockClear();
  scopes.createNewProject.mockReset().mockResolvedValue(createdProject);
  scopes.openDraft.mockReset().mockResolvedValue(undefined);
  scopes.addProject.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { id: ProjectId.make("project-cloned") },
  });
  scopes.isBrowsePending = isBrowsePending;
  scopes.waitForProject.mockReset().mockResolvedValue(undefined);
  scopes.projects = [];
  scopes.threads = [];
};

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom ? DEFAULT_RESOLVED_KEYBINDINGS : [],
}));
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
  usePrimarySettings: <T,>(select: (settings: typeof DEFAULT_SERVER_SETTINGS) => T) =>
    select({ ...DEFAULT_SERVER_SETTINGS, sidebarFolders: scopes.sidebarFolders }),
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    scratchWorkspaceRootFor: () => null,
  }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: scopes.openDraft,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({
  // The add-project destination step starts a clone and follows its project id.
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.createNew
      ? scopes.createNewProject
      : command === projectEnvironment.create
        ? scopes.addProject
        : command === projectEnvironment.moveThreadWorkspace
          ? scopes.moveWorkspace
          : async () => ({ _tag: "Success", value: { projectId: "project-cloned" } }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  // Doubles as the add-project folder scan, which finds nothing to track.
  useAtomQueryRunner: (family: unknown) =>
    family === sourceControlEnvironment.repository ? scopes.lookupRepository : scopes.browse,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: { projectCloneTracking: true } },
          settings: { addProjectBaseDirectory: "/workspace/" },
          newProjectsRoot: "/workspace/",
        },
      },
      ...(scopes.hasRemote
        ? [
            {
              environmentId: "remote",
              label: "Build machine",
              connection: { phase: "connected" },
              entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
              serverConfig: {
                environment: { platform: { os: "linux" }, capabilities: {} },
                settings: { addProjectBaseDirectory: "/remote/" },
              },
            },
          ]
        : []),
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProviders: () => new Map(),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => scopes.projects,
  useThreadShells: () => [],
  useVisibleThreadShells: () => scopes.threads,
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => new Map(),
  waitForProject: scopes.waitForProject,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
    isSettled: true,
    failed: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) => scope !== scopes.denied,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: (atom: unknown) => {
    const remoteBrowse = (partialPath: string) =>
      filesystemEnvironment.browse({
        environmentId: EnvironmentId.make("remote"),
        input: { partialPath },
      });
    const data =
      scopes.hasRemote && atom === remoteBrowse("/remote/")
        ? { parentPath: "/remote", entries: [{ name: "app", fullPath: "/remote/app" }] }
        : scopes.hasRemote && atom === remoteBrowse("/remote/app/")
          ? { parentPath: "/remote/app", entries: [] }
          : scopes.sourceControl;
    return { data, isLoading: false, isPending: scopes.isBrowsePending };
  },
}));
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

async function submitProjectAdd(source: string, input: string, draftId?: DraftId) {
  await act(() => openCommandPalette({ open: "add-project", ...(draftId && { draftId }) }));
  await page.getByText(source, { exact: true }).click();
  await page.getByRole("combobox").fill(input);
  await userEvent.keyboard("{Enter}");
}

const environmentId = EnvironmentId.make("local");

it.each([
  {
    submits: ["next", "right"],
    replies: [
      ["next", 0],
      ["right", 1],
    ],
    opens: "right",
  },
] as const)("opens only the newest folder when replies arrive %j", async (row) => {
  setup();
  const pending = new Map<string, PromiseWithResolvers<void>>();
  scopes.addProject.mockImplementation(async (command) => {
    if (!command) throw new Error("Missing create command");
    const reply = Promise.withResolvers<void>();
    pending.set(command.input.workspaceRoot, reply);
    await reply.promise;
    return { _tag: "Success", value: { id: command.input.projectId } };
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const [first, ...rest] = row.submits;
  await submitProjectAdd("Local folder", `/workspace/${first}`);
  for (const name of rest) {
    await page.getByRole("combobox").fill(`/workspace/${name}`);
    await userEvent.keyboard("{Enter}");
  }
  for (const [name, opens] of row.replies) {
    await act(async () => {
      const reply = pending.get(`/workspace/${name}`);
      reply?.resolve();
      await reply?.promise;
    });
    expect(scopes.openDraft).toHaveBeenCalledTimes(opens);
  }
  const creates = scopes.addProject.mock.calls.map(([command]) => command);
  expect(creates.map((command) => [command?.environmentId, command?.input.workspaceRoot])).toEqual([
    [environmentId, "/workspace/next"],
    [environmentId, "/workspace/right"],
  ]);
  const opened = creates.find(
    (command) => command?.input.workspaceRoot === `/workspace/${row.opens}`,
  );
  expect(scopes.openDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ environmentId, projectId: opened?.input.projectId }),
  );
});

it("starts a folder's thread in an archived project added again from its path", async () => {
  setup();
  const projectId = ProjectId.make("known");
  scopes.projects = [
    {
      id: projectId,
      environmentId,
      title: "Known",
      workspaceRoot: "/workspace/known",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: "2026-03-02T00:00:00.000Z",
      scripts: [],
    } as unknown as EnvironmentProject,
  ];
  // With every project archived the picker offers only Add project. The project's latest thread
  // is open; a thread started for a folder is a new one there all the same.
  scopes.threads = [makeThreadFixture({ environmentId, projectId })];
  // The folder names that archived project, so the picker says why it asks.
  scopes.sidebarFolders = [{ path: "Customers/PuL", project: projectId }];
  using _folders = { [Symbol.dispose]: () => void (scopes.sidebarFolders = []) };
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "new-thread-in", tags: ["in:Customers/PuL"] }));
  await expect
    .element(page.getByText("Projects (the folder's project Known is archived or gone)"))
    .toBeInTheDocument();
  await page.getByRole("option", { name: /Add project/ }).click();
  await page.getByText("Local folder", { exact: true }).click();
  await page.getByRole("combobox").fill("/workspace/known");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(scopes.openDraft).toHaveBeenCalledWith(
      expect.objectContaining({ environmentId, projectId }),
      { tags: ["in:Customers/PuL"] },
    ),
  );
});
