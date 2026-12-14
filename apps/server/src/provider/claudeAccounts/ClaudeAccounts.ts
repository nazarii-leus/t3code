import {
  ProviderAccountsError,
  type ProviderAccount,
  type ProviderAccountSwitchEntry,
  type ProviderAccountsSnapshot,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { ProviderAccountsController } from "@t3tools/provider-core/server/driver";

import { windowLimitsModel } from "../claudeUsageLimits.ts";

import {
  ClaudeAccountStoreError,
  describeLogin,
  makeClaudeAccountStore,
  type ClaudeAccountStore,
  type ClaudeLocks,
} from "./ClaudeAccountStore.ts";

/** Claude versions whose lock files and login keys step 1 measured (2.1.328), and later 2.1 patches. */
const claudeVersionSupportsSwitching = (version: string | null | undefined): boolean => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match !== null && match[1] === "2" && match[2] === "1" && Number(match[3]) >= 328;
};

const INACTIVE_PROBE_TTL_MS = 15 * 60_000;
const PROBE_BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 900_000];
const MAX_PARALLEL_PROBES = 2;
const AUTO_SWITCH_CAP_PER_HOUR = 5;
const HOUR_MS = 3_600_000;
const HISTORY_LIMIT = 20;

const JsonValue = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(JsonValue);
// Claude writes its profile indented by two spaces.
const encodeProfile = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
let scratchCount = 0;

interface IndexEntry {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
  readonly organizationUuid: string | null;
  readonly organizationName: string | null;
  readonly organizationKind: ProviderAccount["organizationKind"];
  readonly plan: string | null;
  readonly autoSwitch: boolean;
  readonly addedAt: string;
}

