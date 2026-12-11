import {
  accountMenuLabel,
  accountRowModel,
  autoSwitchStatusText,
  planBesideName,
  switchAccountsText,
  switchReasonText,
  type AccountMenuItem,
} from "@t3tools/client-runtime/provider-accounts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  PROVIDER_ACCOUNT_ADD_METHOD_ID,
  PROVIDER_ACCOUNT_RENEW_METHOD_PREFIX,
  type ContextMenuItem,
  type EnvironmentId,
  type ProviderAccount,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { MoreVertical, PlusIcon, RefreshCwIcon } from "lucide-react";
import { Fragment, useState } from "react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { ensureLocalApi } from "../../../localApi";
import { cn } from "../../../lib/utils";
import { useThreadShells } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { commandSucceeded } from "./commandSucceeded";
import { copyWithToast, openRowContextMenu } from "./rowContextMenu";
import { Alert, AlertAction, AlertTitle } from "../../ui/alert";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { DraftInput } from "../../ui/draft-input";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../../ui/empty";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { Spinner } from "../../ui/spinner";
import { Switch } from "../../ui/switch";
import { toastManager } from "../../ui/toast";
import { LimitWindows } from "../../usage/UsageLimits";
import { ProviderAuthenticationSection } from "../ProviderAuthenticationSection";
import { RedactedSensitiveText } from "../RedactedSensitiveText";
import { ScopedSwitch } from "../ScopedSwitch";
import { SettingsGroup } from "../SettingsGroup";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { AccountChip } from "../../usage/AccountChip";
import { formatAccountTime, providerAccountsClientId, useAccountSwitch } from "./useAccountSwitch";

const COMMANDS = { reportFailure: false, reportDefect: false } as const;
const toneDot: Record<string, string | null> = {
  warning: "bg-warning",
  error: "bg-destructive",
  muted: "bg-muted-foreground/60",
  plain: null,
  busy: null,
};

