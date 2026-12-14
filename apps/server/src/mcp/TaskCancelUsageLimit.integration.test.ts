import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as UsageLimitRecoveryWorker from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-sonnet-5-5" };
const alternateInstanceId = ProviderInstanceId.make("claude_alternate_test");

type StartedTurn = {
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
};

const makeAdapter = (
  cwd: string,
  turns: Array<StartedTurn>,
  interrupt: (input: ProviderAdapter.ProviderAdapterV2InterruptInput) => Effect.Effect<void>,
  providerInstanceId = instanceId,
) => {
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId: providerInstanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: ClaudeProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              turns.push({ turn, events });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: (input) => Effect.suspend(() => interrupt(input)),
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return adapter;
};

const makeLayer = (
  adapter: ProviderAdapter.ProviderAdapterV2["Service"],
  sweeps: Map<string, Effect.Effect<void>>,
  switching?: {
    readonly getProvider: Effect.Effect<ServerProvider>;
    readonly onSwitch: Effect.Effect<boolean | void>;
    readonly streamChanges?: Stream.Stream<ReadonlyArray<ServerProvider>>;
    readonly autoResume?: boolean;
    readonly alternate?: {
      readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
      readonly getProvider: Effect.Effect<ServerProvider>;
    };
  },
) => {
  const alternate = switching?.alternate;
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(
    alternate === undefined ? [adapter] : [adapter, alternate.adapter],
  );
  const settings = ServerSettings.layerTest({
    autoResumeLimitedThreads: switching?.autoResume ?? true,
    switchAccountsAtUsageLimits: switching !== undefined,
    ...(alternate === undefined
      ? {}
      : {
          providerInstances: { [alternateInstanceId]: { driver, config: {}, enabled: true } },
        }),
  });
  const instances: Partial<ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]> = {
    getInstance: () =>
      Effect.succeed(
        switching !== undefined && alternate === undefined
          ? ({
              accounts: {
                switchForLimit: () =>
                  switching.onSwitch.pipe(
                    Effect.map((allowed) =>
                      allowed === false
                        ? undefined
                        : {
                            fromName: "Original account",
                            toName: "Replacement account",
                          },
                    ),
                  ),
              },
              snapshot: { getSnapshot: switching.getProvider },
            } as never)
          : undefined,
      ),
  };
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "task-cancel-usage-limit" },
    layerAdapters,
    {
      runEffectWorker: false,
      serverSettings: settings,
      providerInstances: instances,
    },
  );
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );
  const layerRecovery = UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
        }),
        ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        settings,
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)(instances),
      ),
    ),
  );
  const layerTest = Layer.merge(
    OrchestratorMcpService.layer.pipe(
      Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    ),
    layerRecovery,
  ).pipe(
    Layer.provideMerge(layerOrchestration),
    Layer.provide(
      Layer.mergeAll(
        layerAdapters,
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders:
            switching === undefined
              ? Effect.succeed([])
              : alternate === undefined
                ? switching.getProvider.pipe(Effect.map((provider) => [provider]))
                : Effect.all([switching.getProvider, alternate.getProvider]),
          streamChanges: switching?.streamChanges ?? Stream.never,
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ServerSettings.layerTest(),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
  return layerTest;
};

// A delegated child that fails on a usage limit is armed to continue at the reset.
// Once its parent cancels the task, nothing is waiting for that continuation.
it.effect.each([
  {
    cancel: "after failure, checking the reported reset time",
    cancelStatus: "cancel_requested",
    resumed: false,
  },
  { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
  { cancel: "never", cancelStatus: null, resumed: true },
  { cancel: "when it can switch", cancelStatus: null, resumed: true },
  { cancel: "when another account reports usage late", cancelStatus: null, resumed: true },
  { cancel: "when late usage is the only recovery option", cancelStatus: null, resumed: true },
  { cancel: "when a slow switch outlasts the wait for usage", cancelStatus: null, resumed: true },
  {
    cancel: "when a provider read hangs while it waits for usage",
    cancelStatus: null,
    resumed: false,
  },
  { cancel: "with a known limit before the task starts", cancelStatus: null, resumed: true },
  { cancel: "with a known limit across provider instances", cancelStatus: null, resumed: true },
] as const)(
  "recovers or stops a delegated child when its turn reaches a usage limit ($cancel)",
  ({ cancel, cancelStatus, resumed }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
      // Set while the provider's usage-limit result is already on its way.
      let limitInFlight: Effect.Effect<void> = Effect.void;
      const turns: Array<StartedTurn> = [];
      const adapter = makeAdapter(cwd, turns, () => limitInFlight);
      const sweeps = new Map<string, Effect.Effect<void>>();
      // Usage arrives just before the wait for it ends, and the switch takes longer than that.
      const slowSwitch = cancel === "when a slow switch outlasts the wait for usage";
      // A provider read hangs while the worker waits for usage; the wait still ends.
      const hungRead = cancel === "when a provider read hangs while it waits for usage";
      const switchOnly =
        cancel === "when late usage is the only recovery option" || slowSwitch || hungRead;
      const switching = yield* Deferred.make<void>();
      const hanging = yield* Deferred.make<void>();
      let hangReads = false;
      const lateUsage = cancel === "when another account reports usage late" || switchOnly;
      const automaticSwitch = cancel === "when it can switch" || lateUsage;
      // Every reader of provider changes sees each one, as the registry's stream does.
      const changes = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      const checked = yield* Deferred.make<void>();
      let alternateHasRoom = !lateUsage;
      const acrossInstances = cancel === "with a known limit across provider instances";
      const preflight = cancel === "with a known limit before the task starts" || acrossInstances;
      let exhausted = false;
      let switches = 0;
      const provider = (id: ProviderInstanceId) =>
        DateTime.now.pipe(
          Effect.map(
            (now) =>
              ({
                instanceId: id,
                driver,
                ...(!acrossInstances
                  ? {
                      accounts: {
                        supported: true,
                        accounts: [{ autoSwitch: true, active: false, state: "ready" }],
                      },
                    }
                  : {}),
                enabled: true,
                installed: true,
                version: null,
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: DateTime.formatIso(now),
                models: [
                  {
                    slug: modelSelection.model,
                    name: "Sonnet",
                    isCustom: false,
                    capabilities: null,
                  },
                ],
                slashCommands: [],
                skills: [],
                usageLimits: {
                  checkedAt: DateTime.formatIso(now),
                  windows: [
                    {
                      id: "seven_day",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: exhausted && id === instanceId ? 100 : 10,
                      resetsAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
                    },
                  ],
                },
              }) as unknown as ServerProvider,
          ),
        );
      const layerTest = makeLayer(
        adapter,
        sweeps,
        automaticSwitch || preflight
          ? {
              getProvider: Effect.suspend(() =>
                hangReads
                  ? Deferred.succeed(hanging, undefined).pipe(Effect.andThen(Effect.never))
                  : provider(instanceId),
              ),
              onSwitch: Effect.sync(() => {
                if (!alternateHasRoom) return false;
                switches += 1;
                exhausted = false;
                return true;
              }).pipe(
                Effect.tap(() => Deferred.succeed(checked, undefined)),
                Effect.tap((allowed) =>
                  allowed && slowSwitch
                    ? Deferred.succeed(switching, undefined).pipe(
                        Effect.andThen(Effect.sleep("3 seconds")),
                      )
                    : Effect.void,
                ),
              ),
              streamChanges: Stream.fromPubSub(changes),
              autoResume: !switchOnly,
              ...(acrossInstances
                ? {
                    alternate: {
                      adapter: makeAdapter(cwd, turns, () => Effect.void, alternateInstanceId),
                      getProvider: provider(alternateInstanceId),
                    },
                  }
                : {}),
            }
          : undefined,
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sweep = Effect.andThen(
          Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );
        const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const turnRunning = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:task-cancel-limit"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate a review",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        const childRunning = yield* turnRunning();
        exhausted = preflight;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the change",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        if (preflight) {
          if (acrossInstances) {
            assert.equal(turns[1]?.turn.providerThread.providerInstanceId, alternateInstanceId);
          } else {
            assert.equal(
              switches,
              1,
              "the spent account was switched before the child prompted it",
            );
          }
          return;
        }
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const childThreadId = task.childThreadId!;
        const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:task-cancel-limit"),
          requestNamespace: "provider-session:task-cancel-limit",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:task-cancel-limit",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const cancelTask = Effect.gen(function* () {
          const result = yield* service.cancelTask(scope, {
            taskId: task.id,
            clientRequestId: "cancel-task",
          });
          yield* worker.drain();
          return result.status;
        });

        const now = yield* DateTime.now;
        const childFailed = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "failed",
        );
        const hitLimit = Effect.forEach(
          [
            {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...childTurn, status: "failed", completedAt: now },
            },
            {
              type: "turn.terminal",
              driver,
              providerThreadId: childTurn.providerThreadId,
              providerTurnId: childTurn.id,
              runOrdinal: child.turn.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              failure: {
                class: "usage_limit",
                message: "Claude usage limit reached.",
                code: null,
                retryable: null,
                resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
              },
              threadDisposition: "reusable",
            },
          ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
          (event) => Queue.offer(child.events, event),
          { discard: true },
        );
        let cancelled: string | null = null;
        if (cancel === "as its limit lands") {
          limitInFlight = hitLimit;
          cancelled = yield* cancelTask;
        } else {
          yield* hitLimit;
        }
        yield* Fiber.join(childFailed);
        if (automaticSwitch || cancel === "never") {
          assert.isTrue(
            yield* orchestrator.delegatedTaskResultPending(childThreadId, task.id),
            "the task still owes work while its recovery is being decided",
          );
          const childBefore = (yield* orchestrator.getShellSnapshot()).threads.find(
            (row) => row.id === childThreadId,
          );
          assert.equal(childBefore?.status, "failed");
          assert.equal(childBefore?.lastErrorClass, "usage_limit");
          assert.equal(
            childBefore?.usageLimitResetAt,
            DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
          );
          const continuedRunning = yield* turnRunning();
          if (switchOnly) {
            const draining = yield* worker.drain().pipe(Effect.forkChild);
            yield* Deferred.await(checked);
            assert.isTrue(yield* orchestrator.delegatedTaskResultPending(childThreadId, task.id));
            assert.isNull(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.result,
            );
            if (hungRead) {
              hangReads = true;
              yield* PubSub.publish(changes, [yield* provider(instanceId)]);
              yield* Deferred.await(hanging);
              hangReads = false;
              yield* TestClock.adjust("15 seconds");
              yield* Fiber.join(draining);
              assert.notEqual(
                (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)
                  ?.usageLimitContinuationOfRunId,
                child.turn.runId,
                "the wait ended without a switch",
              );
              return;
            }
            if (slowSwitch) yield* TestClock.adjust("14 seconds");
            alternateHasRoom = true;
            yield* PubSub.publish(changes, [yield* provider(instanceId)]);
            if (slowSwitch) {
              yield* Deferred.await(switching);
              yield* TestClock.adjust("3 seconds");
            }
            yield* Fiber.join(draining);
            assert.equal(
              (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)
                ?.usageLimitContinuationOfRunId,
              child.turn.runId,
              "the switch that began went on to resume the child",
            );
          } else {
            yield* worker.drain();
          }
          if ((lateUsage && !switchOnly) || cancel === "never") {
            assert.isTrue(
              yield* orchestrator.runContinuationPending(
                (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!,
              ),
            );
            assert.isNull(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.result,
            );
            if (lateUsage) {
              yield* sweep;
              alternateHasRoom = true;
              yield* PubSub.publish(changes, [yield* provider(instanceId)]);
              yield* TestClock.adjust(1);
            } else {
              yield* TestClock.adjust("1 minute");
            }
            yield* sweep;
            assert.equal(
              (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)
                ?.usageLimitContinuationOfRunId,
              child.turn.runId,
              JSON.stringify(
                (yield* orchestrator.getThreadProjection(childThreadId)).thread.limitRecovery,
              ),
            );
          }
          yield* Fiber.join(continuedRunning);
          const continued = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;
          assert.equal(continued.usageLimitContinuationOfRunId, child.turn.runId);
          const childAfter = (yield* orchestrator.getShellSnapshot()).threads.find(
            (row) => row.id === childThreadId,
          );
          assert.equal(childAfter?.status, "running");
          assert.isNull(childAfter?.usageLimitResetAt);
          const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
          assert.deepEqual(
            tasks.map((row) => [row.id, row.result]),
            [[task.id, null]],
          );
          const next = turns.find((entry) => entry.turn.runId === continued.id)!;
          const nextTurn = (yield* orchestrator.getThreadProjection(
            childThreadId,
          )).providerTurns.find((turn) => turn.runAttemptId === next.turn.attemptId)!;
          const answerDelivered = yield* watch(
            (event) =>
              event.type === "subagent.updated" &&
              event.payload.id === task.id &&
              event.payload.status === "completed" &&
              event.payload.result !== null,
          );
          yield* Queue.offer(next.events, {
            type: "turn.terminal",
            driver,
            providerThreadId: nextTurn.providerThreadId,
            providerTurnId: nextTurn.id,
            runOrdinal: next.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(answerDelivered);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
              (row) => row.id,
            ),
            [task.id],
          );
          return;
        }
        yield* worker.drain();

        if (cancel === "after failure, checking the reported reset time") {
          const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
          assert.deepEqual(
            tasks.map((row) => [row.id, row.result]),
            [[task.id, null]],
          );
        }
        if (cancel === "after failure, checking the reported reset time")
          cancelled = yield* cancelTask;
        assert.equal(cancelled, cancelStatus);
        if (cancel === "after failure, checking the reported reset time") {
          const stopped = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          assert.include(stopped.result ?? "", "stopped at a usage limit");
          assert.include(
            stopped.result ?? "",
            DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
          );
        }

        yield* TestClock.adjust("1 minute");
        yield* sweep;
        const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
        assert.deepEqual(
          childAfter.messages.flatMap((message) => (message.role === "user" ? [message.text] : [])),
          resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// task_cancel promises to stop the task's queued turns in its child thread. A follow-up the
// parent queued there with t3_thread_send is one of them, and a held leftover blocks
// "Turn into project" as unfinished work.
it.effect("task_cancel cancels the follow-up its parent queued in the child", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("task-cancel-queued-follow-up");
    const turns: Array<StartedTurn> = [];
    // Set once the child runs: the provider confirms Stop by ending its turn.
    let onInterrupt: Effect.Effect<void> = Effect.void;
    const layerTest = makeLayer(
      makeAdapter(cwd, turns, () => onInterrupt),
      new Map(),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const parentThreadId = ThreadId.make("thread:task-cancel-follow-up-parent");
      const turnRunning = () =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:task-cancel-follow-up"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate a long task",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);

      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const childRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Run sleep 150",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const childThreadId = task.childThreadId!;
      const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
      const childTurn = (yield* orchestrator.getThreadProjection(childThreadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      onInterrupt = Effect.forEach(
        [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childTurn, status: "interrupted", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: childTurn.providerThreadId,
            providerTurnId: childTurn.id,
            runOrdinal: child.turn.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
        (event) => Queue.offer(child.events, event),
        { discard: true },
      );

      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:task-cancel-follow-up"),
        requestNamespace: "provider-session:task-cancel-follow-up",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:task-cancel-follow-up",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const sent = yield* service.sendToThread(scope, {
        threadId: childThreadId,
        message: "Also check the logs",
        mode: "queue",
        clientRequestId: "queue-follow-up",
      });
      yield* worker.drain();
      assert.equal(sent.status, "queued");

      const cancelled = yield* service.cancelTask(scope, {
        taskId: task.id,
        clientRequestId: "cancel-task",
      });
      yield* worker.drain();
      assert.equal(cancelled.status, "cancel_requested");

      const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(
        childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
        "interrupted",
      );
      const followUp = childAfter.runs.find((run) => run.id === sent.runId)!;
      assert.equal(followUp.status, "cancelled");
      assert.isFalse(Orchestrator.threadHasUnfinishedWork(childAfter));
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "task_cancel drops the follow-ups its family queued at every depth and reports other queued input",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("task-cancel-queued-follow-up");
      const turns: Array<StartedTurn> = [];
      // Set once the child runs: the provider confirms Stop by ending its turn.
      const interrupts = new Map<ProviderTurnId, Effect.Effect<void>>();
      const layerTest = makeLayer(
        makeAdapter(
          cwd,
          turns,
          ({ providerTurnId }) => interrupts.get(providerTurnId) ?? Effect.void,
        ),
        new Map(),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const parentThreadId = ThreadId.make("thread:task-cancel-follow-up-parent");
        const turnRunning = () =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:task-cancel-follow-up"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate a long task",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        const childRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Run sleep 150",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const childThreadId = task.childThreadId!;
        const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const now = yield* DateTime.now;
        const endOnInterrupt = Effect.fnUntraced(function* (started: StartedTurn) {
          const providerTurn = (yield* orchestrator.getThreadProjection(started.turn.threadId))
            .providerTurns[0]!;
          interrupts.set(
            providerTurn.id,
            Effect.forEach(
              [
                {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: { ...providerTurn, status: "interrupted", completedAt: now },
                },
                {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: providerTurn.providerThreadId,
                  providerTurnId: providerTurn.id,
                  runOrdinal: started.turn.runOrdinal,
                  status: "interrupted",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
              (event) => Queue.offer(started.events, event),
              { discard: true },
            ),
          );
        });
        yield* endOnInterrupt(child);

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:task-cancel-follow-up"),
          requestNamespace: "provider-session:task-cancel-follow-up",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:task-cancel-follow-up",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const sent = yield* service.sendToThread(scope, {
          threadId: childThreadId,
          message: "Also check the logs",
          mode: "queue",
          clientRequestId: "queue-follow-up",
        });
        yield* worker.drain();
        assert.equal(sent.status, "queued");

        const grandchildRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate-nested"),
          parentThreadId: childThreadId,
          parentRunId: child.turn.runId,
          parentNodeId: child.turn.rootNodeId,
          task: "Inspect one log.",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(grandchildRunning);
        const grandchildThreadId = (yield* orchestrator.getThreadProjection(childThreadId))
          .subagents[0]!.childThreadId!;
        yield* endOnInterrupt(turns.find((row) => row.turn.threadId === grandchildThreadId)!);
        const nested = yield* service.sendToThread(
          { ...scope, thread: { ...scope.thread!, threadId: childThreadId } },
          { threadId: grandchildThreadId, message: "Also count errors.", mode: "queue" },
        );
        const otherSender = ThreadId.make("thread:outside-the-delegated-family");
        for (const [label, sender] of [
          ["user", undefined],
          ["outside", otherSender],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`leave-queued:${label}`),
            threadId: grandchildThreadId,
            messageId: MessageId.make(`message:leave-queued:${label}`),
            text: `Keep ${label} input.`,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            ...(sender === undefined
              ? { createdBy: "user", creationSource: "web" }
              : { createdBy: "agent", creationSource: "mcp", senderThreadId: sender }),
          });
        }

        const cancelled = yield* service.cancelTask(scope, {
          taskId: task.id,
          clientRequestId: "cancel-task",
        });
        yield* worker.drain();
        assert.equal(cancelled.status, "cancel_requested");

        const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(
          childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
          "interrupted",
        );
        const followUp = childAfter.runs.find((run) => run.id === sent.runId)!;
        assert.equal(followUp.status, "cancelled");
        assert.isFalse(Orchestrator.threadHasUnfinishedWork(childAfter));
        const grandchildAfter = yield* orchestrator.getThreadProjection(grandchildThreadId);
        const remaining = grandchildAfter.runs.filter((run) => run.status === "queued");
        assert.deepEqual(
          grandchildAfter.runs.map((run) => [run.userMessageId, run.status]),
          [
            [grandchildAfter.runs[0]!.userMessageId, "interrupted"],
            [
              grandchildAfter.runs.find((run) => run.id === nested.runId)!.userMessageId,
              "cancelled",
            ],
            [MessageId.make("message:leave-queued:user"), "queued"],
            [MessageId.make("message:leave-queued:outside"), "queued"],
          ],
        );
        assert.isTrue(remaining.every((run) => run.queueHeld === true));
        assert.deepEqual(cancelled.remainingQueued, [
          { threadId: grandchildThreadId, runIds: remaining.map((run) => run.id) },
        ]);

        // A retry names only input still held. The user restarting the thread let it all run.
        for (const [label, dispatchMode] of [
          ["restart", { type: "start_immediately" }],
          ["queue", { type: "queue_after_active" }],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`after-cancel:${label}`),
            threadId: grandchildThreadId,
            messageId: MessageId.make(`message:after-cancel:${label}`),
            text: `Sent after the cancel: ${label}.`,
            attachments: [],
            dispatchMode,
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
        }
        const afterRestart = (yield* orchestrator.getThreadProjection(grandchildThreadId)).runs;
        assert.deepEqual(
          afterRestart
            .filter((run) => run.status === "queued")
            .map((run) => [run.id, run.queueHeld === true]),
          [
            ...remaining.map((run) => [run.id, false]),
            [
              afterRestart.find(
                (run) => run.userMessageId === MessageId.make("message:after-cancel:queue"),
              )!.id,
              false,
            ],
          ],
        );
        const retried = yield* service.cancelTask(scope, {
          taskId: task.id,
          clientRequestId: "cancel-task",
        });
        assert.isUndefined(retried.remainingQueued);
      }).pipe(Effect.provide(layerTest));
    }),
);

