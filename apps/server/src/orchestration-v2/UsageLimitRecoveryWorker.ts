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

const RECOVERY_RETRY_DELAY_MS = 30_000;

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
    (thread.limitRecovery?.runId === thread.latestRunId && !thread.limitRecovery.autoResume) ||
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

interface RecoveryServices {
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly registry: Option.Option<ProviderRegistry.ProviderRegistry["Service"]>;
  readonly instances: Option.Option<ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]>;
}

const trySwitch = Effect.fn("UsageLimitRecoveryWorker.trySwitch")(function* (
  thread: ProjectionStore.ProjectionLimitSwitchCandidate,
  preferences: ServerSettingsValue,
  nowMs: number,
  { registry, instances, threads }: RecoveryServices,
) {
  if (Option.isNone(registry) || !limitSwitchEligible(thread, preferences, nowMs))
    return { switched: false, mayChange: false };
  const providers = yield* registry.value.getProviders;
  const instanceId = resolveProviderInstanceAlias(preferences, thread.modelSelection.instanceId);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  const accounts =
    provider?.accounts?.supported === true && Option.isSome(instances)
      ? (yield* instances.value.getInstance(instanceId))?.accounts
      : undefined;
  // A switch that began finishes, continuation included, so a timeout around this cannot leave the
  // account switched and the turn stopped. The reads before it stay interruptible.
  const switched = accounts
    ? yield* Effect.uninterruptible(
        accounts
          .switchForLimit({
            failedAt: DateTime.formatIso(thread.latestRunCompletedAt ?? thread.updatedAt),
            startedAt:
              thread.latestRunStartedAt === null
                ? null
                : DateTime.formatIso(thread.latestRunStartedAt),
            windowId: null,
            windowLabel: null,
            resetAt: thread.usageLimitResetAt ?? null,
            modelsInUse: [thread.modelSelection.model],
          })
          .pipe(
            Effect.flatMap((change) => {
              const command = change ? accountSwitchCommand(thread) : null;
              return command === null
                ? Effect.succeed(false)
                : threads.dispatch(command).pipe(Effect.as(true));
            }),
          ),
      )
    : false;
  if (switched) return { switched: true, mayChange: false };
  const command = accounts ? null : limitSwitchCommand(thread, providers, preferences, nowMs);
  if (command === null) {
    return {
      switched: false,
      mayChange:
        accounts === undefined
          ? providers.some(
              (candidate) =>
                candidate.instanceId !== instanceId &&
                candidate.driver === provider?.driver &&
                candidate.enabled &&
                candidate.models.some((model) => model.slug === thread.modelSelection.model) &&
                !thread.limitedInstanceIds.includes(candidate.instanceId),
            )
          : provider?.accounts?.accounts.some(
              (candidate) =>
                candidate.autoSwitch && !candidate.active && candidate.state === "ready",
            ) === true,
    };
  }
  yield* threads.dispatch(command);
  return { switched: true, mayChange: false };
});

const applyRecoveryCommand = (
  command: OrchestrationV2Command,
  { threads }: Pick<RecoveryServices, "threads">,
) =>
  command.type === "thread.metadata.update" && command.limitRecovery != null
    ? threads.autoArmLimitRecovery({
        commandId: command.commandId,
        threadId: command.threadId,
        limitRecovery: command.limitRecovery,
      })
    : threads.dispatch(command).pipe(Effect.asVoid);