export function ProviderAccountsSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const snapshot = provider.accounts!;
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const formatTime = formatAccountTime;
  const auth = useEnvironmentQuery(
    serverEnvironment.providerAuthState({ environmentId, input: { instanceId } }),
    m,
  ).data;
  const start = useAtomCommand(serverEnvironment.startProviderAuth, COMMANDS);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, COMMANDS);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, COMMANDS);
  const remove = useAtomCommand(serverEnvironment.removeProviderAccount, COMMANDS);
  const rename = useAtomCommand(serverEnvironment.renameProviderAccount, COMMANDS);
  const setAutoSwitch = useAtomCommand(serverEnvironment.setProviderAccountAutoSwitch, COMMANDS);
  const checkUsage = useAtomCommand(serverEnvironment.checkProviderAccountsUsage, COMMANDS);
  const resume = useAtomCommand(serverEnvironment.resumeProviderAccountsAutoSwitch, COMMANDS);
  const accountSwitch = useAccountSwitch();
  // The active row counts its working threads: redraw as they start and stop.
  useThreadShells();
  const requestUse = (account: ProviderAccount) =>
    accountSwitch.requestUse({ environmentId, provider, account });
  // Read after a question was answered: another client or a switch may have changed the account.
  const isActive = useStableCallback((accountId: string) =>
    provider.accounts!.accounts.some((candidate) => candidate.id === accountId && candidate.active),
  );
  const switchEnabled = useScopedSettings((settings) => settings.switchAccountsAtUsageLimits);
  const updateSettings = useUpdateScopedSettings();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const flowActive =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const flowMethod = auth?.methodId ?? null;
  const accountFlow = flowMethod?.startsWith("account:") ? flowMethod : null;
  const showFlow = (methodId: string) =>
    accountFlow === methodId && (flowActive || auth?.phase === "failed");

  const outcome = <A, E>(result: AtomCommandResult<A, E>, failureTitle: string) =>
    commandSucceeded(result, failureTitle, m);

  async function signIn(methodId: string) {
    if (methodId === PROVIDER_ACCOUNT_ADD_METHOD_ID) setAddOpen(true);
    await outcome(
      await start({ environmentId, input: { instanceId, methodId } }),
      gt`Could not start sign-in`,
    );
  }

  async function onMenu(account: ProviderAccount, item: AccountMenuItem) {
    const target = { environmentId, input: { instanceId, accountId: account.id } };
    switch (item) {
      case "use":
        return requestUse(account);
      case "check-usage":
        return outcome(
          await checkUsage({ environmentId, input: { instanceId, accountId: account.id } }),
          gt`Couldn't check usage`,
        );
      case "sign-in":
      case "sign-in-again":
        return signIn(`${PROVIDER_ACCOUNT_RENEW_METHOD_PREFIX}${account.id}`);
      case "rename":
        setRenameError(null);
        return setRenaming(account.id);
      case "copy-email":
        if (account.email) await copyWithToast(account.email, gt`Email copied`);
        return;
      case "sign-out": {
        const confirmed = await ensureLocalApi().dialogs.confirm(
          gt`Sign out of Claude on ${{ environment: environmentLabel }}? This stops running threads that share this sign-in. Thread history is kept.`,
          { variant: "destructive" },
        );
        if (!confirmed) return;
        // Sign-out acts on the active sign-in, so it waits for the account the question was about.
        if (!isActive(account.id)) {
          toastManager.add({
            type: "error",
            title: gt`Couldn't sign out`,
            description: gt`${{ name: account.name }} is no longer the active account, so nothing was signed out.`,
          });
          return;
        }
        // The server checks it again under the lock switches take, through the sign-out.
        await outcome(
          await logout({ environmentId, input: { instanceId, accountId: account.id } }),
          gt`Couldn't sign out`,
        );
        return;
      }
      case "remove": {
        const confirmed = await ensureLocalApi().dialogs.confirm(
          gt`Remove ${{ name: account.name }} from T3? T3 signs it out on this computer. Threads and their history stay.`,
          { variant: "destructive" },
        );
        if (confirmed && (await outcome(await remove(target), gt`Couldn't remove the account`))) {
          toastManager.add({
            type: "success",
            title: gt`Removed ${{ name: account.name }}`,
          });
        }
        return;
      }
    }
  }

  // The ⋯ menu and the right-click menu of a row; the row's switch handles automatic switching.
  const menuItems = (menu: ReadonlyArray<AccountMenuItem>): ContextMenuItem<AccountMenuItem>[] => [
    ...menu
      .filter(
        (item) => item !== "remove" && item !== "auto-switch-on" && item !== "auto-switch-off",
      )
      .map((item) => ({
        id: item,
        label: accountMenuLabel(item, m),
        disabled: item === "use" && snapshot.switching !== null,
      })),
    ...(menu.includes("remove")
      ? [
          {
            id: "remove" as const,
            label: accountMenuLabel("remove", m),
            destructive: true,
            separatorBefore: true,
          },
        ]
      : []),
  ];

  const activeAccount = snapshot.accounts.find((account) => account.active);
  const nameOf = (id: string | null) =>
    snapshot.accounts.find((account) => account.id === id)?.name ?? "";
  const lastSwitch = snapshot.history[0];
  const errorKey = snapshot.lastError?.at ?? null;

  if (!snapshot.supported && snapshot.accounts.length <= 1) {
    return (
      <SettingsSection id="claude-accounts" title={gt`Accounts`}>
        <Alert variant="info" className="m-3">
          {snapshot.unsupportedReason}
        </Alert>
        <ProviderAuthenticationSection
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={instanceId}
          provider={provider}
          readOnly={readOnly}
        />
      </SettingsSection>
    );
  }

  return (
    <SettingsSection
      id="claude-accounts"
      title={gt`Accounts`}
      headerAction={
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={checking}
            onClick={async () => {
              setChecking(true);
              await outcome(
                await checkUsage({ environmentId, input: { instanceId, accountId: null } }),
                gt`Couldn't check usage`,
              );
              setChecking(false);
            }}
          >
            {checking ? <Spinner size="xs" /> : <RefreshCwIcon />}
            {checking ? gt`Checking…` : gt`Check usage`}
          </Button>
          {readOnly ? null : (
            <Button
              size="xs"
              variant="outline"
              disabled={flowActive}
              onClick={() => void signIn(PROVIDER_ACCOUNT_ADD_METHOD_ID)}
            >
              <PlusIcon />
              <T>Add account</T>
            </Button>
          )}
        </div>
      }
    >
      <p className="px-3 pb-2 text-xs text-muted-foreground sm:px-4">
        <T>
          One account is active at a time. It runs every Claude thread and Claude in terminals on
          this computer.
        </T>
      </p>
      {!snapshot.supported && snapshot.unsupportedReason ? (
        <Alert variant="info" className="mx-3 mb-2">
          {snapshot.unsupportedReason}
        </Alert>
      ) : null}
      {snapshot.lastError && dismissedError !== errorKey ? (
        <Alert variant="warning" className="mx-3 mb-2">
          <AlertTitle>
            {gt`The last switch failed: ${{ reason: snapshot.lastError.message }}. ${{ name: activeAccount?.name ?? "" }} is still active.`}
          </AlertTitle>
          <AlertAction>
            <Button size="xs" variant="ghost" onClick={() => setDismissedError(errorKey)}>
              <T>Dismiss</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : !activeAccount && snapshot.accounts.length > 0 ? (
        <Alert variant="warning" className="mx-3 mb-2">
          <T>
            No account is active, so Claude threads can't run. Use one of your accounts or sign in.
          </T>
        </Alert>
      ) : snapshot.switching &&
        snapshot.switching.initiatorClientId !== providerAccountsClientId ? (
        <Alert variant="info" className="mx-3 mb-2">
          {gt`Switching to ${{ name: nameOf(snapshot.switching.toId) }}…`}
        </Alert>
      ) : null}
      {snapshot.accounts.length === 0 && !showFlow(PROVIDER_ACCOUNT_ADD_METHOD_ID) && !addOpen ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyTitle>
              <T>No Claude account</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Sign in to run Claude threads.</T>
            </EmptyDescription>
          </EmptyHeader>
          {readOnly ? null : (
            <Button size="sm" onClick={() => void signIn(PROVIDER_ACCOUNT_ADD_METHOD_ID)}>
              <T>Sign in</T>
            </Button>
          )}
        </Empty>
      ) : (
        <SettingsGroup>
          <SettingsRow
            serverScoped
            settingKeys={["switchAccountsAtUsageLimits"]}
            title={gt`Switch accounts at usage limits`}
            description={gt`When the active account runs out of usage, T3 moves every Claude thread to another signed-in account with room left and continues the stopped threads. This setting also applies to other providers' accounts. An account's own switch leaves it out.`}
            status={
              <span className="flex flex-wrap items-center gap-1">
                {snapshot.autoSwitch.blockedReason === "paused" ? (
                  <span className="text-warning">
                    {autoSwitchStatusText(snapshot, now, formatTime, m)}{" "}
                    <Button
                      size="xs"
                      variant="link"
                      onClick={async () =>
                        outcome(
                          await resume({ environmentId, input: { instanceId } }),
                          gt`Couldn't resume`,
                        )
                      }
                    >
                      <T>Resume now</T>
                    </Button>
                  </span>
                ) : (
                  autoSwitchStatusText(snapshot, now, formatTime, m)
                )}
                {lastSwitch ? (
                  <>
                    <span>
                      {gt`Last switch ${{ time: formatTime(lastSwitch.at) }}: ${{ accounts: switchAccountsText(lastSwitch) }} (${{ reason: switchReasonText(lastSwitch, providerAccountsClientId, m) }})`}
                    </span>
                    <Popover>
                      <PopoverTrigger render={<Button size="xs" variant="link" />}>
                        <T>History</T>
                      </PopoverTrigger>
                      <PopoverPopup align="start">
                        <div className="grid max-w-md gap-1.5 text-xs">
                          {snapshot.history.map((entry) => (
                            <div key={entry.at}>
                              {formatTime(entry.at)} · {switchAccountsText(entry)}{" "}
                              <span className="text-muted-foreground">
                                · {switchReasonText(entry, providerAccountsClientId, m)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </PopoverPopup>
                    </Popover>
                  </>
                ) : null}
              </span>
            }
            control={
              <ScopedSwitch
                settingKeys={["switchAccountsAtUsageLimits"]}
                checked={switchEnabled}
                onCheckedChange={(checked) =>
                  updateSettings({ switchAccountsAtUsageLimits: Boolean(checked) })
                }
                aria-label={gt`Switch accounts at usage limits`}
              />
            }
          />
          {/* Names the column of the accounts' switches, at the rows' right end. */}
          <div className="flex justify-end px-3 pt-2 sm:px-4">
            <span className="text-2xs text-muted-foreground">
              <T>Auto-switch</T>
            </span>
          </div>
          {snapshot.accounts.map((account, index) => {
            const renewId = `${PROVIDER_ACCOUNT_RENEW_METHOD_PREFIX}${account.id}`;
            const model = accountRowModel({
              account,
              snapshot,
              now,
              signingIn: accountFlow === renewId && flowActive,
              workingThreads: account.active
                ? accountSwitch.workingThreads(environmentId, instanceId)
                : 0,
              formatTime,
              resolve: m,
            });
            const dot = toneDot[model.tone];
            const actionLabel =
              model.action === "use"
                ? gt`Use`
                : model.action === "sign-in"
                  ? gt`Sign in`
                  : model.action === "sign-in-again"
                    ? gt`Sign in again`
                    : model.action === "cancel"
                      ? gt`Cancel`
                      : null;
            const actionDisabled =
              readOnly ||
              (model.action === "use" && snapshot.switching !== null) ||
              ((model.action === "sign-in" || model.action === "sign-in-again") && flowActive) ||
              // A sign-in that is still starting has nothing to cancel yet.
              (model.action === "cancel" && !auth?.flowId);
            const items = readOnly ? [] : menuItems(model.menu);
            return (
              <div
                key={account.id}
                onContextMenu={(event) =>
                  openRowContextMenu(event, items, (item) => void onMenu(account, item))
                }
                className={cn(
                  "@container/account grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-3 px-3 py-3 sm:px-4",
                  account.active && "bg-foreground/[0.03]",
                  // The caption above is this column's header: no rule between them.
                  index === 0 && "!border-t-0 pt-1",
                )}
              >
                <AccountChip seed={account.id} label={account.name} className="size-7 text-2xs" />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {renaming === account.id ? (
                      <div
                        className="grid gap-1"
                        onKeyDown={(event) => {
                          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                          // Escape keeps the name, and Settings stays open.
                          event.preventDefault();
                          event.stopPropagation();
                          setRenaming(null);
                        }}
                        onBlur={(event) => {
                          // The field commits only a new name; leaving it unchanged closes it.
                          if (
                            event.target instanceof HTMLInputElement &&
                            event.target.value.trim() === account.name
                          )
                            setRenaming(null);
                        }}
                      >
                        <DraftInput
                          nativeInput
                          size="sm"
                          autoFocus
                          className="w-full max-w-56"
                          maxLength={40}
                          aria-label={gt`Rename ${{ name: account.name }}`}
                          value={account.name}
                          onCommit={async (next) => {
                            const trimmed = next.trim();
                            if (!trimmed || trimmed === account.name) return setRenaming(null);
                            const result = await rename({
                              environmentId,
                              input: { instanceId, accountId: account.id, name: trimmed },
                            });
                            if (result._tag === "Success") setRenaming(null);
                            else if (!isAtomCommandInterrupted(result)) {
                              const failure = squashAtomCommandFailure(result);
                              setRenameError(
                                failure instanceof Error ? failure.message : gt`Couldn't rename.`,
                              );
                            }
                          }}
                        />
                        {renameError ? (
                          <p role="alert" className="text-xs text-destructive">
                            {renameError}
                          </p>
                        ) : null}
                      </div>
                    ) : (
                      <span className="truncate text-sm font-medium">{account.name}</span>
                    )}
                    {account.active ? (
                      <Badge variant="success" size="sm">
                        <T>Active</T>
                      </Badge>
                    ) : null}
                    {planBesideName(account) ? (
                      <Badge variant="outline" size="sm">
                        {planBesideName(account)}
                      </Badge>
                    ) : null}
                    {account.organizationName &&
                    (account.organizationKind === "team" ||
                      account.organizationKind === "enterprise") ? (
                      <Badge variant="secondary" size="sm">
                        {account.organizationName}
                      </Badge>
                    ) : null}
                  </div>
                  <div
                    aria-live="polite"
                    className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
                  >
                    {(
                      [
                        [
                          "email",
                          account.email ? (
                            <RedactedSensitiveText
                              value={account.email}
                              ariaLabel={gt`Toggle account email visibility`}
                              revealTooltip={gt`Click to reveal email`}
                              hideTooltip={gt`Click to hide email`}
                              className="max-w-64 truncate"
                            />
                          ) : null,
                        ],
                        [
                          "status",
                          <>
                            {model.tone === "busy" ? <Spinner size="xs" tone="muted" /> : null}
                            {dot ? (
                              <span
                                aria-hidden
                                className={cn("size-1.5 shrink-0 rounded-full", dot)}
                              />
                            ) : null}
                            <span
                              className={model.tone === "error" ? "text-destructive" : undefined}
                            >
                              {model.status}
                            </span>
                          </>,
                        ],
                        [
                          "sign-in",
                          model.signInEndsInDays !== null ? (
                            <span className="text-warning">
                              {model.signInEndsInDays === 0
                                ? gt`sign-in ends today`
                                : gt`${plural({ count: model.signInEndsInDays }, { one: part`sign-in ends in ${{ count: model.signInEndsInDays }} day`, other: part`sign-in ends in ${{ count: model.signInEndsInDays }} days` })}`}
                            </span>
                          ) : null,
                        ],
                        [
                          "checked",
                          model.usageStale && account.usageCheckedAt ? (
                            <span>{gt`checked ${{ time: formatTime(account.usageCheckedAt) }}`}</span>
                          ) : null,
                        ],
                      ] as const
                    )
                      .filter(([, part]) => part !== null)
                      .map(([key, part], index, parts) => (
                        // Each item carries the dot after it, so a wrapped line never starts with one.
                        <span key={key} className="inline-flex min-w-0 items-center gap-1.5">
                          {part}
                          {index < parts.length - 1 ? <span aria-hidden>·</span> : null}
                        </span>
                      ))}
                  </div>
                  {showFlow(renewId) ? (
                    <div className="mt-2">
                      <ProviderAuthenticationSection
                        environmentId={environmentId}
                        environmentLabel={environmentLabel}
                        instanceId={instanceId}
                        provider={provider}
                        readOnly={readOnly}
                        connection={{
                          id: renewId,
                          name: account.name,
                          description: null,
                          type: "connection",
                        }}
                      />
                    </div>
                  ) : null}
                </div>
                <div className="flex items-center gap-1">
                  {actionLabel ? (
                    <Button
                      size="xs"
                      variant={
                        model.action === "sign-in-again" && account.active ? "default" : "outline"
                      }
                      disabled={actionDisabled}
                      aria-label={`${actionLabel} ${account.name}`}
                      onClick={async () => {
                        if (model.action === "use") requestUse(account);
                        else if (model.action === "cancel") {
                          if (auth?.flowId)
                            outcome(
                              await cancel({
                                environmentId,
                                input: { instanceId, flowId: auth.flowId },
                              }),
                              gt`Couldn't cancel the sign-in`,
                            );
                        } else void signIn(renewId);
                      }}
                    >
                      {actionLabel}
                    </Button>
                  ) : null}
                  {items.length === 0 ? (
                    // Holds the menu's place, so the switches keep one column under their caption.
                    <span aria-hidden className="size-7 shrink-0 sm:size-6" />
                  ) : (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt`${{ name: account.name }} options`}
                          />
                        }
                      >
                        <MoreVertical />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        {items.map((item) => (
                          <Fragment key={item.id}>
                            {item.separatorBefore ? <MenuSeparator /> : null}
                            <MenuItem
                              variant={item.destructive ? "destructive" : "default"}
                              disabled={item.disabled ?? false}
                              onClick={() => void onMenu(account, item.id)}
                            >
                              {item.label}
                            </MenuItem>
                          </Fragment>
                        ))}
                      </MenuPopup>
                    </Menu>
                  )}
                  <Switch
                    size="sm"
                    checked={account.autoSwitch}
                    disabled={readOnly || snapshot.switching !== null || flowActive}
                    onCheckedChange={async (enabled) =>
                      outcome(
                        await setAutoSwitch({
                          environmentId,
                          input: { instanceId, accountId: account.id, enabled },
                        }),
                        gt`Couldn't change automatic switching`,
                      )
                    }
                    aria-label={gt`${{ name: account.name }} in automatic switching`}
                  />
                </div>
                {account.usageLimits && account.usageLimits.windows.length > 0 ? (
                  // Own grid row under the text, so every account's bars start and end at the same place.
                  <div
                    className={cn(
                      "col-span-2 col-start-2 max-w-xl",
                      model.usageStale && "opacity-60",
                    )}
                  >
                    <LimitWindows
                      driver={provider.driver}
                      windows={account.usageLimits.windows}
                      now={now}
                    />
                  </div>
                ) : null}
              </div>
            );
          })}
          {addOpen || showFlow(PROVIDER_ACCOUNT_ADD_METHOD_ID) ? (
            <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 px-3 py-3 sm:px-4">
              <span
                aria-hidden
                className="grid size-7 shrink-0 place-items-center rounded-full border border-dashed text-muted-foreground"
              >
                <PlusIcon className="size-3.5" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium">
                  <T>New account</T>
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  <T>
                    Claude's page signs in the account your browser is using. To add a different
                    account, open the link in a private window.
                  </T>
                </p>
                <ProviderAuthenticationSection
                  environmentId={environmentId}
                  environmentLabel={environmentLabel}
                  instanceId={instanceId}
                  provider={provider}
                  readOnly={readOnly}
                  connection={{
                    id: PROVIDER_ACCOUNT_ADD_METHOD_ID,
                    name: gt`New account`,
                    description: null,
                    type: "connection",
                  }}
                />
                {flowActive ? null : (
                  <Button size="xs" variant="ghost" onClick={() => setAddOpen(false)}>
                    <T>Close</T>
                  </Button>
                )}
              </div>
            </div>
          ) : null}
        </SettingsGroup>
      )}
      {accountSwitch.dialog}
    </SettingsSection>
  );
}
