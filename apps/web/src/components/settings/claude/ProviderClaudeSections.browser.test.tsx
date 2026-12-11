import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAccount,
  type ProviderMcpServer,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { act, render } from "../../../../test/render";
import { toastManager } from "../../ui/toast";

const commands = vi.hoisted(() => ({
  start: vi.fn(),
  cancel: vi.fn(),
  checkUsage: vi.fn(),
  rename: vi.fn(),
  logout: vi.fn(),
  check: vi.fn(),
  setEnabled: vi.fn(),
  other: vi.fn(),
}));
const state = vi.hoisted(() => ({
  auth: null as unknown,
  mcp: null as unknown,
  show: vi.fn(),
  requestUse: vi.fn(),
  updateSettings: vi.fn(),
  copy: vi.fn(),
  openExternal: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock(import("../../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: (() => "auth") as never,
      providerMcpState: (() => "mcp") as never,
    },
  };
});
vi.mock(import("../../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => ({
    data: atom === "auth" ? state.auth : atom === "mcp" ? state.mcp : null,
  })) as never,
}));
vi.mock(import("../../../state/use-atom-command"), async (original) => {
  const { serverEnvironment } = await import("../../../state/server");
  const byAtom = new Map<unknown, unknown>([
    [serverEnvironment.startProviderAuth, commands.start],
    [serverEnvironment.cancelProviderAuth, commands.cancel],
    [serverEnvironment.checkProviderAccountsUsage, commands.checkUsage],
    [serverEnvironment.renameProviderAccount, commands.rename],
    [serverEnvironment.logoutProviderAuth, commands.logout],
    [serverEnvironment.checkProviderMcp, commands.check],
    [serverEnvironment.setProviderMcpServerEnabled, commands.setEnabled],
  ]);
  return {
    ...(await original()),
    useAtomCommand: ((atom: unknown) => byAtom.get(atom) ?? commands.other) as never,
  };
});
vi.mock(import("./useAccountSwitch"), async (original) => ({
  ...(await original()),
  useAccountSwitch: (() => ({
    requestUse: state.requestUse,
    workingThreads: () => 0,
    dialog: null,
  })) as never,
}));
vi.mock(import("../useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: ((select: (settings: object) => unknown) =>
    select({ switchAccountsAtUsageLimits: true })) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("../../../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({ contextMenu: { show: state.show } })) as never,
  ensureLocalApi: (() => ({
    shell: { openExternal: state.openExternal },
    dialogs: { confirm: state.confirm },
  })) as never,
}));
vi.mock(import("../../../hooks/useCopyToClipboard"), async (original) => ({
  ...(await original()),
  writeTextToClipboard: state.copy as never,
}));
// Shows the scope a row declares; SettingsRow turns it into the project-scope behaviour.
vi.mock(import("../settingsLayout"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    SettingsRow: ((props: Parameters<typeof actual.SettingsRow>[0]) => (
      <div
        data-server-scoped={String(props.serverScoped ?? false)}
        data-setting-keys={(props.settingKeys ?? []).join(",")}
      >
        <actual.SettingsRow {...props} />
      </div>
    )) as typeof actual.SettingsRow,
  };
});
vi.mock(import("../ProviderAuthenticationSection"), async (original) => ({
  ...(await original()),
  ProviderAuthenticationSection: (() => null) as never,
}));

import { ProviderAccountsSection } from "./ProviderAccountsSection";
import { ProviderMcpSection } from "./ProviderMcpSection";

const environmentId = EnvironmentId.make("local");
const instanceId = ProviderInstanceId.make("claude");
const account = (overrides: Partial<ProviderAccount>): ProviderAccount => ({
  id: "a",
  name: "Personal",
  email: "a@example.com",
  organizationUuid: "o",
  organizationName: null,
  organizationKind: "personal",
  plan: "Max 20x",
  active: false,
  state: "ready",
  stateMessage: null,
  signInEndsAt: "2100-01-01T00:00:00.000Z",
  autoSwitch: true,
  models: ["claude-fable-5-2"],
  usageLimits: null,
  usageCheckedAt: null,
  usageError: null,
  ...overrides,
});
const provider = (accounts: ProviderAccount[]): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("claude"),
  enabled: true,
  installed: true,
  version: "2.1.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-11T12:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  accounts: {
    supported: true,
    unsupportedReason: null,
    accounts,
    switching: null,
    lastError: null,
    autoSwitch: { targetId: null, blockedReason: null, pausedUntil: null },
    history: [],
  },
});
const server = (overrides: Partial<ProviderMcpServer>): ProviderMcpServer => ({
  key: "user:-:jira" as ProviderMcpServer["key"],
  name: "jira",
  scope: "user",
  scopeDetail: null,
  transport: "http",
  target: "https://jira.example.com/mcp",
  headerNames: [],
  envNames: [],
  state: "connected",
  checking: false,
  error: null,
  tools: [],
  signedIn: false,
  canEdit: true,
  canRemove: true,
  canToggle: true,
  canSignIn: true,
  ...overrides,
});
const project = { id: ProjectId.make("p1"), name: "Probe" };

