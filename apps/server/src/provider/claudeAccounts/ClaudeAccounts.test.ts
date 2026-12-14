import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAccount, type ServerProvider } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { makeClaudeAccounts, pickAccountSwitchTarget } from "./ClaudeAccounts.ts";
import { claudeUsageResponseToLimits } from "../claudeUsageLimits.ts";
import { ClaudeAccountStoreError } from "./ClaudeAccountStore.ts";
import type { StoredAccountProbe } from "./ClaudeAccounts.ts";

const NOW = Date.parse("2026-11-21T12:00:00.000Z");
const account = (
  id: string,
  windows: ReadonlyArray<{
    id: string;
    kind: "session" | "weekly";
    used: number;
    resetsAt?: string;
    modelIds?: string[];
  }>,
  overrides: Partial<ProviderAccount> = {},
): ProviderAccount => ({
  id,
  name: id,
  email: null,
  organizationUuid: null,
  organizationName: null,
  organizationKind: "personal",
  plan: "Max 20x",
  active: false,
  state: "ready",
  stateMessage: null,
  signInEndsAt: null,
  autoSwitch: true,
  models: ["claude-fable-5-2", "claude-sonnet-5-5"],
  usageLimits: {
    checkedAt: "2026-11-21T11:59:00.000Z",
    windows: windows.map((window) => ({
      id: window.id,
      kind: window.kind,
      label: window.id,
      usedPercent: window.used,
      ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
      ...(window.modelIds ? { modelIds: window.modelIds } : {}),
    })),
  },
  usageCheckedAt: "2026-11-21T11:59:00.000Z",
  usageError: null,
  ...overrides,
});
const pick = (
  accounts: ReadonlyArray<ProviderAccount>,
  extra: Partial<Parameters<typeof pickAccountSwitchTarget>[0]> = {},
) =>
  pickAccountSwitchTarget({
    accounts,
    limitedUntil: {},
    now: NOW,
    modelsInUse: [],
    windowId: "five_hour",
    ...extra,
  })?.id;

describe("pickAccountSwitchTarget", () => {
  it("prefers the account whose weekly budget resets first, among those with room", () => {
    const early = account("early", [
      { id: "five_hour", kind: "session", used: 40 },
      { id: "seven_day", kind: "weekly", used: 70, resetsAt: "2026-11-22T00:00:00.000Z" },
    ]);
    const late = account("late", [
      { id: "five_hour", kind: "session", used: 0 },
      { id: "seven_day", kind: "weekly", used: 10, resetsAt: "2026-11-27T00:00:00.000Z" },
    ]);
    expect(pick([late, early])).toBe("early");
  });

  it("skips the active, exhausted, signed-out, excluded and unread accounts", () => {
    const ok = account("ok", [{ id: "five_hour", kind: "session", used: 10 }]);
    expect(
      pick([
        account("active", [{ id: "five_hour", kind: "session", used: 0 }], { active: true }),
        account("full", [
          { id: "five_hour", kind: "session", used: 100, resetsAt: "2026-11-21T14:00:00.000Z" },
        ]),
        account("out", [{ id: "five_hour", kind: "session", used: 0 }], { state: "signed-out" }),
        account("skip", [{ id: "five_hour", kind: "session", used: 0 }], { autoSwitch: false }),
        account("unread", [], { usageLimits: null }),
        ok,
      ]),
    ).toBe("ok");
  });

  it("skips an account known to be limited until its reset, and one missing a model in use", () => {
    const limited = account("limited", [{ id: "five_hour", kind: "session", used: 10 }]);
    const noFable = account("no-fable", [{ id: "five_hour", kind: "session", used: 10 }], {
      models: ["claude-sonnet-5-5"],
    });
    expect(
      pick([limited, noFable], {
        limitedUntil: { limited: { five_hour: "2026-11-21T13:00:00.000Z" } },
        modelsInUse: ["claude-fable-5-2"],
      }),
    ).toBeUndefined();
    expect(
      pick([limited], { limitedUntil: { limited: { five_hour: "2026-11-21T11:00:00.000Z" } } }),
    ).toBe("limited");
  });

  it("prefers an account whose last usage check worked, and takes a failed one only last", () => {
    const failed = account("failed", [{ id: "five_hour", kind: "session", used: 0 }], {
      usageError: "timed out",
    });
    const checked = account("checked", [{ id: "five_hour", kind: "session", used: 50 }]);
    expect(pick([failed, checked])).toBe("checked");
    expect(pick([failed])).toBe("failed");
  });

  it("lets a model-scoped weekly window, as Claude reports it, block only its own model", () => {
    const fableOut = account("fable-out", [], {
      usageLimits: claudeUsageResponseToLimits({
        checkedAt: "2026-11-21T11:59:00.000Z",
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 10, resets_at: "2026-11-21T14:00:00Z" },
            seven_day: { utilization: 20, resets_at: "2026-11-25T00:00:00Z" },
            ...({
              model_scoped: [
                { display_name: "Fable", utilization: 100, resets_at: "2026-11-25T00:00:00Z" },
              ],
            } as object),
          },
        },
      }).limits,
    });
    expect(pick([fableOut], { modelsInUse: ["claude-sonnet-5-5"] })).toBe("fable-out");
    expect(pick([fableOut], { modelsInUse: ["claude-fable-5-2"] })).toBeUndefined();
  });

  it("treats an exhausted per-model window as no room", () => {
    const fableOut = account("fable-out", [
      { id: "five_hour", kind: "session", used: 0 },
      {
        id: "fable",
        kind: "weekly",
        used: 100,
        resetsAt: "2026-11-25T00:00:00.000Z",
        modelIds: ["claude-fable-5-2"],
      },
    ]);
    expect(pick([fableOut])).toBeUndefined();
    expect(pick([fableOut], { modelsInUse: ["claude-fable-5-2"] })).toBeUndefined();
    expect(pick([fableOut], { modelsInUse: ["claude-sonnet-5-5"] })).toBe("fable-out");
  });
});

