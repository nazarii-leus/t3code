import {
  CommandId,
  MessageId,
  type RunId,
  type ThreadId,
  resolveProviderInstanceAlias,
  type OrchestrationV2Command,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import { resolveLimitSwitchSelection } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

/** A limited thread the automatic switch may continue on another account right now. */
function limitSwitchEligible(
  thread: ProjectionStore.ProjectionLimitSwitchCandidate,
  settings: ServerSettingsValue,
  nowMs: number,
): boolean {
  return !(
    !settings.switchAccountsAtUsageLimits ||
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    !(Date.parse(thread.usageLimitResetAt) > nowMs) ||
    // A thread the user already moved to another account is theirs to send.
    !thread.limitedInstanceIds.includes(thread.modelSelection.instanceId) ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) ||
    Orchestrator.userChoseLimitRecovery(thread.limitRecovery, thread.latestRunId)
  );
}

/** Continues a limited thread on the account the provider just switched to (one folder). */
export function accountSwitchCommand(
  thread: ProjectionStore.ProjectionLimitSwitchCandidate,
): OrchestrationV2Command | null {
  if (!thread.latestRunId) return null;
  const text = "Continue where you left off.";
  const identity = `${thread.id}:${thread.latestRunId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-switch:${identity}`),
    messageId: MessageId.make(`limit-switch:${identity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    usageLimitSwitchedAccount: true,
    text,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Usage limit reached. Resuming the turn on another account.",
      detail: text,
    },
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

/** Continues a limited thread at once on another account of its provider that has usage left. */
export function limitSwitchCommand(
  thread: ProjectionStore.ProjectionLimitSwitchCandidate,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettingsValue,
  nowMs: number,
): OrchestrationV2Command | null {
  if (!thread.latestRunId || !limitSwitchEligible(thread, settings, nowMs)) return null;
  const selection = resolveLimitSwitchSelection({
    selection: thread.modelSelection,
    providers,
    settings,
    projectId: thread.projectId,
    now: nowMs,
    excludedInstanceIds: thread.limitedInstanceIds,
  });
  if (selection === null) return null;
  const text = "Continue where you left off.";
  const identity = `${thread.id}:${thread.latestRunId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-switch:${identity}`),
    messageId: MessageId.make(`limit-switch:${identity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    modelSelection: selection,
    text,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Usage limit reached. Resuming the turn with another provider configuration.",
      detail: text,
    },
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

/** Decides the account switch for the failure whose transaction queued this effect. */
export const switchLimitedRun = Effect.fn("UsageLimitRecoveryWorker.switchLimitedRun")(function* (
  threadId: ThreadId,
  sourceRunId: RunId,
  services: {
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    readonly threads: ThreadManagement.ThreadManagementService["Service"];
    readonly settings: ServerSettings.ServerSettingsService["Service"];
    readonly registry: Option.Option<ProviderRegistry.ProviderRegistry["Service"]>;
    readonly instances: Option.Option<ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]>;
  },
) {
  const { projections, threads, settings, registry, instances } = services;
  if (Option.isNone(registry)) return;
  const preferences = yield* settings.getSettings;
  if (!preferences.switchAccountsAtUsageLimits) return;
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const [thread] = yield* projections.getLimitRecoveryCandidates({
    threadId,
    now,
    autoResume: false,
    snooze: false,
    switchAccounts: true,
  });
  if (thread?.latestRunId !== sourceRunId || !limitSwitchEligible(thread, preferences, nowMs))
    return;
  const providers = yield* registry.value.getProviders;
  const instanceId = resolveProviderInstanceAlias(preferences, thread.modelSelection.instanceId);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  const accounts =
    provider?.accounts?.supported === true && Option.isSome(instances)
      ? (yield* instances.value.getInstance(instanceId))?.accounts
      : undefined;
  const command = accounts
    ? (yield* accounts.switchForLimit({
        failedAt: DateTime.formatIso(thread.latestRunCompletedAt ?? thread.updatedAt),
        startedAt:
          thread.latestRunStartedAt === null ? null : DateTime.formatIso(thread.latestRunStartedAt),
        windowId: null,
        windowLabel: null,
        resetAt: thread.usageLimitResetAt ?? null,
        modelsInUse: [thread.modelSelection.model],
      }))
      ? accountSwitchCommand(thread)
      : null
    : limitSwitchCommand(thread, providers, preferences, nowMs);
  if (command !== null) yield* threads.dispatch(command);
});

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = false;
    for (const thread of candidates) {
      if (
        thread.latestRunId !== null &&
        (yield* orchestrator.runContinuationPending({ id: thread.latestRunId, status: "failed" }))
      ) {
        // Recheck on the next tick if the switch is declined without a run event.
        acted = true;
        continue;
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