const success = { _tag: "Success", value: {} } as const;

function setup() {
  for (const command of Object.values(commands)) command.mockReset().mockResolvedValue(success);
  state.show.mockReset().mockResolvedValue(null);
  state.copy.mockReset().mockResolvedValue(true);
  state.openExternal.mockReset().mockResolvedValue(undefined);
  state.confirm.mockReset().mockResolvedValue(true);
  state.requestUse.mockReset();
  state.updateSettings.mockReset();
  state.auth = { phase: "idle", methodId: null, flowId: null };
  state.mcp = null;
}

function accounts(list: ProviderAccount[], auth: unknown = null) {
  setup();
  if (auth) state.auth = auth;
  return render(
    <ProviderAccountsSection
      environmentId={environmentId}
      environmentLabel="This computer"
      instanceId={instanceId}
      provider={provider(list)}
      readOnly={false}
    />,
  );
}

const menuLabels = () =>
  [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? "");

it("right-clicking an account row offers its ⋯ items and runs the chosen one", async () => {
  await using screen = await accounts([
    account({ id: "a", name: "Personal", active: true }),
    account({ id: "b", name: "Team", email: "b@example.com" }),
  ]);
  await userEvent.click(screen.getByRole("button", { name: "Team options" }));
  await expect.poll(menuLabels).not.toEqual([]);
  const dotsLabels = menuLabels();
  await userEvent.keyboard("{Escape}");

  state.show.mockResolvedValueOnce("check-usage");
  await userEvent.click(screen.getByText("Team", { exact: true }), { button: "right" });

  await expect.poll(() => state.show.mock.calls.length).toBe(1);
  const items = state.show.mock.calls[0]![0] as Array<{ label: string; destructive?: boolean }>;
  expect(items.map((item) => item.label)).toEqual(dotsLabels);
  expect(items.at(-1)).toMatchObject({ label: "Remove…", destructive: true });
  await expect
    .poll(() => commands.checkUsage.mock.calls[0]?.[0])
    .toEqual({ environmentId, input: { instanceId, accountId: "b" } });
});

it("signs out only when the account asked about is still the active one", async () => {
  const section = (list: ProviderAccount[]) => (
    <ProviderAccountsSection
      environmentId={environmentId}
      environmentLabel="This computer"
      instanceId={instanceId}
      provider={provider(list)}
      readOnly={false}
    />
  );
  await using screen = await accounts([account({ id: "a", name: "Personal", active: true })]);
  const add = vi.spyOn(toastManager, "add");
  try {
    state.show.mockResolvedValue("sign-out");
    await userEvent.click(screen.getByText("Personal", { exact: true }), { button: "right" });
    await expect
      .poll(() => commands.logout.mock.calls)
      // The server signs out only while this account is still the active one.
      .toEqual([[{ environmentId, input: { instanceId, accountId: "a" } }]]);

    let answer!: (confirmed: boolean) => void;
    state.confirm.mockReturnValueOnce(new Promise<boolean>((resolve) => (answer = resolve)));
    await userEvent.click(screen.getByText("Personal", { exact: true }), { button: "right" });
    await expect.poll(() => state.confirm.mock.calls.length).toBe(2);
    await screen.rerender(
      section([
        account({ id: "a", name: "Personal" }),
        account({ id: "b", name: "Team", email: "b@example.com", active: true }),
      ]),
    );
    await act(() => answer(true));

    await expect
      .poll(() => add.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "error", title: "Couldn't sign out" });
    expect(commands.logout).toHaveBeenCalledTimes(1);
  } finally {
    add.mockRestore();
  }
});

it("Escape and an unchanged blur leave the rename field without renaming or closing Settings", async () => {
  const outside = vi.fn();
  await using screen = await accounts([account({ id: "a", name: "Personal", active: true })]);
  document.addEventListener("keydown", outside);
  try {
    state.show.mockResolvedValue("rename");
    const name = screen.getByText("Personal", { exact: true });
    await userEvent.click(name, { button: "right" });
    const field = screen.getByRole("textbox", { name: "Rename Personal" });
    await userEvent.fill(field, "Work");
    await userEvent.keyboard("{Escape}");
    await expect.element(field).not.toBeInTheDocument();
    expect(outside).not.toHaveBeenCalled();
    await expect.element(screen.getByText("Personal", { exact: true })).toBeVisible();

    await userEvent.click(screen.getByText("Personal", { exact: true }), { button: "right" });
    await expect.element(field).toBeVisible();
    await act(() => (field.element() as HTMLInputElement).blur());
    await expect.element(field).not.toBeInTheDocument();
    expect(commands.rename).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("keydown", outside);
  }
});