const login = (accountUuid: string, organizationUuid: string, refreshToken: string) => ({
  claudeAiOauth: {
    accessToken: `access-${refreshToken}`,
    refreshToken,
    expiresAt: 4_102_444_800_000,
    scopes: ["user:inference"],
    accountUuid,
    organizationUuid,
    subscriptionType: "max",
  },
  organizationUuid,
});

/** A Claude folder with A signed in and B, C stored; C's probe fails with a timeout. */
const service = Effect.fn("service")(function* (
  extraFiles: Record<string, unknown> = {},
  /** A text is a failed probe with that message. */
  probeOf?: (account: string) => StoredAccountProbe | string | undefined,
  activeUsage?: unknown,
  refreshActive: Effect.Effect<void> = Effect.void,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-service-" });
  const folder = path.join(root, "claude");
  const storeDir = path.join(root, "store");
  const write = (file: string, value: unknown) =>
    fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(file, JSON.stringify(value))));
  yield* write(path.join(folder, ".credentials.json"), login("acct-a", "org", "rt-a"));
  yield* write(
    path.join(storeDir, "acct-b.org", ".credentials.json"),
    login("acct-b", "org", "rt-b"),
  );
  yield* write(
    path.join(storeDir, "acct-c.org", ".credentials.json"),
    login("acct-c", "org", "rt-c"),
  );
  for (const [file, value] of Object.entries(extraFiles))
    yield* write(path.join(root, file), value);
  const probed: string[] = [];
  const accounts = yield* makeClaudeAccounts({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    folder,
    profileFile: path.join(root, ".claude.json"),
    storeDir,
    platform: "linux",
    locks: { withLocks: (_dir, effect) => effect },
    probeStored: (accountDir) => {
      probed.push(path.basename(accountDir));
      const own = probeOf?.(path.basename(accountDir));
      if (typeof own === "string")
        return Effect.fail(new ClaudeAccountStoreError({ operation: "probe", detail: own }));
      if (own) return Effect.succeed(own);
      return accountDir.endsWith("acct-c.org")
        ? Effect.fail(new ClaudeAccountStoreError({ operation: "probe", detail: "timed out" }))
        : Effect.succeed({
            usageLimits: {
              checkedAt: "2026-11-21T12:00:00.000Z",
              windows: [{ id: "five_hour", kind: "session", label: "5-hour", usedPercent: 20 }],
            },
          });
    },
    runClaude: () => Effect.succeed({ code: 0 }),
    // The active account is out of usage until long after the test clock.
    activeSnapshot: Effect.sync(
      () =>
        ({
          version: "2.1.328",
          auth: { status: "authenticated" },
          models: [{ slug: "claude-fable-5-2" }],
          usageLimits:
            typeof activeUsage === "function"
              ? activeUsage()
              : (activeUsage ?? {
                  checkedAt: "2026-11-21T12:00:00.000Z",
                  windows: [
                    {
                      id: "five_hour",
                      kind: "session",
                      label: "5-hour",
                      usedPercent: 100,
                      resetsAt: "2100-01-01T00:00:00.000Z",
                    },
                  ],
                }),
        }) as unknown as ServerProvider,
    ),
    refreshActive,
  });
  const folderToken = fileSystem
    .readFileString(path.join(folder, ".credentials.json"))
    .pipe(Effect.map((text) => JSON.parse(text).claudeAiOauth.refreshToken as string));
  return {
    accounts,
    probed,
    folderToken,
    root,
    writeFile: (file: string, value: unknown) => write(path.join(root, file), value),
    readProfile: fileSystem
      .readFileString(path.join(root, ".claude.json"))
      .pipe(Effect.map((text) => JSON.parse(text) as Record<string, unknown>)),
    readIndex: fileSystem
      .readFileString(path.join(storeDir, "index.json"))
      .pipe(
        Effect.map(
          (text) => JSON.parse(text) as { limitedUntil: Record<string, Record<string, string>> },
        ),
      ),
  };
});