interface StoreIndex {
  readonly version: 1;
  readonly accounts: ReadonlyArray<IndexEntry>;
  readonly history: ReadonlyArray<ProviderAccountSwitchEntry>;
  readonly autoSwitchLog: ReadonlyArray<string>;
  readonly pausedUntil: string | null;
  /** accountId -> windowId -> resetAt */
  readonly limitedUntil: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

const EMPTY_INDEX: StoreIndex = {
  version: 1,
  accounts: [],
  history: [],
  autoSwitchLog: [],
  pausedUntil: null,
  limitedUntil: {},
};

interface ProbeState {
  readonly usageLimits: ServerProviderUsageLimits | null;
  readonly usageCheckedAt: string | null;
  readonly usageError: string | null;
  readonly state: ProviderAccount["state"];
  readonly stateMessage: string | null;
  readonly nextProbeAt: number;
  readonly failures: number;
  readonly probing: boolean;
}

const EMPTY_PROBE: ProbeState = {
  usageLimits: null,
  usageCheckedAt: null,
  usageError: null,
  state: "ready",
  stateMessage: null,
  nextProbeAt: 0,
  failures: 0,
  probing: false,
};

export interface StoredAccountProbe {
  readonly usageLimits: ServerProviderUsageLimits | undefined;
}

export type SwitchInitiator = ProviderAccountSwitchEntry["initiator"];

const claudePlanLabel = (
  subscriptionType: string | undefined,
  rateLimitTier: string | undefined,
): string | null => {
  const tier = rateLimitTier?.toLowerCase() ?? "";
  const kind = subscriptionType?.toLowerCase().replace(/[\s_-]+/g, "") ?? "";
  const base = kind.includes("team")
    ? "Team"
    : kind.includes("enterprise")
      ? "Enterprise"
      : kind.includes("pro")
        ? "Pro"
        : kind.includes("max")
          ? "Max"
          : kind
            ? kind[0]!.toUpperCase() + kind.slice(1)
            : null;
  const size = tier.includes("20x") ? "20x" : tier.includes("5x") ? "5x" : null;
  if (!base) return null;
  if (!size) return base;
  return base === "Max" ? `Max ${size}` : `${base} Max ${size}`;
};

const organizationKindOf = (type: unknown): ProviderAccount["organizationKind"] => {
  const value = typeof type === "string" ? type.toLowerCase() : "";
  if (value.includes("enterprise")) return "enterprise";
  if (value.includes("team")) return "team";
  return value ? "personal" : null;
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

const exhaustedWindow = (
  limits: ServerProviderUsageLimits | null | undefined,
  now: number,
  models: ReadonlyArray<string> = [],
) =>
  (limits?.windows ?? []).find(
    (window) =>
      window.usedPercent >= 100 &&
      // Claude names a model's own weekly allowance in its id, not in modelIds.
      (models.length === 0 ||
        models.some((model) =>
          window.modelIds === undefined
            ? windowLimitsModel(window, model)
            : window.modelIds.includes(model),
        )) &&
      (window.resetsAt === undefined || Date.parse(window.resetsAt) > now),
  );

const MINUTE_MS = 60_000;
/** The latest reset of the usage limits that keep an account out at `now`, if any. */
const limitInForce = (marks: Readonly<Record<string, string>> | undefined, now: number) =>
  Object.values(marks ?? {})
    .filter((resetAt) => Date.parse(resetAt) > now)
    .toSorted()
    .at(-1);
// A limit's reset is the reset of the window it filled; they differ by under a second.
const sameReset = (left: string, right: string) =>
  Math.abs(Date.parse(left) - Date.parse(right)) <= MINUTE_MS;
/**
 * An account's reading with room in every window, none of which resets when a limit does, shows
 * that limit was another account's.
 */
const contradicts = (
  limits: ServerProviderUsageLimits | null | undefined,
  resetAt: string,
  now: number,
) => {
  const windows = limits?.windows ?? [];
  return (
    windows.length > 0 &&
    !exhaustedWindow(limits, now) &&
    !windows.some((window) => window.resetsAt !== undefined && sameReset(window.resetsAt, resetAt))
  );
};

const accountHasRoom = (
  account: ProviderAccount,
  limitedUntil: StoreIndex["limitedUntil"],
  now: number,
  models: ReadonlyArray<string>,
) =>
  account.state === "ready" &&
  !limitInForce(limitedUntil[account.id], now) &&
  !exhaustedWindow(account.usageLimits, now, models) &&
  (account.models === null || models.every((model) => account.models?.includes(model)));

/** The candidate of the automatic switch (plan 5.7): room for every model in use, soonest weekly reset first. */
export const pickAccountSwitchTarget = (input: {
  readonly accounts: ReadonlyArray<ProviderAccount>;
  readonly limitedUntil: StoreIndex["limitedUntil"];
  readonly now: number;
  readonly modelsInUse: ReadonlyArray<string>;
  readonly windowId: string | null;
}): ProviderAccount | undefined => {
  const weeklyReset = (account: ProviderAccount) =>
    (account.usageLimits?.windows ?? [])
      .filter((window) => window.kind === "weekly" && window.modelIds === undefined)
      .map((window) => (window.resetsAt ? Date.parse(window.resetsAt) : Number.POSITIVE_INFINITY))
      .at(0) ?? Number.POSITIVE_INFINITY;
  const room = (account: ProviderAccount) => {
    const windows = account.usageLimits?.windows ?? [];
    const window = windows.find((candidate) => candidate.id === input.windowId) ?? windows[0];
    return window ? 100 - window.usedPercent : 0;
  };
  return (
    input.accounts
      .filter(
        (account) =>
          !account.active &&
          account.autoSwitch &&
          (account.usageLimits?.windows.length ?? 0) > 0 &&
          accountHasRoom(account, input.limitedUntil, input.now, input.modelsInUse),
      )
      // An account whose last check failed has room only as far as an older reading says.
      .toSorted(
        (a, b) =>
          Number(a.usageError !== null) - Number(b.usageError !== null) ||
          weeklyReset(a) - weeklyReset(b) ||
          room(b) - room(a),
      )
      .at(0)
  );
};

export interface ClaudeAccountsOptions {
  readonly instanceId: ProviderInstanceId;
  /** The Claude folder all sessions use. */
  readonly folder: string;
  /** The folder's `.claude.json` (for ~/.claude it is ~/.claude.json). */
  readonly profileFile: string;
  readonly storeDir: string;
  readonly platform: NodeJS.Platform;
  readonly locks?: ClaudeLocks;
  /** Usage and models of a stored account, checked with Claude itself in its store folder. */
  readonly probeStored: (
    accountDir: string,
  ) => Effect.Effect<StoredAccountProbe, ClaudeAccountStoreError>;
  /** A `claude` command with CLAUDE_CONFIG_DIR set to `configDir`. */
  readonly runClaude: (
    configDir: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly code: number }, ClaudeAccountStoreError>;
  readonly activeSnapshot: Effect.Effect<ServerProvider>;
  readonly refreshActive: Effect.Effect<void>;
  /**
   * Set while a switch runs and until the new account's usage was read: usage events of requests the
   * old account sent must not land on the new one.
   */
  readonly usageQuiet?: Ref.Ref<boolean>;
}

export interface ClaudeAccounts {
  readonly snapshot: Effect.Effect<ProviderAccountsSnapshot>;
  readonly changes: Stream.Stream<ProviderAccountsSnapshot>;
  readonly refresh: Effect.Effect<void>;
  readonly use: (
    accountId: string,
    initiator: SwitchInitiator,
  ) => Effect.Effect<ProviderAccountsSnapshot, ProviderAccountsError>;
  readonly remove: (
    accountId: string,
  ) => Effect.Effect<ProviderAccountsSnapshot, ProviderAccountsError>;
  readonly rename: (
    accountId: string,
    name: string,
  ) => Effect.Effect<ProviderAccountsSnapshot, ProviderAccountsError>;
  readonly setAutoSwitch: (
    accountId: string,
    enabled: boolean,
  ) => Effect.Effect<ProviderAccountsSnapshot, ProviderAccountsError>;
  readonly checkUsage: (
    accountId: string | null,
  ) => Effect.Effect<ProviderAccountsSnapshot, ProviderAccountsError>;
  readonly resumeAutoSwitch: Effect.Effect<ProviderAccountsSnapshot, ProviderAccountsError>;
  readonly switchForLimit: ProviderAccountsController["switchForLimit"];
  readonly adoptSignIn: (
    scratchDir: string,
    expectedId: string | null,
  ) => Effect.Effect<string, ProviderAccountsError>;
  readonly activeId: Effect.Effect<string | null>;
  readonly whileActive: ProviderAccountsController["whileActive"];
  readonly newScratchDir: Effect.Effect<string, ProviderAccountsError>;
  readonly removeScratchDir: (dir: string) => Effect.Effect<void>;
}

export const makeClaudeAccounts = Effect.fn("ClaudeAccounts.make")(function* (
  options: ClaudeAccountsOptions,
): Effect.fn.Return<ClaudeAccounts, never, FileSystem.FileSystem | Path.Path | Scope.Scope> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const store: ClaudeAccountStore = yield* makeClaudeAccountStore({
    folder: options.folder,
    storeDir: options.storeDir,
    ...(options.locks ? { locks: options.locks } : {}),
  });
  const indexFile = path.join(options.storeDir, "index.json");
  const failure = (operation: string, detail: string) =>
    new ProviderAccountsError({ instanceId: options.instanceId, operation, detail });
  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  /** A missing file is empty; an unreadable one is an error the caller decides about. */
  const readJsonFile = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")),
      Effect.flatMap(decodeJson),
      Effect.map(asRecord),
    );
  // An unreadable index is kept aside, never overwritten, and the list is rebuilt from the logins.
  const loadedIndex = yield* readJsonFile(indexFile).pipe(
    Effect.catch((cause) =>
      Effect.gen(function* () {
        const aside = `${indexFile}.unreadable-${yield* nowMs}`;
        yield* fileSystem.rename(indexFile, aside).pipe(
          Effect.tapError((renameCause) =>
            Effect.logWarning("Could not set the unreadable account index aside.", {
              indexFile,
              cause: renameCause,
            }),
          ),
          Effect.ignore,
        );
        yield* Effect.logWarning("The Claude account index was unreadable; it was set aside.", {
          aside,
          cause,
        });
        return {};
      }),
    ),
  );
  const index = yield* Ref.make<StoreIndex>({
    ...EMPTY_INDEX,
    ...(loadedIndex as Partial<StoreIndex>),
  });
  const indexLock = yield* Semaphore.make(1);
  /** Read-modify-write of the index, one at a time; memory changes only when the file did. */
  const updateIndex = (update: (current: StoreIndex) => StoreIndex) =>
    indexLock.withPermits(1)(
      Effect.gen(function* () {
        const next = update(yield* Ref.get(index));
        yield* store.writeJson(indexFile, next as unknown as Record<string, unknown>);
        yield* Ref.set(index, next);
        return next;
      }),
    );
  /**
   * For bookkeeping nobody waits on (history, limits, the hourly cap): memory always takes the change,
   * so the cap and the limits keep working this run; a failed write is logged.
   */
  const updateIndexQuietly = (update: (current: StoreIndex) => StoreIndex) =>
    indexLock.withPermits(1)(
      Effect.gen(function* () {
        const next = update(yield* Ref.get(index));
        yield* Ref.set(index, next);
        yield* store.writeJson(indexFile, next as unknown as Record<string, unknown>).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not write the Claude account index.", { indexFile, cause }),
          ),
          Effect.ignore,
        );
      }),
    );
  const probes = yield* Ref.make<ReadonlyMap<string, ProbeState>>(new Map());
  const runtime = yield* Ref.make<{
    readonly switching: ProviderAccountsSnapshot["switching"];
    readonly lastError: ProviderAccountsSnapshot["lastError"];
  }>({ switching: null, lastError: null });
  const switchLock = yield* Semaphore.make(1);
  const readProfile = (file: string) =>
    readJsonFile(file).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not read a Claude account profile.", { file, cause }),
      ),
      Effect.orElseSucceed((): Record<string, unknown> => ({})),
      Effect.map((json) => asRecord(json.oauthAccount)),
    );
  const usageQuiet = options.usageQuiet ?? (yield* Ref.make(false));
  // The active account as last seen, so a login changed outside T3 gets a history entry.
  const lastActive = yield* Ref.make<string | null | undefined>(undefined);
  // One Claude process per store folder: probes, switches and removal of an account take turns.
  const accountPermits = new Map<string, Semaphore.Semaphore>();
  const permitOf = (id: string) => {
    const existing = accountPermits.get(id);
    if (existing) return existing;
    const created = Semaphore.makeUnsafe(1);
    accountPermits.set(id, created);
    return created;
  };
  const activeLogin = store.activeLogin.pipe(Effect.orElseSucceed(() => undefined));
  const storedLogin = (id: string) =>
    store.storedLogin(id).pipe(Effect.orElseSucceed(() => undefined));

  /** A fresh reading of an account drops the limits charged to it that the reading contradicts. */
  const dropContradictedLimits = Effect.fn("ClaudeAccounts.dropContradictedLimits")(function* (
    accountId: string,
    limits: ServerProviderUsageLimits | null | undefined,
  ) {
    const now = yield* nowMs;
    const own = (resetAt: string) => !contradicts(limits, resetAt, now);
    const marks = (yield* Ref.get(index)).limitedUntil[accountId] ?? {};
    if (Object.values(marks).every(own)) return;
    yield* updateIndexQuietly((latest) => {
      const { [accountId]: previous = {}, ...others } = latest.limitedUntil;
      const kept = Object.fromEntries(
        Object.entries(previous).filter(([, resetAt]) => own(resetAt)),
      );
      return {
        ...latest,
        limitedUntil: Object.keys(kept).length > 0 ? { ...others, [accountId]: kept } : others,
      };
    });
  });

  const uniqueName = (wanted: string, taken: ReadonlyArray<string>) => {
    if (!taken.includes(wanted)) return wanted;
    let n = 2;
    while (taken.includes(`${wanted} ${n}`)) n++;
    return `${wanted} ${n}`;
  };

  // Entries whose own profile was read for a missing organization kind, once per process.
  const kindLookedUp = new Set<string>();
  /** Brings the index in line with the logins that exist: the folder's and the store's. */
  const syncIndex = Effect.fn("ClaudeAccounts.syncIndex")(function* () {
    const current = yield* Ref.get(index);
    const active = yield* activeLogin;
    const storedIds = yield* store.storedIds.pipe(Effect.orElseSucceed((): string[] => []));
    const additions: IndexEntry[] = [];
    const known = new Set(current.accounts.map((entry) => entry.id));
    const candidates = [
      ...(active ? [{ id: active.accountId, profile: options.profileFile, login: active }] : []),
      ...storedIds.map((id) => ({ id, profile: path.join(store.accountDir(id), ".claude.json") })),
    ];
    for (const candidate of candidates) {
      if (known.has(candidate.id)) continue;
      const login = "login" in candidate ? candidate.login : yield* storedLogin(candidate.id);
      if (!login) continue;
      const profile = yield* readProfile(candidate.profile);
      const organizationKind = organizationKindOf(profile.organizationType ?? profile.billingType);
      const plan = claudePlanLabel(login.subscriptionType, login.rateLimitTier);
      const organizationName = text(profile.organizationName);
      const wanted =
        (organizationKind === "team" || organizationKind === "enterprise"
          ? organizationName
          : null) ??
        plan ??
        "Claude account";
      additions.push({
        id: candidate.id,
        name: uniqueName(
          wanted,
          [...current.accounts, ...additions].map((entry) => entry.name),
        ),
        email: text(profile.emailAddress),
        organizationUuid: login.organizationUuid,
        organizationName,
        organizationKind,
        plan,
        autoSwitch: true,
        addedAt: yield* nowIso,
      });
      known.add(candidate.id);
    }
    // Accounts folded in from older versions have no kind; their own profile has it.
    const kinds = new Map<string, NonNullable<IndexEntry["organizationKind"]>>();
    for (const entry of current.accounts) {
      if (entry.organizationKind !== null || kindLookedUp.has(entry.id)) continue;
      const file = candidates.find((candidate) => candidate.id === entry.id)?.profile;
      if (!file) continue;
      const profile = yield* readProfile(file);
      const matches = text(profile.organizationUuid) === entry.organizationUuid;
      // After a switch the folder's profile can still describe the previous account: read it again next time.
      if (!matches && file === options.profileFile) continue;
      kindLookedUp.add(entry.id);
      const kind = matches
        ? organizationKindOf(profile.organizationType ?? profile.billingType)
        : null;
      if (kind) kinds.set(entry.id, kind);
    }
    if (additions.length > 0 || kinds.size > 0) {
      yield* updateIndexQuietly((latest) => ({
        ...latest,
        accounts: [
          ...latest.accounts.map((entry) => {
            const kind = kinds.get(entry.id);
            return entry.organizationKind === null && kind
              ? { ...entry, organizationKind: kind }
              : entry;
          }),
          ...additions.filter((entry) => !latest.accounts.some((known) => known.id === entry.id)),
        ],
      }));
    }
  });

  const snapshotRef = yield* SubscriptionRef.make<ProviderAccountsSnapshot>({
    supported: false,
    unsupportedReason: null,
    accounts: [],
    switching: null,
    lastError: null,
    autoSwitch: { targetId: null, blockedReason: null, pausedUntil: null },
    history: [],
  });

  const supportReason = (version: string | null) =>
    options.platform === "darwin"
      ? "On macOS Claude keeps its login in the keychain, so T3 manages one Claude account here."
      : options.platform === "win32"
        ? "Signing in from T3 isn't available on Windows yet, so T3 manages one Claude account here."
        : version && !claudeVersionSupportsSwitching(version)
          ? `Switching is off for Claude ${version} until it is checked. Update T3.`
          : null;

  const render = Effect.fn("ClaudeAccounts.render")(function* () {
    const current = yield* Ref.get(index);
    const probeStates = yield* Ref.get(probes);
    const active = yield* activeLogin;
    const activeProvider = yield* options.activeSnapshot;
    const now = yield* nowMs;
    const reason = supportReason(activeProvider.version ?? null);
    const models =
      activeProvider.models.length > 0 ? activeProvider.models.map((model) => model.slug) : null;
    const accounts: ProviderAccount[] = [];
    for (const entry of current.accounts) {
      const isActive = active?.accountId === entry.id;
      const login = isActive ? active : yield* storedLogin(entry.id);
      const probe = probeStates.get(entry.id);
      const usageLimits = isActive
        ? (activeProvider.usageLimits ?? null)
        : (probe?.usageLimits ?? null);
      const limited = limitInForce(current.limitedUntil[entry.id], now);
      const state: ProviderAccount["state"] = !login
        ? "signed-out"
        : isActive && activeProvider.auth.status === "unauthenticated"
          ? "expired"
          : isActive
            ? "ready"
            : (probe?.state ?? "ready");
      accounts.push({
        id: entry.id,
        name: entry.name,
        email: entry.email,
        organizationUuid: entry.organizationUuid,
        organizationName: entry.organizationName,
        organizationKind: entry.organizationKind,
        plan:
          (login ? claudePlanLabel(login.subscriptionType, login.rateLimitTier) : null) ??
          entry.plan,
        active: isActive,
        state,
        stateMessage: isActive ? null : (probe?.stateMessage ?? null),
        signInEndsAt: login?.signInEndsAt ?? null,
        autoSwitch: entry.autoSwitch,
        // Claude Code offers the same models to every login; for one not signed in it only names
        // its picker's entries ("opus"), not the model ids threads use.
        models,
        usageLimits,
        usageCheckedAt: isActive
          ? (usageLimits?.checkedAt ?? null)
          : (probe?.usageCheckedAt ?? null),
        usageError: isActive ? null : (probe?.usageError ?? null),
        ...(limited ? { limitedUntil: limited } : {}),
      });
    }
    const { switching, lastError } = yield* Ref.get(runtime);
    const paused = current.pausedUntil !== null && Date.parse(current.pausedUntil) > now;
    const ready = accounts.filter((account) => account.state === "ready");
    const target = pickAccountSwitchTarget({
      accounts,
      limitedUntil: current.limitedUntil,
      now,
      modelsInUse: [],
      windowId: null,
    });
    const blockedReason: ProviderAccountsSnapshot["autoSwitch"]["blockedReason"] = paused
      ? "paused"
      : ready.length < 2
        ? "one_account"
        : target
          ? null
          : "no_candidate";
    return {
      supported: reason === null,
      unsupportedReason: reason,
      accounts,
      switching,
      lastError,
      autoSwitch: {
        targetId: blockedReason === null ? (target?.id ?? null) : null,
        blockedReason,
        pausedUntil: paused ? current.pausedUntil : null,
      },
      history: current.history,
    } satisfies ProviderAccountsSnapshot;
  });

  const publish = render().pipe(Effect.flatMap((next) => SubscriptionRef.set(snapshotRef, next)));
  /** A login that changed outside T3 (`claude auth login` in a terminal) is a history entry. */
  const noteOutsideChange = Effect.gen(function* () {
    if ((yield* Ref.get(runtime)).switching) return;
    const active = (yield* activeLogin)?.accountId ?? null;
    const previous = yield* Ref.getAndSet(lastActive, active);
    if (previous === undefined || active === null || previous === active) return;
    const at = yield* nowIso;
    yield* updateIndexQuietly((latest) => ({
      ...latest,
      history: [
        {
          at,
          fromId: previous,
          toId: active,
          fromName: nameOf(latest, previous ?? undefined),
          toName: nameOf(latest, active) ?? "Claude account",
          reason: "outside" as const,
          window: null,
          initiator: { clientId: null, kind: "server" as const },
        },
        ...latest.history,
      ].slice(0, HISTORY_LIMIT),
    }));
  });
  const refresh = syncIndex().pipe(Effect.andThen(noteOutsideChange), Effect.andThen(publish));

  const setProbe = (id: string, update: (previous: ProbeState) => ProbeState) =>
    Ref.update(probes, (map) => new Map(map).set(id, update(map.get(id) ?? EMPTY_PROBE)));

  /** Checks a stored account; skipped while its folder is busy (another probe, a switch, removal). */
  const probeOne = (id: string) =>
    permitOf(id).withPermitsIfAvailable(1)(
      probeNow(id).pipe(
        Effect.onInterrupt(() => setProbe(id, (previous) => ({ ...previous, probing: false }))),
      ),
    );
  const probeNow = Effect.fn("ClaudeAccounts.probe")(function* (id: string) {
    const start = yield* nowMs;
    yield* setProbe(id, (previous) => ({
      ...previous,
      probing: true,
      nextProbeAt: start + INACTIVE_PROBE_TTL_MS,
    }));
    const result = yield* options.probeStored(store.accountDir(id)).pipe(Effect.result);
    const finished = yield* nowMs;
    if (result._tag === "Success") {
      yield* setProbe(id, () => ({
        usageLimits: result.success.usageLimits ?? null,
        usageCheckedAt: isoOf(finished),
        usageError: result.success.usageLimits ? null : "no usage returned",
        state: "ready",
        stateMessage: null,
        nextProbeAt: finished + INACTIVE_PROBE_TTL_MS,
        failures: 0,
        probing: false,
      }));
      yield* dropContradictedLimits(id, result.success.usageLimits);
    } else {
      const message = result.failure.detail;
      // The probe reports text only; these words are how Claude says the login is no longer valid.
      const authFailure = /auth|401|token|log ?in|invalid_grant|credential/i.test(message);
      yield* Effect.logWarning("Could not check a stored Claude account.", {
        accountId: id,
        message,
        treatedAsExpired: authFailure,
      });
      yield* setProbe(id, (previous) => {
        const failures = previous.failures + 1;
        return {
          ...previous,
          usageError: authFailure ? null : message.slice(0, 300),
          state: authFailure ? "expired" : previous.state,
          nextProbeAt:
            finished + PROBE_BACKOFF_MS[Math.min(failures, PROBE_BACKOFF_MS.length) - 1]!,
          failures,
          probing: false,
        };
      });
    }
    yield* publish;
  });

  const dueProbes = Effect.fn("ClaudeAccounts.dueProbes")(function* () {
    if ((yield* Ref.get(runtime)).switching) return;
    const now = yield* nowMs;
    const current = yield* Ref.get(index);
    const states = yield* Ref.get(probes);
    const running = [...states.values()].filter((state) => state.probing).length;
    const active = yield* activeLogin;
    const due: string[] = [];
    for (const entry of current.accounts) {
      if (entry.id === active?.accountId) continue;
      const state = states.get(entry.id);
      if (state?.probing || (state && state.nextProbeAt > now)) continue;
      if (yield* storedLogin(entry.id)) due.push(entry.id);
    }
    // At most two at once; the rest wait for the next tick, which staggers them.
    for (const id of due.slice(0, Math.max(0, MAX_PARALLEL_PROBES - running))) {
      yield* Effect.forkIn(probeOne(id).pipe(Effect.ignore), scope);
    }
  });

  const nameOf = (current: StoreIndex, id: string | undefined) =>
    current.accounts.find((entry) => entry.id === id)?.name ?? null;

  const storedProfile = (id: string) => path.join(store.accountDir(id), ".claude.json");
  const profileAccountId = (profile: Record<string, unknown>) => {
    const account = asRecord(profile.oauthAccount);
    const accountUuid = text(account.accountUuid);
    const organizationUuid = text(account.organizationUuid);
    return accountUuid && organizationUuid ? `${accountUuid}.${organizationUuid}` : null;
  };
  /**
   * Claude's own sign-in also writes the account into the folder's profile, and Claude answers usage
   * and organization for the account named there; a switch does the same. The rest of the file is
   * Claude's: a write Claude made meanwhile is read again before this one replaces the file.
   */
  const moveProfile = Effect.fn("ClaudeAccounts.moveProfile")(function* (
    fromId: string | null,
    toId: string,
  ) {
    const incoming = yield* readJsonFile(storedProfile(toId));
    if (profileAccountId(incoming) !== toId) {
      return yield* failure("switch", "No saved profile names this account.");
    }
    const pending = `${options.profileFile}.t3-${process.pid}`;
    // A missing profile is written new; an empty one is still being written.
    const readFolderProfile = fileSystem
      .readFileString(options.profileFile)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    for (let attempt = 0; attempt < 5; attempt++) {
      const original = yield* readFolderProfile;
      const decoded = yield* decodeJson(original ?? "{}").pipe(Effect.option);
      if (decoded._tag === "None") {
        // Claude is half way through writing it: read it again a moment later.
        yield* Effect.sleep("100 millis");
        continue;
      }
      const folderProfile = asRecord(decoded.value);
      if (fromId && profileAccountId(folderProfile) === fromId) {
        const kept = yield* readJsonFile(storedProfile(fromId));
        yield* store.writeJson(storedProfile(fromId), {
          ...kept,
          oauthAccount: folderProfile.oauthAccount,
        });
      }
      const replaced = yield* Effect.gen(function* () {
        yield* fileSystem.writeFileString(
          pending,
          yield* encodeProfile({ ...folderProfile, oauthAccount: incoming.oauthAccount }),
          { mode: 0o600 },
        );
        if ((yield* readFolderProfile) !== original) return false;
        yield* fileSystem.rename(pending, options.profileFile);
        return true;
      }).pipe(Effect.ensuring(fileSystem.remove(pending, { force: true }).pipe(Effect.ignore)));
      if (replaced) return;
    }
    return yield* failure("switch", "Claude kept writing its profile.");
  });

  /** Runs the switch; the caller holds `switchLock`. A caller that leaves early clears the flags. */
  const switchNow = (
    targetId: string,
    reason: ProviderAccountSwitchEntry["reason"],
    window: string | null,
    initiator: SwitchInitiator,
  ) =>
    runSwitch(targetId, reason, window, initiator).pipe(
      Effect.onInterrupt(() =>
        Ref.update(runtime, (current) => ({ ...current, switching: null })).pipe(
          Effect.andThen(publish),
        ),
      ),
      // However the switch ends (also a defect), usage events count again.
      Effect.ensuring(Ref.set(usageQuiet, false)),
    );
  const runSwitch = Effect.fn("ClaudeAccounts.switchNow")(function* (
    targetId: string,
    reason: ProviderAccountSwitchEntry["reason"],
    window: string | null,
    initiator: SwitchInitiator,
  ) {
    const fromLogin = yield* activeLogin;
    yield* Ref.set(runtime, {
      switching: {
        fromId: fromLogin?.accountId ?? null,
        toId: targetId,
        startedAt: yield* nowIso,
        initiatorClientId: initiator.clientId,
      },
      lastError: null,
    });
    yield* Ref.set(usageQuiet, true);
    yield* publish;
    const permits = (effect: Effect.Effect<void, ClaudeAccountStoreError>) => {
      const target = permitOf(targetId).withPermits(1)(effect);
      return fromLogin ? permitOf(fromLogin.accountId).withPermits(1)(target) : target;
    };
    // Once the files start to move, the switch, its history entry and the flags finish even if the
    // caller leaves.
    const switched = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const outcome = yield* permits(store.switchTo(targetId)).pipe(Effect.result);
        const at = yield* nowIso;
        if (outcome._tag === "Failure") {
          yield* Ref.set(runtime, {
            switching: null,
            lastError: { at, message: outcome.failure.detail, toId: targetId },
          });
          return { _tag: "Failure" as const, detail: outcome.failure.detail };
        }
        yield* moveProfile(fromLogin?.accountId ?? null, targetId).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Claude's profile still describes the previous account.", {
              instanceId: options.instanceId,
              fromId: fromLogin?.accountId ?? null,
              targetId,
              file: options.profileFile,
              cause,
            }),
          ),
        );
        const entry: ProviderAccountSwitchEntry = {
          at,
          fromId: fromLogin?.accountId ?? null,
          toId: targetId,
          fromName: nameOf(yield* Ref.get(index), fromLogin?.accountId),
          toName: nameOf(yield* Ref.get(index), targetId) ?? "Claude account",
          reason,
          window,
          initiator,
        };
        yield* updateIndexQuietly((latest) => ({
          ...latest,
          history: [entry, ...latest.history].slice(0, HISTORY_LIMIT),
        }));
        yield* Ref.set(lastActive, targetId);
        yield* Ref.set(runtime, { switching: null, lastError: null });
        return { _tag: "Success" as const, entry };
      }),
    );
    if (switched._tag === "Failure") {
      yield* publish;
      return yield* failure("use", switched.detail);
    }
    const entry = switched.entry;
    // The account that just left is checked at once, so its row shows fresh usage.
    if (fromLogin)
      yield* setProbe(fromLogin.accountId, (previous) => ({ ...previous, nextProbeAt: 0 }));
    // Usage events count again once the new account's own usage was read.
    yield* options.refreshActive.pipe(Effect.timeout("30 seconds"), Effect.ignore);
    yield* publish;
    yield* dueProbes().pipe(Effect.ignore);
    return entry;
  });

  const use = Effect.fn("ClaudeAccounts.use")(function* (
    accountId: string,
    initiator: SwitchInitiator,
  ) {
    const snapshot = yield* render();
    if (!snapshot.supported) {
      return yield* failure(
        "use",
        snapshot.unsupportedReason ?? "Switching accounts isn't available here.",
      );
    }
    const account = snapshot.accounts.find((candidate) => candidate.id === accountId);
    if (!account) return yield* failure("use", "This account is no longer in the list.");
    if (account.active) return snapshot;
    if (account.state === "signed-out")
      return yield* failure("use", "Sign in to this account first.");
    yield* switchLock.withPermits(1)(
      Effect.gen(function* () {
        // Another request may have switched to it while this one waited.
        if ((yield* activeLogin)?.accountId === accountId) return;
        yield* switchNow(accountId, "manual", null, initiator);
      }),
    );
    return yield* render();
  });

  const mutateEntry = Effect.fn("ClaudeAccounts.mutateEntry")(function* (
    accountId: string,
    update: (entry: IndexEntry) => IndexEntry,
  ) {
    const current = yield* Ref.get(index);
    if (!current.accounts.some((entry) => entry.id === accountId)) {
      return yield* failure("update", "This account is no longer in the list.");
    }
    yield* updateIndex((latest) => ({
      ...latest,
      accounts: latest.accounts.map((entry) => (entry.id === accountId ? update(entry) : entry)),
    })).pipe(Effect.mapError((error) => failure("update", error.detail)));
    yield* publish;
    return yield* render();
  });

  const rename = Effect.fn("ClaudeAccounts.rename")(function* (accountId: string, name: string) {
    const trimmed = name.trim();
    const current = yield* Ref.get(index);
    if (current.accounts.some((entry) => entry.id !== accountId && entry.name === trimmed)) {
      return yield* failure("rename", `${trimmed} is already used.`);
    }
    return yield* mutateEntry(accountId, (entry) => ({ ...entry, name: trimmed }));
  });

  const setAutoSwitch = (accountId: string, enabled: boolean) =>
    mutateEntry(accountId, (entry) => ({ ...entry, autoSwitch: enabled }));

  // Under the switch lock and the account's permit, so no switch or probe uses the folder meanwhile.
  const remove = (accountId: string) =>
    switchLock.withPermits(1)(permitOf(accountId).withPermits(1)(removeNow(accountId)));
  const removeNow = Effect.fn("ClaudeAccounts.remove")(function* (accountId: string) {
    const snapshot = yield* render();
    const account = snapshot.accounts.find((candidate) => candidate.id === accountId);
    if (!account) return snapshot;
    if (account.active) return yield* failure("remove", "Switch to another account first.");
    const dir = store.accountDir(accountId);
    if (yield* fileSystem.exists(dir).pipe(Effect.orElseSucceed(() => false))) {
      // Revokes the login on Claude's side; deleting the folder below is what removes it here.
      yield* options.runClaude(dir, ["auth", "logout"]).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Claude could not sign out a removed account.", { accountId, cause }),
        ),
        Effect.ignore,
      );
      yield* fileSystem
        .remove(dir, { recursive: true, force: true })
        .pipe(Effect.mapError(() => failure("remove", "Could not delete the account's sign-in.")));
    }
    yield* updateIndex((latest) => ({
      ...latest,
      accounts: latest.accounts.filter((entry) => entry.id !== accountId),
    })).pipe(Effect.mapError((error) => failure("remove", error.detail)));
    yield* Ref.update(probes, (map) => {
      const next = new Map(map);
      next.delete(accountId);
      return next;
    });
    yield* publish;
    return yield* render();
  });

  const checkUsage = Effect.fn("ClaudeAccounts.checkUsage")(function* (accountId: string | null) {
    const active = yield* activeLogin;
    const current = yield* Ref.get(index);
    const ids = accountId === null ? current.accounts.map((entry) => entry.id) : [accountId];
    if (active && ids.includes(active.accountId)) yield* options.refreshActive.pipe(Effect.ignore);
    yield* Effect.forEach(
      ids.filter((id) => id !== active?.accountId),
      (id) => probeOne(id).pipe(Effect.ignore),
      { concurrency: MAX_PARALLEL_PROBES },
    );
    yield* publish;
    const snapshot = yield* render();
    // The rows show a stored account's failed check, not the active one's; a check of one says why.
    const row = snapshot.accounts.find((account) => account.id === accountId);
    const failed =
      accountId === null
        ? null
        : !row
          ? "This account is no longer listed."
          : row.state === "expired"
            ? "The sign-in expired. Sign in to this account again."
            : (row.usageError ??
              (row.usageLimits?.unavailable?.reason === "probeFailed"
                ? (row.usageLimits.unavailable.message ?? "Claude returned no usage.")
                : null));
    if (failed) return yield* failure("checkUsage", failed);
    return snapshot;
  });

  const resumeAutoSwitch = Effect.gen(function* () {
    yield* updateIndex((latest) => ({ ...latest, pausedUntil: null, autoSwitchLog: [] })).pipe(
      Effect.mapError((error) => failure("resume", error.detail)),
    );
    yield* publish;
    return yield* render();
  });

  const noteLimited = Effect.fn("ClaudeAccounts.noteLimited")(function* (
    accountId: string,
    windowId: string,
    resetAt: string,
  ) {
    yield* updateIndexQuietly((latest) => ({
      ...latest,
      limitedUntil: {
        ...latest.limitedUntil,
        [accountId]: { ...latest.limitedUntil[accountId], [windowId]: resetAt },
      },
    }));
    yield* publish;
  });

  /** The account that was active at `atMs`, walking back through the switches made since. */
  const activeAt = (history: StoreIndex["history"], currentId: string | null, atMs: number) => {
    let account = currentId;
    for (const entry of history) {
      // A switch at the failure's own instant came after it: the run used the account before.
      if (Date.parse(entry.at) < atMs) break;
      account = entry.fromId;
    }
    return account;
  };

  const switchForLimit = Effect.fn("ClaudeAccounts.switchForLimit")(function* (input: {
    readonly failedAt: string | null;
    readonly startedAt?: string | null;
    readonly windowId: string | null;
    readonly windowLabel: string | null;
    readonly resetAt: string | null;
    readonly modelsInUse: ReadonlyArray<string>;
  }) {
    return yield* switchLock.withPermits(1)(
      Effect.gen(function* () {
        const snapshot = yield* render();
        if (!snapshot.supported) return undefined;
        const now = yield* nowMs;
        const before = yield* Ref.get(index);
        const active = snapshot.accounts.find((account) => account.active);
        const failedMs = input.failedAt ? Date.parse(input.failedAt) : now;
        const activeAtFailure = activeAt(before.history, active?.id ?? null, failedMs);
        // A running Claude can answer with a login T3 has left since: the limit belongs to the
        // account active during the run that already holds the same reset, if one does.
        const { resetAt } = input;
        const holds = (id: string | null) =>
          id !== null &&
          resetAt !== null &&
          Object.values(before.limitedUntil[id] ?? {}).some((held) => sameReset(held, resetAt));
        const startedMs = input.startedAt ? Date.parse(input.startedAt) : failedMs;
        const activeDuringRun = [
          activeAt(before.history, active?.id ?? null, startedMs),
          ...before.history
            .filter((entry) => Date.parse(entry.at) >= startedMs && Date.parse(entry.at) < failedMs)
            .map((entry) => entry.toId),
        ];
        // After a switch during the run, of the accounts at its start and at its failure, the one
        // whose own reading allows the limit; with no switch, the account that ran, as before.
        const startId = activeDuringRun[0] ?? null;
        // Only a reading taken after the failure can tell that the limit is not an account's: one from
        // before it can predate the run filling that account up.
        const allows = (id: string | null) => {
          const account = snapshot.accounts.find((candidate) => candidate.id === id);
          const fresh =
            account?.usageCheckedAt != null && Date.parse(account.usageCheckedAt) > failedMs;
          return (
            id !== null &&
            resetAt !== null &&
            !(fresh && contradicts(account?.usageLimits, resetAt, now))
          );
        };
        const failedId =
          [activeAtFailure, ...activeDuringRun].find(holds) ??
          (startId !== activeAtFailure ? [activeAtFailure, startId].find(allows) : undefined) ??
          activeAtFailure;
        if (failedId && input.resetAt) {
          const key = input.windowId ?? "limit";
          if (before.limitedUntil[failedId]?.[key] !== input.resetAt) {
            yield* noteLimited(failedId, key, input.resetAt);
          }
        }
        const nameOfId = (id: string | null | undefined) =>
          before.accounts.find((entry) => entry.id === id)?.name ?? "Claude";
        const current = yield* Ref.get(index);
        // Right after a switch, the active probe may still be waiting for its first reading.
        if (
          active &&
          failedId &&
          active.id !== failedId &&
          accountHasRoom(active, current.limitedUntil, now, input.modelsInUse)
        ) {
          return { fromName: nameOfId(failedId), toName: active.name };
        }
        if (current.pausedUntil && Date.parse(current.pausedUntil) > now) return undefined;
        const rendered = yield* render();
        const target = pickAccountSwitchTarget({
          accounts: rendered.accounts,
          limitedUntil: current.limitedUntil,
          now,
          modelsInUse: input.modelsInUse,
          windowId: input.windowId,
        });
        if (!target) return undefined;
        const recent = current.autoSwitchLog.filter((at) => now - Date.parse(at) < HOUR_MS);
        if (recent.length >= AUTO_SWITCH_CAP_PER_HOUR) {
          yield* updateIndexQuietly((latest) => ({ ...latest, pausedUntil: isoOf(now + HOUR_MS) }));
          yield* publish;
          return undefined;
        }
        // Every attempt counts toward the hourly cap, so a target that keeps failing pauses switching.
        yield* updateIndexQuietly((latest) => ({
          ...latest,
          autoSwitchLog: [
            ...latest.autoSwitchLog.filter((at) => now - Date.parse(at) < HOUR_MS),
            isoOf(now),
          ],
        }));
        const switched = yield* switchNow(target.id, "usage_limit", input.windowLabel, {
          clientId: null,
          kind: "server",
        }).pipe(Effect.result);
        if (switched._tag === "Failure") {
          yield* Effect.logWarning("The automatic Claude account switch failed.", {
            fromId: failedId,
            toId: target.id,
            detail: switched.failure.detail,
          });
          return undefined;
        }
        return { fromName: nameOfId(failedId), toName: target.name };
      }),
    );
  });

  /**
   * Stores a sign-in and, when it is the active account, points Claude's profile at it. Returns the
   * account that was active before.
   */
  const installSignIn = Effect.fn("ClaudeAccounts.installSignIn")(function* (
    scratchDir: string,
    accountId: string,
    credentials: Record<string, unknown>,
  ) {
    const wasActive = (yield* activeLogin)?.accountId;
    yield* store
      .storeLogin(credentials)
      .pipe(Effect.mapError((error) => failure("signIn", error.detail)));
    // A login keeps its profile beside it, so its row has an email and organization, and a switch to
    // it can point Claude's profile at it.
    {
      const profileFile = path.join(scratchDir, ".claude.json");
      const profile = yield* readJsonFile(profileFile).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Could not read the profile of a new sign-in.", {
            accountId,
            file: profileFile,
            cause,
          }),
        ),
        Effect.orElseSucceed((): Record<string, unknown> => ({})),
      );
      // Without a profile the row shows no email; nothing is written that would hide that.
      if (profile.oauthAccount !== undefined)
        yield* store
          .writeJson(path.join(store.accountDir(accountId), ".claude.json"), {
            hasCompletedOnboarding: true,
            oauthAccount: profile.oauthAccount,
            userID: profile.userID,
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Could not save a stored account's profile.", { cause }),
            ),
            Effect.ignore,
          );
    }
    if (wasActive === undefined) {
      // The folder was empty, so this sign-in is now the active account.
      yield* Ref.set(lastActive, accountId);
    }
    if (wasActive === undefined || wasActive === accountId) {
      yield* moveProfile(null, accountId).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not point Claude's profile at the signed-in account.", {
            accountId,
            file: options.profileFile,
            cause,
          }),
        ),
      );
    }
    return wasActive;
  });

  /**
   * Takes over a login that a sign-in left in `scratchDir`: a new account is stored inactive (or
   * becomes active when none is), a known one gets the new login. Returns the flow's message.
   */
  const adoptSignIn = Effect.fn("ClaudeAccounts.adoptSignIn")(function* (
    scratchDir: string,
    expectedId: string | null,
  ) {
    const credentials = yield* readJsonFile(path.join(scratchDir, ".credentials.json")).pipe(
      Effect.mapError(() =>
        failure("signIn", "Could not read the sign-in Claude saved. Try again."),
      ),
    );
    const login = describeLogin(credentials);
    if (!login) return yield* failure("signIn", "Claude did not save a sign-in. Try again.");
    const before = yield* Ref.get(index);
    const known = before.accounts.some((entry) => entry.id === login.accountId);
    // A switch meanwhile would leave Claude's profile on the other account.
    const wasActive = yield* switchLock.withPermits(1)(
      installSignIn(scratchDir, login.accountId, credentials),
    );
    const pending = expectedId?.startsWith("pending:")
      ? before.accounts.find((entry) => entry.id === expectedId)
      : undefined;
    if (pending && !known) {
      // A migrated account without a login becomes this account, keeping its name and switch flag.
      yield* updateIndex((latest) => ({
        ...latest,
        accounts: latest.accounts.filter((entry) => entry.id !== pending.id),
      })).pipe(Effect.mapError((error) => failure("signIn", error.detail)));
    }
    yield* syncIndex();
    if (pending && !known) {
      yield* updateIndex((latest) => ({
        ...latest,
        accounts: latest.accounts.map((entry) =>
          entry.id === login.accountId
            ? { ...entry, name: pending.name, autoSwitch: pending.autoSwitch }
            : entry,
        ),
      })).pipe(Effect.mapError((error) => failure("signIn", error.detail)));
    }
    if (wasActive === undefined) {
      const at = yield* nowIso;
      yield* updateIndexQuietly((latest) => ({
        ...latest,
        history: [
          {
            at,
            fromId: null,
            toId: login.accountId,
            fromName: null,
            toName: nameOf(latest, login.accountId) ?? "Claude account",
            reason: "sign_in" as const,
            window: null,
            initiator: { clientId: null, kind: "server" as const },
          },
          ...latest.history,
        ].slice(0, HISTORY_LIMIT),
      }));
    }
    yield* setProbe(login.accountId, (previous) => ({
      ...previous,
      state: "ready",
      stateMessage: null,
      nextProbeAt: 0,
    }));
    if (wasActive === undefined || wasActive === login.accountId) {
      yield* options.refreshActive.pipe(Effect.ignore);
    }
    yield* publish;
    yield* dueProbes().pipe(Effect.ignore);
    const after = yield* Ref.get(index);
    const name = nameOf(after, login.accountId) ?? "Claude account";
    if (expectedId && !pending && expectedId !== login.accountId) {
      const expectedName = nameOf(before, expectedId) ?? "the expected account";
      return `Signed in as ${name}, not ${expectedName}. ${name} was ${known ? "renewed" : "added"}.`;
    }
    return known ? `Renewed the sign-in for ${name}.` : `Added ${name}.`;
  });

  const newScratchDir = Effect.gen(function* () {
    const dir = path.join(options.storeDir, `pending-${yield* nowMs}-${(scratchCount += 1)}`);
    yield* fileSystem
      .makeDirectory(dir, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(() => failure("signIn", "Could not prepare the sign-in folder.")));
    return dir;
  });

  yield* store.reconcile.pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Could not reconcile the Claude account store at start.", {
        storeDir: options.storeDir,
        cause,
      }),
    ),
    Effect.ignore,
  );
  const startLogin = yield* activeLogin;
  yield* Ref.set(lastActive, startLogin?.accountId ?? null);
  // A switch by an older version left Claude's profile describing the account that left.
  const startProfile = yield* readJsonFile(options.profileFile).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Could not read Claude's profile at start.", {
        file: options.profileFile,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => ({})),
  );
  if (startLogin && profileAccountId(startProfile) !== startLogin.accountId) {
    yield* moveProfile(null, startLogin.accountId).pipe(
      // What Claude reported for the active account came from the other account's profile.
      Effect.andThen(
        Effect.forkScoped(
          options.refreshActive.pipe(
            Effect.tapCause((cause) =>
              Effect.logWarning("Could not read the active Claude account again.", { cause }),
            ),
            Effect.ignore,
          ),
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Claude's profile still describes another account.", {
          accountId: startLogin.accountId,
          file: options.profileFile,
          cause,
        }),
      ),
    );
  }
  yield* refresh.pipe(Effect.ignore);
  // Stored accounts are checked in the background; the folder is watched for outside changes.
  yield* Effect.forkScoped(
    dueProbes().pipe(
      Effect.andThen(publish),
      Effect.ignore,
      Effect.repeat(Schedule.spaced("1 minute")),
    ),
  );
  yield* Effect.forkScoped(
    fileSystem.watch(options.folder).pipe(
      Stream.filter((event) => event.path.endsWith(".credentials.json")),
      Stream.debounce("1 second"),
      Stream.runForEach(() => refresh.pipe(Effect.ignore)),
      Effect.tapError((cause) =>
        Effect.logWarning("Stopped watching the Claude folder for sign-ins made outside T3.", {
          folder: options.folder,
          cause,
        }),
      ),
      Effect.ignore,
    ),
  );

  return {
    snapshot: SubscriptionRef.get(snapshotRef),
    changes: SubscriptionRef.changes(snapshotRef),
    refresh: refresh.pipe(Effect.ignore),
    use,
    remove,
    rename,
    setAutoSwitch,
    checkUsage,
    resumeAutoSwitch,
    switchForLimit,
    adoptSignIn,
    activeId: activeLogin.pipe(Effect.map((login) => login?.accountId ?? null)),
    // Claude's sign-out acts on whichever account is active: the one asked about, read under the
    // lock that every switch and sign-in takes.
    whileActive: (accountId, effect) =>
      switchLock.withPermits(1)(
        Effect.gen(function* () {
          if ((yield* activeLogin)?.accountId !== accountId) {
            return yield* failure(
              "signOut",
              "Another account is active now, so no account was signed out.",
            );
          }
          return yield* effect;
        }),
      ),
    newScratchDir,
    removeScratchDir: (dir) =>
      fileSystem.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
  } satisfies ClaudeAccounts;
});