// A parent whose turn ended while its delegate keeps running, as t3_thread_list shows it.
const withListedDelegate = <A, E>(
  check: (input: {
    readonly service: OrchestratorMcpService.OrchestratorMcpService["Service"];
    readonly parentThreadId: ThreadId;
    readonly otherThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly listedTaskId: string;
    readonly scopeOf: (threadId: ThreadId) => McpInvocationScope;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("task-listed-delegate");
    const turns: Array<StartedTurn> = [];
    const layerTest = makeLayer(
      makeAdapter(cwd, turns, () => Effect.void),
      new Map(),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const projectId = ProjectId.make("project:task-listed-delegate");
      const parentThreadId = ThreadId.make("thread:task-listed-delegate-parent");
      const otherThreadId = ThreadId.make("thread:task-listed-delegate-other");
      const turnRunning = () =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-other"),
        threadId: otherThreadId,
        projectId,
        title: "Other",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate a long task",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);

      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const childRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Run sleep 900",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;

      // The parent ends its turn while its delegate keeps running.
      const parent = turns.find((entry) => entry.turn.threadId === parentThreadId)!;
      const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
        .providerTurns[0]!;
      const parentSettled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === parentRun.id &&
            event.payload.status !== "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      yield* Effect.forEach(
        [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...parentTurn, status: "completed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: parentTurn.providerThreadId,
            providerTurnId: parentTurn.id,
            runOrdinal: parent.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
        (event) => Queue.offer(parent.events, event),
        { discard: true },
      );
      yield* Fiber.join(parentSettled);
      yield* worker.drain();

      const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
        environmentId: EnvironmentId.make("environment:task-listed-delegate"),
        requestNamespace: `provider-session:${threadId}`,
        thread: {
          threadId,
          providerSessionId: `provider-session:${threadId}`,
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const owner = scopeOf(parentThreadId);
      const listed = yield* service.listThreads(owner, { allProjects: true });
      const pending = listed.threads.find(
        (thread) => thread.threadId === parentThreadId,
      )!.pendingBackgroundTasks;
      const row = (pending ?? []).find((entry) => entry.childThreadId === task.childThreadId);
      assert.isDefined(row);

      yield* check({
        service,
        parentThreadId,
        otherThreadId,
        taskId: task.id,
        listedTaskId: row!.taskId,
        scopeOf,
      });
    }).pipe(Effect.provide(layerTest));
  });

// The id t3_thread_list shows for a delegate must be one task_status and task_cancel take.
it.effect("task_status takes the id t3_thread_list shows for a running delegate", () =>
  withListedDelegate(({ service, parentThreadId, listedTaskId, scopeOf }) =>
    Effect.gen(function* () {
      const status = yield* service
        .taskStatus(scopeOf(parentThreadId), NodeId.make(listedTaskId))
        .pipe(Effect.result);
      assert.isTrue(
        Result.isSuccess(status),
        `task_status rejected the listed id ${listedTaskId}: ${Result.isFailure(status) ? status.failure.message : ""}`,
      );
    }),
  ),
);

// Only the delegating thread can reach its task. Any other thread is told which thread owns it.
it.effect("task_status from another thread names the thread that owns the task", () =>
  withListedDelegate(({ service, parentThreadId, otherThreadId, taskId, scopeOf }) =>
    Effect.gen(function* () {
      const failure = yield* service.taskStatus(scopeOf(otherThreadId), taskId).pipe(Effect.flip);
      assert.equal(failure.code, "task_not_found");
      assert.include(failure.message, parentThreadId);
    }),
  ),
);