/** The failure and its undecided recovery commit together. Settle the decision after arming or switching. */
export const recoverLimitedRun = Effect.fn("UsageLimitRecoveryWorker.recoverLimitedRun")(function* (
  threadId: ThreadId,
  sourceRunId: RunId,
  services: RecoveryServices,
) {
  const { projections, settings, registry } = services;
  const read = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const preferences = yield* settings.getSettings;
    const [thread] = yield* projections.getLimitRecoveryCandidates({
      threadId,
      now,
      // Include a fresh failure even if preferences leave it stopped.
      autoResume: true,
      snooze: preferences.snoozeLimitedThreads,
      switchAccounts: true,
    });
    return {
      thread: thread?.latestRunId === sourceRunId ? thread : undefined,
      preferences,
      nowMs: DateTime.toEpochMillis(now),
    };
  });
  const { thread, preferences, nowMs } = yield* read;
  if (thread === undefined) return;
  const initial = yield* trySwitch(thread, preferences, nowMs, services);
  if (initial.switched) return;
  // A scheduled retry stays open and can switch earlier when usage arrives. With no scheduled
  // retry, give in-flight reports one bounded chance to arrive before reporting the stop.
  if (!preferences.autoResumeLimitedThreads && initial.mayChange && Option.isSome(registry)) {
    const decision = yield* Stream.merge(Stream.make(undefined), registry.value.streamChanges).pipe(
      Stream.mapEffect(() => read),
      Stream.mapEffect(({ thread, preferences, nowMs }) =>
        thread === undefined
          ? Effect.succeed({ switched: true, mayChange: false })
          : trySwitch(thread, preferences, nowMs, services),
      ),
      Stream.filter((result) => !result.mayChange),
      Stream.runHead,
      Effect.timeoutOption("15 seconds"),
    );
    if (Option.exists(Option.flatten(decision), (result) => result.switched)) return;
  }
  const current = yield* read;
  if (current.thread === undefined) return;
  const arm = limitRecoveryCommand(
    current.thread,
    current.preferences.autoResumeLimitedThreads,
    current.nowMs,
    current.preferences.snoozeLimitedThreads,
  );
  if (arm !== null) {
    yield* applyRecoveryCommand(arm, services);
  } else if (current.thread.limitRecovery?.runId !== sourceRunId) {
    const decline = limitRecoveryCommand(current.thread, true, current.nowMs);
    if (decline?.type === "thread.metadata.update" && decline.limitRecovery != null) {
      yield* applyRecoveryCommand(
        {
          ...decline,
          commandId: CommandId.make(`limit-decline:${threadId}:${sourceRunId}`),
          limitRecovery: { ...decline.limitRecovery, autoResume: false },
        },
        services,
      );
    }
  }
});

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const instances = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
  const services = { projections, threads, settings, registry, instances };
  const due = DueHint.make();
  let failedSteps = new Map<ThreadId, { runId: RunId | null; retryAt: number }>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  if (Option.isSome(registry))
    yield* forkParked(Stream.runForEach(registry.value.streamChanges, () => due.invalidate));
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
      switchAccounts: preferences.switchAccountsAtUsageLimits,
    });
    let acted = false;
    let retryAt = Infinity;
    const nextFailedSteps = new Map<ThreadId, { runId: RunId | null; retryAt: number }>();
    for (const thread of candidates) {
      const delayed = failedSteps.get(thread.id);
      if (delayed?.runId === thread.latestRunId && delayed.retryAt > nowMs) {
        nextFailedSteps.set(thread.id, delayed);
        retryAt = Math.min(retryAt, delayed.retryAt);
        continue;
      }
      acted =
        (yield* Effect.gen(function* () {
          if (
            thread.latestRunId !== null &&
            (yield* orchestrator.runContinuationPending(
              { id: thread.latestRunId, status: "failed", threadId: thread.id },
              { outboxOnly: true },
            ))
          ) {
            // Recheck on the next tick if the switch is declined without a run event.
            return true;
          }
          // Fresh failures are decided by the outbox. Reconcile older failures and recheck
          // armed resets when provider usage changes.
          if ((yield* trySwitch(thread, preferences, nowMs, services)).switched) return true;
          const command = limitRecoveryCommand(
            thread,
            preferences.autoResumeLimitedThreads,
            nowMs,
            preferences.snoozeLimitedThreads,
          );
          if (command === null) return false;
          yield* applyRecoveryCommand(command, services);
          return true;
        }).pipe(
          Effect.catchCause((cause) => {
            const nextRetryAt = nowMs + RECOVERY_RETRY_DELAY_MS;
            nextFailedSteps.set(thread.id, { runId: thread.latestRunId, retryAt: nextRetryAt });
            retryAt = Math.min(retryAt, nextRetryAt);
            return Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
              threadId: thread.id,
              runId: thread.latestRunId,
              cause,
            }).pipe(Effect.as(false));
          }),
        )) || acted;
    }
    failedSteps = nextFailedSteps;
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, Math.min(wakeAt ?? Infinity, retryAt), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