it.layer(NodeServices.layer)("makeClaudeAccounts", (it) => {
  describe("stored accounts are probed and switched to at a limit", () => {
    it.effect("a probe's usage lands on its row; a failed probe shows its reason", () =>
      Effect.gen(function* () {
        const t = yield* service();
        const snapshot = yield* t.accounts.checkUsage(null);
        const row = (id: string) => snapshot.accounts.find((account) => account.id === id);
        expect(row("acct-b.org")?.usageLimits?.windows[0]?.usedPercent).toBe(20);
        expect(row("acct-c.org")?.usageError).toBe("timed out");
        expect(row("acct-c.org")?.state).toBe("ready");
        expect(t.probed).toContain("acct-b.org");
      }),
    );

    it.effect(
      "switches from the limited account, and a later failure report doesn't switch again",
      () =>
        Effect.gen(function* () {
          const t = yield* service({}, undefined, () => undefined);
          yield* t.accounts.checkUsage(null);
          const failedAt = DateTime.formatIso(yield* DateTime.now);
          const input = {
            failedAt,
            windowId: "five_hour",
            windowLabel: "5-hour",
            resetAt: "2100-01-01T00:00:00.000Z",
            modelsInUse: ["claude-fable-5-2"],
          };
          const first = yield* t.accounts.switchForLimit(input);
          expect(first).toBeDefined();
          expect(yield* t.folderToken).toBe("rt-b");
          const after = yield* t.accounts.snapshot;
          expect(after.history[0]?.reason).toBe("usage_limit");
          // Another thread can report the same limit after T3 has switched to B.
          expect(after.accounts.find((account) => account.active)?.usageLimits).toBeNull();
          const second = yield* t.accounts.switchForLimit(input);
          expect(second).toEqual(first);
          expect(yield* t.folderToken).toBe("rt-b");
        }),
    );

    it.effect("skips a previously activated account whose model is now limited", () =>
      Effect.gen(function* () {
        const reading = {
          checkedAt: "2026-11-21T12:00:00.000Z",
          windows: [
            { id: "five_hour", kind: "session" as const, label: "5-hour", usedPercent: 20 },
          ],
        };
        const t = yield* service({}, () => ({ usageLimits: reading }), {
          ...reading,
          windows: [
            {
              id: "fable_weekly",
              kind: "weekly",
              label: "Fable",
              usedPercent: 100,
              modelIds: ["claude-fable-5-2"],
              resetsAt: "2100-01-02T00:00:00.000Z",
            },
          ],
        });
        yield* t.accounts.checkUsage(null);
        const failedAt = DateTime.formatIso(yield* DateTime.now);
        const input = {
          failedAt,
          windowId: "five_hour",
          windowLabel: "5-hour",
          resetAt: "2100-01-01T00:00:00.000Z",
          modelsInUse: ["claude-fable-5-2"],
        };
        yield* t.accounts.switchForLimit(input);
        expect(yield* t.folderToken).toBe("rt-b");
        yield* t.accounts.switchForLimit(input);
        expect(yield* t.folderToken).toBe("rt-c");
      }),
    );

    it.effect(
      "switches to a stored account whose probe lists Claude Code's picker entries, not model ids",
      () =>
        Effect.gen(function* () {
          // What Claude Code answers for a signed-in account: its model picker's entries.
          const claudeCodeAnswer = {
            models: ["default", "opus", "sonnet", "haiku"],
            usageLimits: {
              checkedAt: "2026-11-21T12:00:00.000Z",
              windows: [
                { id: "five_hour", kind: "session" as const, label: "5-hour", usedPercent: 20 },
              ],
            },
          };
          const t = yield* service({}, (account) =>
            account === "acct-b.org" ? claudeCodeAnswer : undefined,
          );
          const snapshot = yield* t.accounts.checkUsage(null);
          const b = snapshot.accounts.find((account) => account.id === "acct-b.org");
          expect(b?.models).toEqual(["claude-fable-5-2"]);
          const switched = yield* t.accounts.switchForLimit({
            failedAt: DateTime.formatIso(yield* DateTime.now),
            windowId: "five_hour",
            windowLabel: "5-hour",
            resetAt: "2100-01-01T00:00:00.000Z",
            modelsInUse: ["claude-fable-5-2"],
          });
          expect(switched).toBeDefined();
          expect(yield* t.folderToken).toBe("rt-b");
        }),
    );

    it.effect(
      "charges a limit to the account that held it during the run, not the one active at its end",
      () =>
        Effect.gen(function* () {
          const resetAt = "2100-01-01T00:00:00.000Z";
          // B's own reading: the window its limit filled, until that reset.
          const t = yield* service({}, (account) =>
            account === "acct-b.org"
              ? {
                  usageLimits: {
                    checkedAt: "2026-11-21T12:00:00.000Z",
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session",
                        label: "5-hour",
                        usedPercent: 100,
                        resetsAt: resetAt,
                      },
                    ],
                  },
                }
              : undefined,
          );
          yield* t.accounts.checkUsage(null);
          const user = { clientId: null, kind: "web" as const };
          const at = DateTime.now.pipe(Effect.map(DateTime.formatIso));
          yield* t.accounts.use("acct-b.org", user);
          yield* TestClock.adjust("1 second");
          const startedAt = yield* at;
          yield* TestClock.adjust("1 second");
          // B's own limit, while B is active.
          const limit = { startedAt, windowId: null, windowLabel: null, resetAt, modelsInUse: [] };
          yield* t.accounts.switchForLimit({ ...limit, failedAt: yield* at });
          yield* TestClock.adjust("1 second");
          yield* t.accounts.use("acct-a.org", user);
          yield* TestClock.adjust("1 second");
          // A run that started on B reports the same limit after the switch to A.
          yield* t.accounts.switchForLimit({ ...limit, failedAt: yield* at });
          const { limitedUntil } = yield* t.readIndex;
          expect(limitedUntil["acct-b.org"]?.limit).toBe(resetAt);
          expect(limitedUntil["acct-a.org"]).toBeUndefined();
        }),
    );

    it.effect(
      "keeps the active account's limits: its snapshot can still hold the last account's usage",
      () =>
        Effect.gen(function* () {
          const entry = (id: string) => ({
            id,
            name: id,
            email: null,
            organizationUuid: "org",
            organizationName: null,
            organizationKind: "personal",
            plan: null,
            autoSwitch: true,
            addedAt: "2026-11-22T00:00:00.000Z",
          });
          const t = yield* service(
            {
              "store/index.json": {
                version: 1,
                accounts: [entry("acct-a.org"), entry("acct-b.org"), entry("acct-c.org")],
                history: [],
                autoSwitchLog: [],
                pausedUntil: null,
                limitedUntil: { "acct-a.org": { limit: "2026-12-12T19:00:00.000Z" } },
              },
            },
            undefined,
            {
              checkedAt: "2026-12-11T07:33:00.000Z",
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "5-hour",
                  usedPercent: 5,
                  resetsAt: "2026-12-11T10:59:59.511Z",
                },
              ],
            },
          );
          yield* t.accounts.refresh;
          expect((yield* t.readIndex).limitedUntil["acct-a.org"]?.limit).toBe(
            "2026-12-12T19:00:00.000Z",
          );
        }),
    );

    it.effect(
      "after a switch during the run, charges the account whose reading allows the limit, and stays",
      () =>
        Effect.gen(function* () {
          const resetAt = "2100-01-01T00:00:00.000Z";
          const reading = (used: number, resets: string) => ({
            usageLimits: {
              checkedAt: "2026-11-21T12:00:00.000Z",
              windows: [
                {
                  id: "five_hour",
                  kind: "session" as const,
                  label: "5-hour",
                  usedPercent: used,
                  resetsAt: resets,
                },
              ],
            },
          });
          // A's own window filled up until the limit's reset; B has room and resets at another time.
          const t = yield* service(
            {},
            (account) =>
              account === "acct-a.org"
                ? reading(100, resetAt)
                : account === "acct-b.org"
                  ? reading(10, "2026-11-21T15:00:00.000Z")
                  : undefined,
            // B, active when the failure arrives, reads its own room.
            reading(10, "2026-11-21T15:00:00.000Z").usageLimits,
          );
          yield* t.accounts.checkUsage(null);
          const at = DateTime.now.pipe(Effect.map(DateTime.formatIso));
          const startedAt = yield* at;
          yield* TestClock.adjust("1 second");
          yield* t.accounts.use("acct-b.org", { clientId: null, kind: "web" });
          yield* t.accounts.checkUsage(null);
          yield* TestClock.adjust("1 second");
          // The run that started on A reports A's limit after the switch to B.
          const result = yield* t.accounts.switchForLimit({
            startedAt,
            failedAt: yield* at,
            windowId: null,
            windowLabel: null,
            resetAt,
            modelsInUse: [],
          });
          const { limitedUntil } = yield* t.readIndex;
          expect(limitedUntil["acct-a.org"]?.limit).toBe(resetAt);
          expect(limitedUntil["acct-b.org"]).toBeUndefined();
          expect(result).toBeDefined();
          expect(yield* t.folderToken).toBe("rt-b");
        }),
    );

    it.effect(
      "after a switch during the run, does not hold a reading taken before the failure against an account",
      () =>
        Effect.gen(function* () {
          const resetAt = "2100-01-01T00:00:00.000Z";
          const room = {
            checkedAt: "2026-11-21T12:00:00.000Z",
            windows: [
              {
                id: "five_hour",
                kind: "session" as const,
                label: "5-hour",
                usedPercent: 10,
                resetsAt: "2026-11-21T15:00:00.000Z",
              },
            ],
          };
          // A's readings are from before the failure: they still show room. B, active at the failure, reads its own room.
          const t = yield* service(
            {},
            (account) => (account === "acct-a.org" ? { usageLimits: room } : undefined),
            room,
          );
          yield* t.accounts.checkUsage(null);
          yield* TestClock.adjust("1 second");
          const at = DateTime.now.pipe(Effect.map(DateTime.formatIso));
          const startedAt = yield* at;
          yield* TestClock.adjust("1 second");
          yield* t.accounts.use("acct-b.org", { clientId: null, kind: "web" });
          yield* TestClock.adjust("1 second");
          yield* t.accounts.switchForLimit({
            startedAt,
            failedAt: yield* at,
            windowId: null,
            windowLabel: null,
            resetAt,
            modelsInUse: [],
          });
          const { limitedUntil } = yield* t.readIndex;
          expect(limitedUntil["acct-a.org"]?.limit).toBe(resetAt);
          expect(limitedUntil["acct-b.org"]).toBeUndefined();
        }),
    );

    it.effect(
      "drops a mark the account's own fresh reading contradicts, and shows the marks in force",
      () =>
        Effect.gen(function* () {
          const entry = (id: string) => ({
            id,
            name: id,
            email: null,
            organizationUuid: "org",
            organizationName: null,
            organizationKind: "personal",
            plan: null,
            autoSwitch: true,
            addedAt: "2026-11-22T00:00:00.000Z",
          });
          const window = (
            id: string,
            kind: "session" | "weekly",
            used: number,
            resetsAt: string,
          ) => ({
            id,
            kind,
            label: id,
            usedPercent: used,
            resetsAt,
          });
          const t = yield* service(
            {
              "store/index.json": {
                version: 1,
                accounts: [entry("acct-a.org"), entry("acct-b.org"), entry("acct-c.org")],
                history: [],
                autoSwitchLog: [],
                pausedUntil: null,
                limitedUntil: {
                  "acct-a.org": { five_hour: "1970-01-01T00:00:00.000Z" },
                  // Charged to B, though none of B's windows resets then (his lvairo, 2026-12-11).
                  "acct-b.org": { limit: "2026-12-12T19:00:00.000Z" },
                  // C's own weekly limit.
                  "acct-c.org": { limit: "2026-12-12T19:00:00.000Z" },
                },
              },
            },
            (account) =>
              account === "acct-b.org"
                ? {
                    usageLimits: {
                      checkedAt: "2026-12-11T07:33:00.000Z",
                      windows: [
                        window("five_hour", "session", 5, "2026-12-11T10:59:59.511Z"),
                        window("seven_day", "weekly", 61, "2026-12-15T06:59:59.511Z"),
                        window("seven_day_fable", "weekly", 16, "2026-12-15T06:59:59.511Z"),
                      ],
                    },
                  }
                : account === "acct-c.org"
                  ? {
                      usageLimits: {
                        checkedAt: "2026-12-11T07:33:00.000Z",
                        windows: [window("seven_day", "weekly", 40, "2026-12-12T19:00:00.364Z")],
                      },
                    }
                  : undefined,
          );
          const snapshot = yield* t.accounts.checkUsage(null);
          const { limitedUntil } = yield* t.readIndex;
          expect(limitedUntil["acct-b.org"]?.limit).toBeUndefined();
          expect(limitedUntil["acct-c.org"]?.limit).toBe("2026-12-12T19:00:00.000Z");
          const row = (id: string) => snapshot.accounts.find((account) => account.id === id);
          expect(row("acct-a.org")?.limitedUntil).toBeUndefined();
          expect(row("acct-b.org")?.limitedUntil).toBeUndefined();
          expect(row("acct-c.org")?.limitedUntil).toBe("2026-12-12T19:00:00.000Z");
        }),
    );

    it.effect("a usage check of one account says why it failed, the active one's too", () =>
      Effect.gen(function* () {
        const stored = yield* Effect.flip((yield* service()).accounts.checkUsage("acct-c.org"));
        expect(stored.detail).toBe("timed out");

        const t = yield* service({}, undefined, {
          checkedAt: "2026-11-21T12:00:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed" },
        });
        const active = yield* Effect.flip(t.accounts.checkUsage("acct-a.org"));
        expect(active.detail).toBe("Claude returned no usage.");

        // A sign-in without usage limits has none to read: that is no failure.
        const unlimited = yield* service({}, undefined, {
          checkedAt: "2026-11-21T12:00:00.000Z",
          windows: [],
          unavailable: { reason: "unsupported" },
        });
        yield* unlimited.accounts.checkUsage("acct-a.org");

        const expired = yield* service({}, (account) =>
          account === "acct-b.org" ? "401 unauthorized" : undefined,
        );
        const signedOut = yield* Effect.flip(expired.accounts.checkUsage("acct-b.org"));
        expect(signedOut.detail).toBe("The sign-in expired. Sign in to this account again.");
        const gone = yield* Effect.flip(expired.accounts.checkUsage("acct-x.org"));
        expect(gone.detail).toBe("This account is no longer listed.");
      }),
    );

    it.effect("says a stored account's usage could not be read when its probe brings none", () =>
      Effect.gen(function* () {
        const t = yield* service({}, (account) =>
          account === "acct-b.org" ? { usageLimits: undefined } : undefined,
        );
        const snapshot = yield* t.accounts.checkUsage(null);
        const b = snapshot.accounts.find((account) => account.id === "acct-b.org");
        expect(b?.usageLimits).toBeNull();
        expect(b?.usageError).toBeTruthy();
      }),
    );

    it.effect("fills a known account's missing organization kind from that account's profile", () =>
      Effect.gen(function* () {
        const entry = (id: string, organizationKind: string | null) => ({
          id,
          name: id,
          email: null,
          organizationUuid: "org",
          organizationName: null,
          organizationKind,
          plan: null,
          autoSwitch: true,
          addedAt: "2026-11-22T00:00:00.000Z",
        });
        const profile = (organizationUuid: string, organizationType: string) => ({
          oauthAccount: { organizationUuid, organizationType },
        });
        const t = yield* service({
          "store/index.json": {
            version: 1,
            accounts: [
              entry("acct-a.org", null),
              entry("acct-b.org", null),
              entry("acct-c.org", "team"),
              entry("acct-d.org", null),
              entry("acct-e.org", null),
            ],
            history: [],
            autoSwitchLog: [],
            pausedUntil: null,
            limitedUntil: {},
          },
          ".claude.json": profile("org", "claude_team"),
          "store/acct-b.org/.claude.json": profile("org", "claude_max"),
          "store/acct-c.org/.claude.json": profile("org", "claude_max"),
          "store/acct-d.org/.credentials.json": login("acct-d", "org", "rt-d"),
          // A profile that still describes another organization is not this account's.
          "store/acct-d.org/.claude.json": profile("other", "claude_max"),
          "store/acct-e.org/.credentials.json": login("acct-e", "org", "rt-e"),
        });
        const kinds = Object.fromEntries(
          (yield* t.accounts.snapshot).accounts.map((account) => [
            account.id,
            account.organizationKind,
          ]),
        );
        expect(kinds).toEqual({
          "acct-a.org": "team",
          "acct-b.org": "personal",
          "acct-c.org": "team",
          "acct-d.org": null,
          "acct-e.org": null,
        });
      }),
    );

    it.effect("reads the active profile again while it still describes another account", () =>
      Effect.gen(function* () {
        const profile = (organizationUuid: string) => ({
          oauthAccount: { organizationUuid, organizationType: "claude_team" },
        });
        const t = yield* service({
          "store/index.json": {
            version: 1,
            accounts: [
              {
                id: "acct-a.org",
                name: "A",
                email: null,
                organizationUuid: "org",
                organizationName: null,
                organizationKind: null,
                plan: null,
                autoSwitch: true,
                addedAt: "2026-11-22T00:00:00.000Z",
              },
            ],
            history: [],
            autoSwitchLog: [],
            pausedUntil: null,
            limitedUntil: {},
          },
          ".claude.json": profile("previous"),
        });
        const kindOfA = t.accounts.snapshot.pipe(
          Effect.map(
            (snapshot) =>
              snapshot.accounts.find((account) => account.id === "acct-a.org")?.organizationKind,
          ),
        );
        expect(yield* kindOfA).toBeNull();
        yield* t.writeFile(".claude.json", profile("org"));
        yield* t.accounts.refresh;
        expect(yield* kindOfA).toBe("team");
      }),
    );

    it.effect("a switch makes Claude's profile describe the account it signed in, both ways", () =>
      Effect.gen(function* () {
        const oauthAccount = (accountUuid: string) => ({
          accountUuid,
          organizationUuid: "org",
          emailAddress: `${accountUuid}@example.com`,
        });
        const t = yield* service({
          ".claude.json": { oauthAccount: oauthAccount("acct-a"), projects: { "/w": { x: 1 } } },
          "store/acct-b.org/.claude.json": { oauthAccount: oauthAccount("acct-b") },
        });
        const profile = t.readProfile;
        const user = { clientId: null, kind: "web" as const };
        yield* t.accounts.use("acct-b.org", user);
        expect((yield* profile).oauthAccount).toEqual(oauthAccount("acct-b"));
        // Everything else in the profile is Claude's own and stays.
        expect((yield* profile).projects).toEqual({ "/w": { x: 1 } });
        yield* t.accounts.use("acct-a.org", user);
        expect((yield* profile).oauthAccount).toEqual(oauthAccount("acct-a"));
      }),
    );

    it.effect("two requests to use the same account both finish, with one switch", () =>
      Effect.gen(function* () {
        const t = yield* service();
        const user = { clientId: null, kind: "web" as const };
        yield* Effect.all(
          [t.accounts.use("acct-b.org", user), t.accounts.use("acct-b.org", user)],
          {
            concurrency: "unbounded",
          },
        );
        const snapshot = yield* t.accounts.snapshot;
        expect(snapshot.accounts.find((account) => account.active)?.id).toBe("acct-b.org");
        expect(snapshot.history.filter((entry) => entry.toId === "acct-b.org")).toHaveLength(1);
      }),
    );

    it.effect("a sign-in of the active account points Claude's profile at it", () =>
      Effect.gen(function* () {
        const oauthAccount = (accountUuid: string) => ({
          accountUuid,
          organizationUuid: "org",
          emailAddress: `${accountUuid}@example.com`,
        });
        const t = yield* service({ ".claude.json": { oauthAccount: oauthAccount("acct-b") } });
        yield* t.writeFile("scratch/.credentials.json", login("acct-a", "org", "rt-a2"));
        yield* t.writeFile("scratch/.claude.json", { oauthAccount: oauthAccount("acct-a") });
        yield* t.accounts.adoptSignIn(`${t.root}/scratch`, "acct-a.org");
        expect((yield* t.readProfile).oauthAccount).toEqual(oauthAccount("acct-a"));
      }),
    );

    it.effect("at start, points a profile left on another account at the signed-in one", () =>
      Effect.gen(function* () {
        const oauthAccount = (accountUuid: string) => ({ accountUuid, organizationUuid: "org" });
        const reread = yield* Deferred.make<void>();
        const t = yield* service(
          {
            // An earlier version switched to A and left the profile on B.
            ".claude.json": { oauthAccount: oauthAccount("acct-b"), numStartups: 7 },
            "store/acct-a.org/.claude.json": { oauthAccount: oauthAccount("acct-a") },
          },
          undefined,
          undefined,
          Deferred.succeed(reread, undefined).pipe(Effect.asVoid),
        );
        expect(yield* t.readProfile).toEqual({
          oauthAccount: oauthAccount("acct-a"),
          numStartups: 7,
        });
        // Claude's reading of the active account came from B's profile: it is taken again.
        yield* Deferred.await(reread);
      }),
    );

    it.effect("a switch reads Claude's profile again while Claude is still writing it", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const oauthAccount = (accountUuid: string) => ({ accountUuid, organizationUuid: "org" });
        // Claude truncates the file before it writes it, so a read can also find it empty.
        for (const partial of ['{"oauthAccount":', ""]) {
          // From the switch on, Claude's profile reads half written twice.
          let halfWrittenReads = 0;
          const halfWritten = FileSystem.FileSystem.of({
            ...fileSystem,
            readFileString: (file, encoding) =>
              Effect.suspend(() =>
                file.endsWith("/.claude.json") &&
                !file.includes("/store/") &&
                halfWrittenReads-- > 0
                  ? Effect.succeed(partial)
                  : fileSystem.readFileString(file, encoding),
              ),
          });
          const t = yield* service({
            ".claude.json": { oauthAccount: oauthAccount("acct-a"), numStartups: 3 },
            "store/acct-b.org/.claude.json": { oauthAccount: oauthAccount("acct-b") },
          }).pipe(Effect.provideService(FileSystem.FileSystem, halfWritten));

          halfWrittenReads = 2;
          // The pause between reads runs on the real clock.
          yield* TestClock.withLive(t.accounts.use("acct-b.org", { clientId: null, kind: "web" }));

          expect(yield* t.readProfile).toEqual({
            oauthAccount: oauthAccount("acct-b"),
            numStartups: 3,
          });
        }
      }),
    );

    it.effect("runs a sign-out only while the account asked about is the active one", () =>
      Effect.gen(function* () {
        const t = yield* service();
        let ran = 0;
        const signOut = Effect.sync(() => void ran++);

        const error = yield* Effect.flip(t.accounts.whileActive("acct-b.org", signOut));
        yield* t.accounts.whileActive("acct-a.org", signOut);

        expect(error.detail).toBe("Another account is active now, so no account was signed out.");
        expect(ran).toBe(1);
      }),
    );

    it.effect("a first sign-in writes Claude's profile when there is none yet", () =>
      Effect.gen(function* () {
        const oauthAccount = { accountUuid: "acct-a", organizationUuid: "org" };
        const t = yield* service();
        yield* t.writeFile("scratch/.credentials.json", login("acct-a", "org", "rt-a2"));
        yield* t.writeFile("scratch/.claude.json", { oauthAccount });
        yield* t.accounts.adoptSignIn(`${t.root}/scratch`, "acct-a.org");
        expect((yield* t.readProfile).oauthAccount).toEqual(oauthAccount);
      }),
    );

    it.effect("keeps what Claude writes to its profile during a switch", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        // Claude saves its profile while T3 prepares its own write, `times` times.
        const claudeWriting = (times: number) => {
          let left = times;
          return FileSystem.FileSystem.of({
            ...fileSystem,
            writeFileString: (file, data, options) => {
              const profile = file.replace(/\.t3-\d+$/, "");
              if (profile === file || !profile.endsWith(".claude.json") || left-- <= 0) {
                return fileSystem.writeFileString(file, data, options);
              }
              return fileSystem.readFileString(profile).pipe(
                Effect.map((text) => ({ ...JSON.parse(text), numStartups: times - left })),
                Effect.flatMap((saved) =>
                  fileSystem.writeFileString(profile, JSON.stringify(saved)),
                ),
                Effect.andThen(fileSystem.writeFileString(file, data, options)),
              );
            },
          });
        };
        const oauthAccount = (accountUuid: string) => ({ accountUuid, organizationUuid: "org" });
        const files = {
          ".claude.json": { oauthAccount: oauthAccount("acct-a") },
          "store/acct-b.org/.claude.json": { oauthAccount: oauthAccount("acct-b") },
        };
        const user = { clientId: null, kind: "web" as const };

        const once = yield* service(files).pipe(
          Effect.provideService(FileSystem.FileSystem, claudeWriting(1)),
        );
        yield* once.accounts.use("acct-b.org", user);
        expect(yield* once.readProfile).toEqual({
          oauthAccount: oauthAccount("acct-b"),
          numStartups: 1,
        });

        // Claude never stops: the switch still happens and Claude's profile is left as it wrote it.
        const always = yield* service(files).pipe(
          Effect.provideService(FileSystem.FileSystem, claudeWriting(100)),
        );
        yield* always.accounts.use("acct-b.org", user);
        expect(yield* always.folderToken).toBe("rt-b");
        expect((yield* always.readProfile).oauthAccount).toEqual(oauthAccount("acct-a"));
      }),
    );
  });
});