it("a sign-in's Cancel before the flow has an id starts no new sign-in", async () => {
  await using screen = await accounts(
    [
      account({ id: "a", name: "Personal", active: true }),
      account({ id: "b", name: "Team", state: "expired" }),
    ],
    { phase: "starting", methodId: "account:renew:b", flowId: null },
  );
  const cancel = screen.getByRole("button", { name: "Cancel Team" });
  await expect.element(cancel).toBeDisabled();
  await act(() => (cancel.element() as HTMLButtonElement).click());
  expect(commands.start).not.toHaveBeenCalled();
});

it("the automatic-switching setting is an environment setting, as on the Usage limits page", async () => {
  await using screen = await accounts([account({ id: "a", name: "Personal", active: true })]);
  const toggle = screen.getByRole("switch", { name: "Switch accounts at usage limits" });
  await expect.element(toggle).toBeVisible();
  const row = toggle.element().closest("[data-server-scoped]");
  expect(row?.getAttribute("data-server-scoped")).toBe("true");
  expect(row?.getAttribute("data-setting-keys")).toBe("switchAccountsAtUsageLimits");
});

function mcp(servers: ProviderMcpServer[], auth: unknown = null) {
  setup();
  if (auth) state.auth = auth;
  state.mcp = {
    projectId: project.id,
    projectName: project.name,
    checkedAt: null,
    checking: false,
    error: null,
    servers,
  };
  return render(
    <ProviderMcpSection
      environmentId={environmentId}
      environmentLabel="This computer"
      instanceId={instanceId}
      provider={provider([account({ active: true })])}
      project={project}
      readOnly={false}
    />,
  );
}

it("right-clicking an MCP server row offers its ⋯ items and runs the chosen one", async () => {
  await using screen = await mcp([server({})]);
  await userEvent.click(screen.getByRole("button", { name: "jira options" }));
  await expect.poll(menuLabels).not.toEqual([]);
  const dotsLabels = menuLabels();
  await userEvent.keyboard("{Escape}");

  state.show.mockResolvedValueOnce("turn-off");
  await userEvent.click(screen.getByText("jira", { exact: true }), { button: "right" });

  await expect.poll(() => state.show.mock.calls.length).toBe(1);
  const items = state.show.mock.calls[0]![0] as Array<{ label: string }>;
  expect(items.map((item) => item.label)).toEqual(dotsLabels);
  await expect
    .poll(() => commands.setEnabled.mock.calls[0]?.[0])
    .toEqual({
      environmentId,
      input: { instanceId, projectId: project.id, key: "user:-:jira", enabled: false },
    });
});

it("an MCP server's Cancel is off while its sign-in has no flow to cancel here", async () => {
  await using screen = await mcp([server({ state: "needs-auth" })], {
    phase: "starting",
    methodId: "mcp:user:-:jira",
    flowId: null,
  });
  await expect.element(screen.getByRole("button", { name: "Cancel jira" })).toBeDisabled();
});

it("heads claude.ai connectors with the account they were checked under", async () => {
  // Checked under Max 20x; Personal is active since a switch.
  await using screen = await mcp([
    server({ scope: "claudeai", scopeDetail: "Max 20x", canEdit: false, canRemove: false }),
  ]);
  await expect.element(screen.getByText("From claude.ai · Max 20x")).toBeInTheDocument();
});

it("says so when a copy, a cancel or the claude.ai link fails", async () => {
  const toasts = vi.spyOn(toastManager, "add");
  try {
    const titles = () => toasts.mock.calls.map(([toast]) => toast.title);
    {
      await using screen = await accounts([account({ id: "a", name: "Personal", active: true })]);
      state.copy.mockRejectedValueOnce(new Error("denied"));
      state.show.mockResolvedValueOnce("copy-email");
      await userEvent.click(screen.getByText("Personal", { exact: true }), { button: "right" });
      await expect.poll(titles).toContain("Couldn't copy to the clipboard.");
    }
    {
      await using screen = await mcp([server({ state: "needs-auth" })], {
        phase: "waiting",
        methodId: "mcp:user:-:jira",
        flowId: "flow-1",
      });
      commands.cancel.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("gone"))));
      await userEvent.click(screen.getByRole("button", { name: "Cancel jira" }));
      await expect.poll(titles).toContain("Couldn't cancel the sign-in");
    }
    {
      await using screen = await mcp([
        server({ scope: "claudeai", scopeDetail: "Personal", canEdit: false, canRemove: false }),
      ]);
      state.openExternal.mockRejectedValueOnce(new Error("blocked"));
      state.show.mockResolvedValueOnce("open-connectors");
      await userEvent.click(screen.getByText("jira", { exact: true }), { button: "right" });
      await expect.poll(titles).toContain("Couldn't open claude.ai connectors");
    }
  } finally {
    toasts.mockRestore();
  }
});
