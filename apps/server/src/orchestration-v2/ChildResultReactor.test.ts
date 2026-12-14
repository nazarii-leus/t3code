import { MessageId, type OrchestrationV2StoredEvent, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { ChildResultReactor, layer } from "./ChildResultReactor.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import { makeCloseReplyCheck } from "./CloseReplyCheck.ts";
import { makeReplyAcknowledger, makeReplyDeliveries } from "./ReplyDeliveries.ts";
import { makeReplyRequestReader, recordReplyRequest } from "./ReplyRequests.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

type Run = {
  id: string;
  ordinal: number;
  status: string;
  userMessageId: string;
  startedAt?: string | null;
  restartContinuationOfRunId?: string;
  usageLimitContinuationOfRunId?: string;
  queueHeld?: boolean;
};
type Message = {
  id: string;
  role: "user" | "assistant";
  runId: string | null;
  text: string;
  createdBy: string;
  creationSource: string;
  senderThreadId?: string;
  agentHop?: number;
  notification?: { source: { kind: string }; sourceRunId?: string | undefined } | undefined;
};

const fromLead = (id: string, runId: string): Message => ({
  id,
  role: "user",
  runId,
  text: "Find the codeword.",
  createdBy: "agent",
  creationSource: "mcp",
  senderThreadId: "lead",
});
const answer = (runId: string, text: string): Message => ({
  id: `answer-${runId}`,
  role: "assistant",
  runId,
  text,
  createdBy: "agent",
  creationSource: "provider",
});

const fromUser = (id: string, runId: string): Message => ({
  id,
  role: "user",
  runId,
  text: "Also check the logs.",
  createdBy: "user",
  creationSource: "web",
});
const fromApp = (id: string, runId: string, kind = "subagent"): Message => ({
  id,
  role: "user",
  runId,
  text: "Continue.",
  createdBy: "agent",
  creationSource: "server",
  notification: { source: { kind } },
});
const run = (id: string, status: string, more: Partial<Run> = {}): Run => ({
  id,
  ordinal: Number(id.slice(1)),
  status,
  userMessageId: `m${id.slice(1)}`,
  startedAt: status === "queued" ? null : "2026-12-10T00:00:00.000Z",
  ...more,
});

const harness = (
  runs: Array<Run>,
  messages: Array<Message>,
  options: {
    deleted?: boolean;
    /** Runs whose restart continuation is not decided yet, and what deciding it does. */
    pending?: Set<string>;
    decide?: () => void;
    awaitDecision?: ReturnType<Orchestrator.OrchestratorV2["Service"]["awaitRunContinuation"]>;
    leadArchived?: () => boolean;
    onLeadRead?: Effect.Effect<void>;
    leadDeleted?: () => boolean;
    onDispatch?: (
      command: Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
    ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
    onRunEvent?: (sequence: number) => Effect.Effect<void>;
    onRemoved?: Effect.Effect<void>;
    onSettledRemoved?: Effect.Effect<void>;
    onDiscoveryRemoved?: Effect.Effect<void>;
    requesterRuns?: Array<Run>;
    seenCommands?: Set<unknown>;
    requesterEvents?: Readonly<
      Partial<
        Record<"thread.unarchived" | "thread.deleted", Stream.Stream<OrchestrationV2StoredEvent>>
      >
    >;
    continuationPending?: Orchestrator.OrchestratorV2["Service"]["runContinuationPending"];
    /** The continuation stays undecided for as long as this server runs. */
    undecided?: boolean;
    events?: ReadonlyArray<{ sequence: number; id: string; status: string }>;
    stateDir?: string;
    waitForDelivery?: boolean;
    /** Dispatches that fail before one goes through. */
    failures?: number;
    /** The thread's tags, a sub-session of `lead` unless given. */
    tags?: ReadonlyArray<string>;
    /** A delegated task of the thread named here. */
    delegatedBy?: string;
    turnItems?: ReadonlyArray<unknown>;
    background?: () => ReadonlyArray<{
      taskId: string;
      kind: string;
      awaited?: boolean;
      runId?: string;
    }>;
  } = {},
) => {
  const dispatched: Array<Record<string, unknown>> = [];
  const requesterRuns: Array<Run> = options.requesterRuns ?? [];
  const requesterMessages: Array<Message> = [];
  const seenCommands = options.seenCommands ?? new Set();
  let failures = options.failures ?? 0;
  const streamedFrom: Array<number | undefined> = [];
  const caughtUp = Deferred.makeUnsafe<void>();
  const deciding = Deferred.makeUnsafe<void>();
  const delivered = Deferred.makeUnsafe<void>();
  const commandWaiters = new Map<string, Deferred.Deferred<void>>();
  const thread = {
    id: ThreadId.make("child"),
    title: "Codeword hunt",
    tags: options.tags ?? ["parent:lead", "in:Tasks"],
    lineage: {
      relationshipToParent: options.delegatedBy === undefined ? null : "subagent",
      parentThreadId: options.delegatedBy === undefined ? null : ThreadId.make(options.delegatedBy),
      rootThreadId: ThreadId.make("child"),
    },
    archivedAt: null,
    deletedAt: options.deleted === true ? "2026-12-10T00:00:00.000Z" : null,
  };
  const lead = { id: "lead", tags: [], archivedAt: null, deletedAt: null };
  const peer = { id: "peer", tags: [], archivedAt: null, deletedAt: null };
  const event = (id: string, status: string) =>
    ({ type: "run.updated", threadId: "child", runId: id, payload: { id, status } }) as never;
  const provided = layer.pipe(
    Layer.provideMerge(
      Layer.mock(CommandReceiptStoreV2)({
        getByCommandId: (commandId) =>
          Effect.succeed(
            seenCommands.has(commandId)
              ? Option.some({
                  commandId,
                  threadId: ThreadId.make("lead"),
                  commandType: "queued-run.cancel",
                  status: "accepted",
                  error: null,
                  acceptedAt: DateTime.makeUnsafe(0),
                  resultSequence: 1,
                })
              : Option.none(),
          ),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(Orchestrator.OrchestratorV2)({
        runContinuationPending:
          options.continuationPending ??
          ((candidate) => Effect.sync(() => options.pending?.has(candidate.id) === true)),
        awaitRunContinuation: (candidate) =>
          Deferred.succeed(deciding, undefined).pipe(
            Effect.andThen(
              options.awaitDecision ??
                (options.undecided === true
                  ? Effect.never
                  : Effect.sync(() => {
                      options.pending?.delete(candidate.id);
                      options.decide?.();
                    })),
            ),
          ),
        dispatch: (command) =>
          Effect.gen(function* () {
            yield* options.onDispatch?.(command) ?? Effect.void;
            if (failures > 0) {
              failures -= 1;
              return yield* Effect.die("the database is busy");
            }
            if (!seenCommands.has(command.commandId)) {
              seenCommands.add(command.commandId);
              dispatched.push(command as never);
              if (command.type === "message.dispatch") {
                requesterRuns.push(run("r99", "queued", { userMessageId: command.messageId }));
                requesterMessages.push({
                  id: command.messageId,
                  role: "user",
                  runId: "r99",
                  text: command.text,
                  createdBy: command.createdBy,
                  creationSource: command.creationSource,
                  notification: command.notification,
                });
                yield* Deferred.succeed(delivered, undefined);
                const commandWaiter = commandWaiters.get(command.commandId);
                if (commandWaiter !== undefined) yield* Deferred.succeed(commandWaiter, undefined);
              }
            }
            return { sequence: 1 } as never;
          }),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(EventSink.EventSinkV2)({
        latestSequence: () => Effect.succeed(options.events?.at(-1)?.sequence ?? 0),
        stream: (input) => {
          if (input?.eventType === "thread.unarchived" || input?.eventType === "thread.deleted") {
            return options.requesterEvents?.[input.eventType] ?? Stream.never;
          }
          streamedFrom.push(input?.afterSequence);
          return Stream.fromIterable(
            (options.events ?? [])
              .filter((stored) => stored.sequence > (input?.afterSequence ?? 0))
              .map(
                (stored) =>
                  ({ sequence: stored.sequence, event: event(stored.id, stored.status) }) as never,
              ),
          ).pipe(
            Stream.mapEffect((stored: OrchestrationV2StoredEvent) =>
              (options.onRunEvent?.(stored.sequence) ?? Effect.void).pipe(Effect.as(stored)),
            ),
          );
        },
      }),
    ),
    Layer.provideMerge(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        // A deleted thread has no shell; its record stays until it is purged.
        getThreadShell: (threadId) =>
          Effect.succeed(
            (threadId === "child" && options.deleted !== true
              ? { ...thread, pendingBackgroundTasks: options.background?.() ?? [] }
              : null) as never,
          ),
        findThread: (threadId) =>
          Effect.succeed(
            (threadId === "child"
              ? thread
              : threadId === "peer"
                ? peer
                : {
                    ...lead,
                    deletedAt: options.leadDeleted?.() === true ? DateTime.makeUnsafe(0) : null,
                    archivedAt: options.leadArchived?.() === true ? DateTime.makeUnsafe(0) : null,
                  }) as never,
          ).pipe(
            Effect.tap(() =>
              threadId === "lead" ? (options.onLeadRead ?? Effect.void) : Effect.void,
            ),
          ),
        getMessagesById: (threadId, ids) =>
          Effect.succeed(
            new Map(
              ids.flatMap((id) => {
                const message = (threadId === "child" ? messages : requesterMessages).find(
                  (candidate) => candidate.id === id,
                );
                return message === undefined ? [] : [[id, message as never] as const];
              }),
            ),
          ),
        getThreadRecords: (threadId, _fields, filter) =>
          Effect.succeed(
            (threadId === "child"
              ? {
                  thread,
                  runs,
                  messages: messages.filter(
                    (message) =>
                      (filter?.messageRoles === undefined ||
                        filter.messageRoles.includes(message.role)) &&
                      (filter?.messageSenderThreadId === undefined ||
                        filter.messageSenderThreadId === message.senderThreadId),
                  ),
                  turnItems: options.turnItems ?? [],
                }
              : { thread: lead, runs: requesterRuns, messages: [] }) as never,
          ),
      }),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), options.stateDir ?? { prefix: "t3-child-result-" }),
    ),
    Layer.updateService(FileSystem.FileSystem, (fs) => ({
      ...fs,
      rename: (from, to) =>
        fs
          .rename(from, to)
          .pipe(
            Effect.andThen(
              to.endsWith("/child-result-cursor")
                ? fs
                    .readFileString(to)
                    .pipe(
                      Effect.flatMap((text) =>
                        Number.parseInt(text, 10) === (options.events?.at(-1)?.sequence ?? 0)
                          ? Deferred.succeed(caughtUp, undefined)
                          : Effect.void,
                      ),
                    )
                : Effect.void,
            ),
            Effect.asVoid,
          ),
      remove: (file, removeOptions) =>
        fs
          .remove(file, removeOptions)
          .pipe(
            Effect.andThen(
              /\/child-replies\/pending\/[0-9a-f]{64}$/.test(file)
                ? (options.onRemoved ?? Effect.void)
                : /\/child-replies\/settled\/[0-9a-f]{64}$/.test(file)
                  ? (options.onSettledRemoved ?? Effect.void)
                  : /\/child-replies\/discovery\/[0-9a-f]{64}$/.test(file)
                    ? (options.onDiscoveryRemoved ?? Effect.void)
                    : Effect.void,
            ),
          ),
    })),
    Layer.provideMerge(NodeServices.layer),
  );
  /** Records a sender's wish as t3_thread_send does. */
  const asked = (request: { messageId: string; sender: string; reply: boolean }) =>
    recordReplyRequest({ receiver: "child", ...request }).pipe(Effect.provide(provided));
  const ended = (id: string, status: string) =>
    Effect.gen(function* () {
      const reactor = yield* ChildResultReactor;
      yield* reactor.handle(event(id, status));
    }).pipe(Effect.provide(provided));
  const followUntil = (until: Effect.Effect<unknown> = Effect.void) =>
    Effect.gen(function* () {
      yield* (yield* ChildResultReactor).start();
      if (options.undecided === true) yield* Deferred.await(deciding);
      else yield* Deferred.await(caughtUp);
      if (options.waitForDelivery === true) yield* Deferred.await(delivered);
      yield* until;
    }).pipe(Effect.scoped, Effect.provide(provided));
  const acknowledge = (requester: string, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const acknowledge = yield* makeReplyAcknowledger;
      const engine = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      expect(acknowledge).toBeDefined();
      yield* acknowledge!(
        { dispatch: engine.dispatch, getThreadRecords: projections.getThreadRecords },
        ThreadId.make(requester),
        {
          ...thread,
          lineage: { ...thread.lineage, relationshipToParent: null },
        },
        ids.map((id) => ({ messageId: MessageId.make(id), runId: RunId.make("r1") })),
      );
    }).pipe(Effect.provide(provided));
  return {
    dispatched,
    streamedFrom,
    asked,
    ended,
    follow: followUntil(),
    followUntil,
    acknowledge,
    closeOwed: Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const check = yield* makeCloseReplyCheck(
        projections,
        makeReplyRequestReader(fs, path, stateDir),
        makeReplyDeliveries(fs, path, stateDir),
        yield* CommandReceiptStoreV2,
      );
      return yield* check(thread as never);
    }).pipe(Effect.provide(provided)),
    awaitDeliveryOf: (commandId: string) =>
      Effect.suspend(() => {
        if (seenCommands.has(commandId)) return Effect.void;
        const waiter = Deferred.makeUnsafe<void>();
        commandWaiters.set(commandId, waiter);
        return Deferred.await(waiter);
      }),
  };
};
// A sweep can suspend on real filesystem I/O before registering its next delay.
const trackRetrySleeps = <A, E, R>(effect: Effect.Effect<A, E, R>, sleeps: Queue.Queue<void>) =>
  TestClock.testClockWith((clock) =>
    effect.pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (duration) =>
          clock.sleep(duration).pipe(
            Effect.forkChild({ startImmediately: true }),
            Effect.tap(() =>
              Duration.toMillis(duration) === 5_000 ? Queue.offer(sleeps, undefined) : Effect.void,
            ),
            Effect.flatMap(Fiber.join),
          ),
      }),
    ),
  );

const cards = (dispatched: ReadonlyArray<Record<string, unknown>>) =>
  dispatched.map((command) => [command.commandId, command.text]);

it.effect(
  "brings a child's answer to the parent whose message started the turn, once per turn",
  () =>
    Effect.gen(function* () {
      const { dispatched, ended } = harness(
        [{ id: "r1", ordinal: 1, status: "completed", userMessageId: "m1" }],
        [fromLead("m1", "r1"), answer("r1", "Codeword HERON.")],
      );
      yield* ended("r1", "completed");
      expect(dispatched).toEqual([
        expect.objectContaining({
          type: "message.dispatch",
          threadId: "lead",
          commandId: "server:child-result:child:r1:lead",
          text: '[T3 Code: child session "Codeword hunt" (child) finished the turn that read your message: completed.]\n\nCodeword HERON.',
          dispatchMode: { type: "queue_after_active" },
          creationSource: "server",
        }),
      ]);
    }),
);

const usageLimit = {
  id: "limit-error",
  runId: "r1",
  type: "error",
  status: "failed",
  nodeId: undefined,
  ordinal: 1,
  updatedAt: DateTime.makeUnsafe(0),
  failure: {
    class: "usage_limit",
    resetAt: "2026-12-17T01:00:00.000Z",
  },
};

it.effect("reports a stopped turn as a usage limit with the provider's reset time", () =>
  Effect.gen(function* () {
    const { dispatched, ended } = harness(
      [run("r1", "failed")],
      [fromLead("m1", "r1"), answer("r1", "The provider's limit notice.")],
      { turnItems: [usageLimit] },
    );
    yield* ended("r1", "failed");
    expect(dispatched).toEqual([
      expect.objectContaining({
        text: expect.stringMatching(
          /The turn for your request.*stopped at a usage limit.*2026-12-17T01:00:00.000Z/s,
        ),
      }),
    ]);
  }),
);

it.effect("keeps a requested reply open while the account switch is being decided", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-limit-reply-" });
    const deciding = yield* Deferred.make<void>();
    const switched = yield* Deferred.make<void>();
    const runs = [run("r1", "failed")];
    const messages = [fromLead("m1", "r1")];
    const { asked, dispatched, ended } = harness(runs, messages, {
      tags: [],
      stateDir,
      turnItems: [usageLimit],
      awaitDecision: Deferred.succeed(deciding, undefined).pipe(
        Effect.andThen(Deferred.await(switched)),
      ),
    });
    yield* asked({ messageId: "m1", sender: "lead", reply: true });
    const handling = yield* ended("r1", "failed").pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(deciding), Fiber.join(handling));
    expect(dispatched).toEqual([]);

    runs.push(run("r2", "running", { usageLimitContinuationOfRunId: "r1" }));
    messages.push(fromApp("m2", "r2", "system"));
    yield* Deferred.succeed(switched, undefined);
    yield* Fiber.join(handling);
    expect(dispatched).toEqual([]);

    runs[1] = run("r2", "completed", { usageLimitContinuationOfRunId: "r1" });
    messages.push(answer("r2", "Codeword HERON."));
    yield* ended("r2", "completed");
    yield* ended("r1", "failed");
    expect(cards(dispatched)).toEqual([
      ["server:child-result:child:r1:lead", expect.stringContaining("Codeword HERON.")],
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports a stopped limited turn ahead of an unrelated queued wake", () =>
  Effect.gen(function* () {
    const { dispatched, ended } = harness(
      [run("r1", "failed"), run("r2", "queued")],
      [fromLead("m1", "r1"), fromApp("m2", "r2")],
      { turnItems: [usageLimit] },
    );
    yield* ended("r1", "failed");
    expect(cards(dispatched)).toEqual([
      ["server:child-result:child:r1:lead", expect.stringContaining("stopped at a usage limit")],
    ]);
  }),
);

it.effect("retries an unavailable recovery decision before delivering a result", () =>
  Effect.gen(function* () {
    const read = yield* Deferred.make<void>();
    const switched = yield* Deferred.make<void>();
    const runs = [run("r1", "failed")];
    const messages = [fromLead("m1", "r1")];
    let reads = 0;
    const { dispatched, ended } = harness(runs, messages, {
      turnItems: [usageLimit],
      awaitDecision: Effect.suspend(() => {
        reads += 1;
        return reads === 1
          ? Deferred.succeed(read, undefined).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId: ThreadId.make("child"),
                    cause: "outbox unavailable",
                  }),
                ),
              ),
            )
          : Deferred.await(switched);
      }),
    });
    const waiting = yield* ended("r1", "failed").pipe(Effect.forkChild);
    yield* Deferred.await(read);
    yield* TestClock.adjust("10 seconds");
    expect(reads).toBe(2);
    expect(dispatched).toEqual([]);

    runs.push(run("r2", "completed", { usageLimitContinuationOfRunId: "r1" }));
    messages.push(fromApp("m2", "r2", "system"), answer("r2", "Codeword HERON."));
    yield* Deferred.succeed(switched, undefined);
    yield* Fiber.join(waiting);
    yield* ended("r2", "completed");
    expect(dispatched.map((command) => command.text)).toEqual([
      expect.stringContaining("Codeword HERON."),
    ]);
  }),
);

it.effect.each(["thread.unarchived", "thread.deleted"] as const)(
  "keeps a usage-limit result across restart until the requester gets %s",
  (eventType) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
      const runs = [run("r1", "failed")];
      const messages = [fromLead("m1", "r1")];
      yield* harness(runs, messages, { stateDir }).follow;
      const events = [
        { sequence: 10, id: "r1", status: "failed" },
        { sequence: 20, id: "r2", status: "completed" },
      ];
      const first = harness(runs, messages, {
        stateDir,
        events,
        turnItems: [usageLimit],
        leadArchived: () => true,
      });
      yield* first.follow;
      expect(first.dispatched).toEqual([]);
      const pending = `${stateDir}/userdata/child-replies/pending`;
      expect(yield* fs.readDirectory(pending)).toHaveLength(1);
      expect(yield* fs.readFileString(`${stateDir}/userdata/child-result-cursor`)).toBe("20\n");

      let archived = true;
      let deleted = false;
      const read = yield* Deferred.make<void>();
      const removed = yield* Deferred.make<void>();
      const requesterEvents = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const second = harness(runs, messages, {
        stateDir,
        events,
        turnItems: [usageLimit],
        leadArchived: () => archived,
        leadDeleted: () => deleted,
        onLeadRead: Deferred.succeed(read, undefined).pipe(Effect.asVoid),
        onRemoved: Deferred.succeed(removed, undefined).pipe(Effect.asVoid),
        requesterEvents: { [eventType]: Stream.fromQueue(requesterEvents) },
      });
      const following = yield* second.followUntil(Deferred.await(removed)).pipe(Effect.forkChild);
      yield* Deferred.await(read);
      expect(second.dispatched).toEqual([]);
      archived = false;
      deleted = eventType === "thread.deleted";
      yield* Queue.offer(requesterEvents, {
        sequence: 21,
        event: { type: eventType, threadId: "lead" },
      } as never);
      yield* Fiber.join(following);
      expect(second.streamedFrom).toEqual([20]);
      expect(yield* fs.readDirectory(pending)).toEqual([]);
      expect(second.dispatched.map((command) => command.text)).toEqual(
        deleted ? [] : [expect.stringContaining("stopped at a usage limit")],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("follows a usage-limit continuation back to its requester across another run", () =>
  Effect.gen(function* () {
    const { dispatched, ended } = harness(
      [
        run("r1", "failed"),
        run("r2", "completed"),
        run("r3", "completed", { usageLimitContinuationOfRunId: "r1" }),
      ],
      [
        fromLead("m1", "r1"),
        fromUser("m2", "r2"),
        fromApp("m3", "r3", "system"),
        answer("r3", "Codeword HERON."),
      ],
      { turnItems: [usageLimit] },
    );
    yield* ended("r1", "failed");
    expect(dispatched).toEqual([]);
    yield* ended("r3", "completed");
    expect(dispatched).toEqual([
      expect.objectContaining({
        threadId: "lead",
        text: expect.stringContaining("Codeword HERON."),
      }),
    ]);
  }),
);

it.effect("leaves the user's own turns in a child alone", () =>
  Effect.gen(function* () {
    const { dispatched, ended } = harness(
      [{ id: "r1", ordinal: 1, status: "completed", userMessageId: "m1" }],
      [
        {
          ...fromLead("m1", "r1"),
          createdBy: "user",
          creationSource: "web",
          senderThreadId: undefined,
        },
        answer("r1", "Done."),
      ] as Array<Message>,
    );
    yield* ended("r1", "completed");
    expect(dispatched).toEqual([]);
  }),
);

it.effect("waits past a restart for the turn that goes on, and answers the parent's message", () =>
  Effect.gen(function* () {
    const runs: Array<Run> = [
      { id: "r1", ordinal: 1, status: "interrupted", userMessageId: "m1" },
      {
        id: "r2",
        ordinal: 2,
        status: "running",
        userMessageId: "m2",
        restartContinuationOfRunId: "r1",
      },
    ];
    const continued: Message = {
      id: "m2",
      role: "user",
      runId: "r2",
      text: "Continue.",
      createdBy: "agent",
      creationSource: "server",
    };
    const { dispatched, ended } = harness(runs, [
      fromLead("m1", "r1"),
      continued,
      answer("r2", "Codeword HERON."),
    ]);
    yield* ended("r1", "interrupted");
    expect(dispatched).toEqual([]);
    runs[1] = { ...runs[1]!, status: "completed" };
    yield* ended("r2", "completed");
    expect(dispatched).toEqual([
      expect.objectContaining({
        commandId: "server:child-result:child:r1:lead",
        text: expect.stringContaining("Codeword HERON."),
      }),
    ]);
  }),
);

it.effect("sends a later answer the app woke the child for, as its own card", () =>
  Effect.gen(function* () {
    const wake: Message = {
      id: "m2",
      role: "user",
      runId: "r2",
      text: "A grandchild finished.",
      createdBy: "agent",
      creationSource: "server",
      notification: { source: { kind: "subagent" }, sourceRunId: "r1" },
    };
    const { dispatched, ended } = harness(
      [
        { id: "r1", ordinal: 1, status: "completed", userMessageId: "m1" },
        { id: "r2", ordinal: 2, status: "completed", userMessageId: "m2" },
      ],
      [fromLead("m1", "r1"), answer("r1", "Started a helper."), wake, answer("r2", "All done.")],
    );
    yield* ended("r2", "completed");
    expect(dispatched).toEqual([
      expect.objectContaining({
        commandId: "server:child-result:child:r1:lead",
        text: expect.stringContaining("All done."),
      }),
    ]);
  }),
);

it.effect("gives a new question read in a later wake its own card after the first answer", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const wake: Message = {
      id: "m2",
      role: "user",
      runId: "r2",
      text: "A helper finished.",
      createdBy: "agent",
      creationSource: "server",
      notification: { source: { kind: "subagent" }, sourceRunId: "r1" },
    };
    const runs = [run("r1", "completed")];
    const messages = [fromLead("m1", "r1"), answer("r1", "First.")];
    const requesterRuns: Array<Run> = [];
    const later = harness(runs, messages, {
      stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" }),
      requesterRuns,
    });
    yield* later.ended("r1", "completed");
    runs.push(run("r2", "completed"));
    messages.push(wake, fromLead("m3", "r2"), answer("r2", "Second."));
    yield* later.ended("r2", "completed");
    expect(cards(later.dispatched)).toEqual([
      ["server:child-result:child:r1:lead", expect.stringContaining("First.")],
      ["server:child-result:child:r2:lead", expect.stringContaining("Second.")],
    ]);
    requesterRuns.forEach((card, index) => {
      requesterRuns[index] = {
        ...card,
        status: "completed",
        startedAt: "2026-12-10T00:00:00.000Z",
      };
    });
    expect(yield* later.closeOwed).toBe(false);

    // A follow-up steered into the turn that continues a stopped one shares its single card,
    // which answers both messages.
    // Run ids are encoded in a card's key.
    const continued = "run:r2";
    const restartRuns = [
      run("r1", "cancelled"),
      { ...run("r2", "completed", { restartContinuationOfRunId: "r1" }), id: continued },
    ];
    const restartRequester: Array<Run> = [];
    const restart = harness(
      restartRuns,
      [
        fromLead("m1", "r1"),
        fromApp("m2", continued, "system"),
        fromLead("m3", continued),
        answer(continued, "Both done."),
      ],
      {
        stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" }),
        requesterRuns: restartRequester,
      },
    );
    yield* restart.ended(continued, "completed");
    expect(restart.dispatched).toHaveLength(1);
    restartRequester.forEach((card, index) => {
      restartRequester[index] = {
        ...card,
        status: "completed",
        startedAt: "2026-12-10T00:00:00.000Z",
      };
    });
    expect(yield* restart.closeOwed).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "answers the parent's turn when the user or another turn of the parent waits behind it",
  () =>
    Effect.gen(function* () {
      const user = harness(
        [run("r1", "completed"), run("r2", "queued")],
        [fromLead("m1", "r1"), answer("r1", "Codeword HERON."), fromUser("m2", "r2")],
      );
      yield* user.ended("r1", "completed");
      expect(cards(user.dispatched)).toEqual([
        ["server:child-result:child:r1:lead", expect.stringContaining("Codeword HERON.")],
      ]);

      const runs = [run("r1", "completed"), run("r2", "queued")];
      const twice = harness(runs, [
        fromLead("m1", "r1"),
        answer("r1", "First."),
        fromLead("m2", "r2"),
        answer("r2", "Second."),
      ]);
      yield* twice.ended("r1", "completed");
      runs[1] = run("r2", "completed");
      yield* twice.ended("r2", "completed");
      expect(cards(twice.dispatched)).toEqual([
        ["server:child-result:child:r1:lead", expect.stringContaining("First.")],
        ["server:child-result:child:r2:lead", expect.stringContaining("Second.")],
      ]);
    }),
);

it.effect(
  "waits for the turn the app wakes the child for, and keeps the answer if it is dropped",
  () =>
    Effect.gen(function* () {
      const runs = [run("r1", "completed"), run("r2", "queued")];
      const { dispatched, ended } = harness(runs, [
        fromLead("m1", "r1"),
        answer("r1", "Started a helper."),
        fromApp("m2", "r2"),
      ]);
      yield* ended("r1", "completed");
      expect(dispatched).toEqual([]);
      runs[1] = run("r2", "cancelled", { startedAt: null });
      yield* ended("r2", "cancelled");
      expect(cards(dispatched)).toEqual([
        [
          "server:child-result:child:r1:lead",
          expect.stringMatching(/read your message: completed\.\]\n\nStarted a helper\./),
        ],
      ]);
    }),
);

it.effect("sends nothing when a wake queued behind a running turn is dropped", () =>
  Effect.gen(function* () {
    const runs = [run("r1", "running"), run("r2", "queued")];
    const messages = [fromLead("m1", "r1"), fromApp("m2", "r2")];
    const { dispatched, ended } = harness(runs, messages);
    runs[1] = run("r2", "cancelled", { startedAt: null });
    yield* ended("r2", "cancelled");
    expect(dispatched).toEqual([]);
    runs[0] = run("r1", "completed");
    messages.push(answer("r1", "Committed 7c512d6."));
    yield* ended("r1", "completed");
    expect(cards(dispatched)).toEqual([
      [
        "server:child-result:child:r1:lead",
        expect.stringMatching(/read your message: completed\.\]\n\nCommitted 7c512d6\./),
      ],
    ]);
  }),
);

it.effect("sends nothing when a dropped wake continues a turn that still runs", () =>
  Effect.gen(function* () {
    const runs = [run("r1", "running"), run("r2", "queued")];
    const messages = [
      fromLead("m1", "r1"),
      { ...fromApp("m2", "r2"), notification: { source: { kind: "command" }, sourceRunId: "r1" } },
    ];
    const { dispatched, ended } = harness(runs, messages);
    runs[1] = run("r2", "cancelled", { startedAt: null });
    yield* ended("r2", "cancelled");
    expect(dispatched).toEqual([]);
    runs[0] = run("r1", "completed");
    messages.push(answer("r1", "Committed 7c512d6."));
    yield* ended("r1", "completed");
    expect(cards(dispatched)).toEqual([
      ["server:child-result:child:r1:lead", expect.stringContaining("Committed 7c512d6.")],
    ]);
  }),
);

it.effect(
  "answers a message steered into a running turn, and sends no card for its empty slot",
  () =>
    Effect.gen(function* () {
      // Promoting the queued m2 moved it into r1 and cancelled r2.
      const runs = [run("r1", "running"), run("r2", "cancelled", { startedAt: null })];
      const { dispatched, ended } = harness(runs, [
        fromUser("m1", "r1"),
        fromLead("m2", "r1"),
        answer("r1", "Both done."),
      ]);
      yield* ended("r2", "cancelled");
      expect(dispatched).toEqual([]);
      runs[0] = run("r1", "completed");
      yield* ended("r1", "completed");
      expect(cards(dispatched)).toEqual([
        ["server:child-result:child:r1:lead", expect.stringContaining("Both done.")],
      ]);
    }),
);

it.effect("sends one card across a restart, whichever comes first", () =>
  Effect.gen(function* () {
    const messages = [
      fromLead("m1", "r1"),
      fromApp("m2", "r2", "system"),
      answer("r2", "Codeword HERON."),
    ];
    const runs = [run("r1", "cancelled")];
    const continued = harness(runs, messages, {
      pending: new Set(["r1"]),
      decide: () => runs.push(run("r2", "running", { restartContinuationOfRunId: "r1" })),
    });
    yield* continued.ended("r1", "cancelled");
    expect(continued.dispatched).toEqual([]);
    runs[1] = run("r2", "completed", { restartContinuationOfRunId: "r1" });
    yield* continued.ended("r2", "completed");
    // A replayed event of the stopped turn adds nothing.
    yield* continued.ended("r1", "cancelled");
    expect(cards(continued.dispatched)).toEqual([
      ["server:child-result:child:r1:lead", expect.stringContaining("Codeword HERON.")],
    ]);

    // T3 does not continue the turn: the parent hears that it stopped.
    const given = harness([run("r1", "cancelled")], messages, { pending: new Set(["r1"]) });
    yield* given.ended("r1", "cancelled");
    expect(cards(given.dispatched)).toEqual([
      [
        "server:child-result:child:r1:lead",
        expect.stringContaining("read your message: cancelled."),
      ],
    ]);
  }),
);

it.effect("tells the parent when the child is deleted or its message leaves the queue unread", () =>
  Effect.gen(function* () {
    const deleted = harness([run("r1", "cancelled")], [fromLead("m1", "r1")], { deleted: true });
    yield* deleted.ended("r1", "cancelled");
    expect(cards(deleted.dispatched)).toEqual([
      [
        "server:child-result:child:r1:lead",
        expect.stringContaining("was deleted before it answered"),
      ],
    ]);
    const unread = harness([run("r1", "cancelled", { startedAt: null })], [fromLead("m1", "r1")]);
    yield* unread.ended("r1", "cancelled");
    expect(cards(unread.dispatched)).toEqual([
      ["server:child-result:child:r1:lead", expect.stringContaining("taken off its queue")],
    ]);
  }),
);

it.effect("does not report a pull request wake as the parent's work", () =>
  Effect.gen(function* () {
    const { dispatched, ended } = harness(
      [run("r1", "completed"), run("r2", "completed")],
      [fromLead("m1", "r1"), fromApp("m2", "r2", "monitor"), answer("r2", "Checks pass.")],
    );
    yield* ended("r2", "completed");
    expect(dispatched).toEqual([]);
  }),
);

it.effect("goes on after a restart from the last turn it handled", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const runs = [run("r1", "completed")];
    const messages = [fromLead("m1", "r1"), answer("r1", "Old."), fromLead("m2", "r2")];
    // The first start ever reports nothing that ended before it.
    const before = [{ sequence: 10, id: "r1", status: "completed" }];
    const first = harness(runs, messages, { stateDir, events: before });
    yield* first.follow;
    expect(first.dispatched).toEqual([]);
    // The child's next turn ended while T3 was stopping.
    runs.push(run("r2", "failed"));
    const second = harness(runs, messages, {
      stateDir,
      waitForDelivery: true,
      events: [...before, { sequence: 20, id: "r2", status: "failed" }],
    });
    yield* second.follow;
    expect(second.streamedFrom[0]).toBe(10);
    expect(cards(second.dispatched)).toEqual([
      ["server:child-result:child:r2:lead", expect.stringContaining("read your message: failed.")],
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("tells the parent at once when the user stops the child and its queue is held", () =>
  Effect.gen(function* () {
    for (const behind of [fromLead("m2", "r2"), fromApp("m2", "r2")]) {
      const { dispatched, ended } = harness(
        [run("r1", "interrupted"), run("r2", "queued", { queueHeld: true })],
        [fromLead("m1", "r1"), behind],
      );
      yield* ended("r1", "interrupted");
      expect(cards(dispatched)).toEqual([
        ["server:child-result:child:r1:lead", expect.stringContaining("message: interrupted.")],
      ]);
    }
  }),
);

it.effect("waits when a continuation failed to start and T3 tries it again", () =>
  Effect.gen(function* () {
    const checked = yield* Deferred.make<void>();
    const runs = [
      run("r1", "cancelled"),
      run("r2", "failed", { restartContinuationOfRunId: "r1" }),
    ];
    const { dispatched, ended } = harness(
      runs,
      [
        fromLead("m1", "r1"),
        fromApp("m2", "r2", "system"),
        fromApp("m3", "r3", "system"),
        answer("r3", "Codeword HERON."),
      ],
      {
        continuationPending: () => Deferred.succeed(checked, undefined).pipe(Effect.as(false)),
        decide: () => runs.push(run("r3", "running", { restartContinuationOfRunId: "r2" })),
      },
    );
    const waiting = yield* ended("r2", "failed").pipe(Effect.forkChild);
    yield* Deferred.await(checked);
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(waiting);
    expect(dispatched).toEqual([]);
    runs[2] = run("r3", "completed", { restartContinuationOfRunId: "r2" });
    yield* ended("r3", "completed");
    expect(cards(dispatched)).toEqual([
      ["server:child-result:child:r1:lead", expect.stringContaining("Codeword HERON.")],
    ]);
  }),
);

it.effect("backs off a persistently failing card up to a minute and keeps it pending", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const attempts = yield* Queue.unbounded<void>();
    const sleeps = yield* Queue.unbounded<void>();
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      if (
        Array.isArray(message) &&
        message[0] === "bringing a child session's result to a thread failed"
      ) {
        warnings.push(message[1]);
      }
    });
    const runs = [run("r1", "completed")];
    const messages = [fromLead("m1", "r1"), answer("r1", "Codeword HERON.")];
    yield* harness(runs, messages, { stateDir }).follow;
    const stop = yield* Deferred.make<void>();
    const { dispatched, followUntil } = harness(runs, messages, {
      stateDir,
      events: [{ sequence: 10, id: "r1", status: "completed" }],
      failures: Infinity,
      onDispatch: () => Queue.offer(attempts, undefined).pipe(Effect.asVoid),
    });
    const following = yield* trackRetrySleeps(followUntil(Deferred.await(stop)), sleeps).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      Effect.forkChild,
    );
    yield* Queue.take(sleeps);
    yield* Queue.take(attempts);
    for (const delay of [5, 10, 20, 40, 60, 60]) {
      for (let elapsed = 5; elapsed < delay; elapsed += 5) {
        yield* TestClock.adjust("5 seconds");
        yield* Queue.take(sleeps);
        expect(yield* Queue.size(attempts)).toBe(0);
      }
      yield* TestClock.adjust("5 seconds");
      yield* Queue.take(sleeps);
      expect(yield* Queue.size(attempts)).toBe(1);
      yield* Queue.take(attempts);
    }
    expect(warnings).toHaveLength(7);
    expect(warnings).toEqual(
      warnings.map(() => expect.objectContaining({ threadId: "child", runId: "r1" })),
    );
    yield* Deferred.succeed(stop, undefined);
    yield* Fiber.join(following);
    expect(dispatched).toEqual([]);
    expect(yield* fs.readDirectory(`${stateDir}/userdata/child-replies/pending`)).toHaveLength(1);
    expect(yield* fs.readFileString(`${stateDir}/userdata/child-result-cursor`)).toBe("10\n");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps its place before a turn whose continuation is not decided when T3 stops", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const runs = [run("r1", "cancelled")];
    const messages = [fromLead("m1", "r1")];
    const start = { sequence: 5, id: "r0", status: "completed" };
    yield* harness(runs, messages, { stateDir, events: [start] }).follow;
    const events = [
      start,
      { sequence: 10, id: "r1", status: "cancelled" },
      { sequence: 11, id: "r0", status: "completed" },
    ];
    // T3 stops while the continuation of r1 is still open.
    const stopping = harness(runs, messages, {
      stateDir,
      events,
      pending: new Set(["r1"]),
      undecided: true,
    });
    yield* stopping.follow;
    expect(stopping.dispatched).toEqual([]);
    // The next start finds it was given up.
    const next = harness(runs, messages, { stateDir, events, waitForDelivery: true });
    yield* next.follow;
    expect(cards(next.dispatched)).toEqual([
      ["server:child-result:child:r1:lead", expect.stringContaining("message: cancelled.")],
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["in the same process", "after a restart"] as const)(
  "delivers a reply %s after three discovery failures without blocking a later event",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
      const runs = [run("r1", "interrupted"), run("r2", "completed")];
      const messages = [fromLead("m1", "r1"), fromLead("m2", "r2"), answer("r2", "Later answer.")];
      const events = [
        { sequence: 10, id: "r1", status: "interrupted" },
        { sequence: 20, id: "r2", status: "completed" },
      ];
      yield* harness(runs, messages, { stateDir }).follow;
      const attempts = yield* Queue.unbounded<void>();
      const sleeps = yield* Queue.unbounded<void>();
      const ready = yield* Deferred.make<void>();
      const stop = yield* Deferred.make<void>();
      let attemptsLeft = 3;
      const first = harness(runs, messages, {
        stateDir,
        events,
        continuationPending: () =>
          Effect.suspend(() =>
            attemptsLeft-- <= 0
              ? Effect.succeed(false)
              : Queue.offer(attempts, undefined).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new Orchestrator.OrchestratorProjectionError({
                        threadId: ThreadId.make("child"),
                        cause: "database temporarily busy",
                      }),
                    ),
                  ),
                ),
          ),
        waitForDelivery: true,
      });
      const following = yield* trackRetrySleeps(
        first.followUntil(
          Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(stop))),
        ),
        sleeps,
      ).pipe(Effect.forkChild);
      for (let retry = 0; retry < 2; retry++) {
        yield* Queue.take(attempts);
        // Both discovery and the independent pending-card sweep sleep for five seconds.
        yield* Queue.take(sleeps);
        yield* Queue.take(sleeps);
        yield* TestClock.adjust("5 seconds");
      }
      yield* Queue.take(attempts);
      yield* Deferred.await(ready);
      expect(yield* fs.readFileString(`${stateDir}/userdata/child-result-cursor`)).toBe("20\n");
      expect(first.dispatched.map((command) => command.commandId)).toEqual([
        "server:child-result:child:r2:lead",
      ]);
      const retryDir = `${stateDir}/userdata/child-replies/discovery`;
      expect(yield* fs.exists(retryDir)).toBe(true);
      expect(yield* fs.readDirectory(retryDir)).toHaveLength(1);
      if (mode === "after a restart") {
        yield* Deferred.succeed(stop, undefined);
        yield* Fiber.join(following);
        const recovered = harness(runs, messages, { stateDir, events, waitForDelivery: true });
        yield* recovered.follow;
        expect(recovered.streamedFrom).toEqual([20]);
        expect(recovered.dispatched.map((command) => command.commandId)).toEqual([
          "server:child-result:child:r1:lead",
        ]);
      } else {
        const admitted = yield* first
          .awaitDeliveryOf("server:child-result:child:r1:lead")
          .pipe(Effect.forkChild);
        // Synchronize with the next sweep before advancing the clock again.
        yield* Queue.take(sleeps);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(admitted);
        yield* Deferred.succeed(stop, undefined);
        yield* Fiber.join(following);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("quarantines an undecodable pending reply and logs its path once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const root = `${stateDir}/userdata/child-replies`;
    const name = "a".repeat(64);
    const file = `${root}/pending/${name}`;
    yield* fs.makeDirectory(`${root}/pending`, { recursive: true });
    yield* fs.writeFileString(file, "truncated");
    const sleeps = yield* Queue.unbounded<void>();
    const stop = yield* Deferred.make<void>();
    const warnings: unknown[] = [];
    const logger = Logger.make(({ message }) => {
      if (Array.isArray(message)) warnings.push(message[1]);
    });
    const reactor = harness([], [], { stateDir });
    const following = yield* trackRetrySleeps(
      reactor.followUntil(Deferred.await(stop)),
      sleeps,
    ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })), Effect.forkChild);
    yield* Queue.take(sleeps);
    expect(yield* fs.exists(file)).toBe(false);
    expect(yield* fs.readFileString(`${root}/unreadable/pending/${name}`)).toBe("truncated");
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(sleeps);
    yield* Deferred.succeed(stop, undefined);
    yield* Fiber.join(following);
    expect(warnings).toEqual([expect.objectContaining({ file })]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "retries continuation read errors with a bound and never delivers an undecided result",
  () =>
    Effect.gen(function* () {
      const attempts = yield* Queue.unbounded<void>();
      const sleeps = yield* Queue.unbounded<void>();
      let awaited = false;
      const { ended, dispatched } = harness([run("r1", "failed")], [fromLead("m1", "r1")], {
        continuationPending: () =>
          Queue.offer(attempts, undefined).pipe(
            Effect.andThen(
              Effect.fail(
                new Orchestrator.OrchestratorProjectionError({
                  threadId: ThreadId.make("child"),
                  cause: "outbox unavailable",
                }),
              ),
            ),
          ),
        awaitDecision: Effect.sync(() => {
          awaited = true;
        }),
      });
      const running = yield* trackRetrySleeps(ended("r1", "failed"), sleeps).pipe(Effect.forkChild);
      yield* Queue.take(attempts);
      for (let retry = 0; retry < 2; retry += 1) {
        yield* Queue.take(sleeps);
        yield* TestClock.adjust("5 seconds");
      }
      yield* Fiber.join(running);
      expect(yield* Queue.size(attempts)).toBe(2);
      expect(awaited).toBe(false);
      expect(dispatched).toEqual([]);
    }),
);

it.effect(
  "persists an undecided continuation after the wait deadline and rechecks it on restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
      const runs = [run("r1", "failed")];
      const messages = [fromLead("m1", "r1")];
      yield* harness(runs, messages, { stateDir }).follow;
      const deciding = yield* Deferred.make<void>();
      const events = [{ sequence: 10, id: "r1", status: "failed" }];
      const first = harness(runs, messages, {
        stateDir,
        events,
        pending: new Set(["r1"]),
        awaitDecision: Deferred.succeed(deciding, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const running = yield* first.follow.pipe(Effect.forkChild);
      yield* Deferred.await(deciding);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(running);
      expect(first.dispatched).toEqual([]);
      expect(yield* fs.readFileString(`${stateDir}/userdata/child-result-cursor`)).toBe("10\n");
      expect(yield* fs.readDirectory(`${stateDir}/userdata/child-replies/pending`)).toHaveLength(1);
      const recovered = harness(runs, messages, { stateDir, events, waitForDelivery: true });
      yield* recovered.follow;
      expect(recovered.streamedFrom).toEqual([10]);
      expect(recovered.dispatched).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const fromPeer = (id: string, runId: string): Message => ({
  ...fromLead(id, runId),
  senderThreadId: "peer",
});

it.effect("answers a thread that asked for a reply, once, and nobody who did not", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const runs = [run("r1", "completed"), run("r2", "completed")];
    const messages = [
      fromPeer("m1", "r1"),
      answer("r1", "Codeword HERON."),
      fromPeer("m2", "r2"),
      answer("r2", "Not asked."),
    ];
    const { dispatched, asked, ended } = harness(runs, messages, { tags: [], stateDir });
    yield* asked({ messageId: "m1", sender: "peer", reply: true });
    yield* ended("r1", "completed");
    yield* ended("r2", "completed");
    expect(dispatched.map((command) => [command.threadId, command.text])).toEqual([
      [
        "peer",
        '[T3 Code: thread "Codeword hunt" (child) finished the turn that read your message: completed.]\n\nCodeword HERON.',
      ],
    ]);
    expect(dispatched[0]).toMatchObject({
      commandId: "server:child-result:child:r1:peer",
      notification: { summary: "Reply from Codeword hunt" },
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("waits for an unread steer to move to its own turn, and answers it from there", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const runs = [run("r1", "completed")];
    const steer = { ...fromPeer("m1", "r1") };
    const messages = [steer, answer("r1", "Unrelated.")];
    const turnItems: Array<unknown> = [
      {
        id: "steer-m1",
        type: "user_message",
        status: "pending",
        inputIntent: "steer",
        messageId: "m1",
        runId: "r1",
      },
    ];
    const reactor = harness(runs, messages, { tags: [], stateDir, turnItems });
    yield* reactor.asked({ messageId: "m1", sender: "peer", reply: true });
    yield* reactor.ended("r1", "completed");
    expect(reactor.dispatched).toEqual([]);
    const retryDir = `${stateDir}/userdata/child-replies/discovery`;
    expect(yield* fs.readDirectory(retryDir)).toHaveLength(1);

    // T3 moves the steer the agent did not read to a turn of its own.
    steer.runId = "r2";
    turnItems.length = 0;
    runs.push(run("r2", "completed", { userMessageId: "m1" }));
    messages.push(answer("r2", "The answer to it."));
    yield* reactor.ended("r2", "completed");
    expect(cards(reactor.dispatched)).toEqual([
      ["server:child-result:child:r2:peer", expect.stringContaining("The answer to it.")],
    ]);
    const rechecked = yield* Deferred.make<void>();
    const resumed = harness(runs, messages, {
      tags: [],
      stateDir,
      turnItems,
      onDiscoveryRemoved: Deferred.succeed(rechecked, undefined).pipe(Effect.asVoid),
    });
    yield* resumed.followUntil(Deferred.await(rechecked));
    expect(yield* fs.readDirectory(retryDir)).toEqual([]);
    expect(resumed.dispatched).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("leaves a delegated task's answer to its coordinator to the task's own result", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const task = (stateDir: string, messages: Array<Message>) =>
      harness([run("r1", "completed")], [...messages, answer("r1", "Codeword HERON.")], {
        tags: [],
        delegatedBy: "lead",
        stateDir,
      });
    const both = task(yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" }), [
      fromLead("m1", "r1"),
      fromPeer("m2", "r1"),
    ]);
    yield* both.asked({ messageId: "m1", sender: "lead", reply: true });
    yield* both.asked({ messageId: "m2", sender: "peer", reply: true });
    yield* both.ended("r1", "completed");
    expect(both.dispatched.map((command) => [command.commandId, command.threadId])).toEqual([
      ["server:child-result:child:r1:peer", "peer"],
    ]);
    // Nor does a close wait for a card that is not coming.
    const coordinator = task(yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" }), [
      fromLead("m1", "r1"),
    ]);
    yield* coordinator.asked({ messageId: "m1", sender: "lead", reply: true });
    yield* coordinator.ended("r1", "completed");
    expect(coordinator.dispatched).toEqual([]);
    expect(yield* coordinator.closeOwed).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "never answers a thread's own message to itself, so its turns do not wake each other",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
      const runs = [run("r1", "completed"), run("r2", "completed")];
      const messages = [
        { ...fromLead("m1", "r1"), senderThreadId: "child" },
        answer("r1", "Noted."),
        // What a card to itself would start.
        fromApp("m2", "r2"),
        answer("r2", "Noted again."),
      ];
      const { dispatched, asked, ended } = harness(runs, messages, { tags: [], stateDir });
      yield* asked({ messageId: "m1", sender: "child", reply: true });
      yield* ended("r1", "completed");
      yield* ended("r2", "completed");
      expect(dispatched).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("sends a parent nothing for a message it sent with reply: false", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const { dispatched, asked, ended } = harness(
      [run("r1", "completed")],
      [fromLead("m1", "r1"), answer("r1", "Done.")],
      { stateDir },
    );
    yield* asked({ messageId: "m1", sender: "lead", reply: false });
    yield* ended("r1", "completed");
    expect(dispatched).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "answers the parent and a thread that asked, when both messages were read in one turn",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
      const { dispatched, asked, ended } = harness(
        [run("r1", "completed")],
        [fromLead("m1", "r1"), fromPeer("m2", "r1"), answer("r1", "Codeword HERON.")],
        { stateDir },
      );
      yield* asked({ messageId: "m2", sender: "peer", reply: true });
      yield* ended("r1", "completed");
      expect(dispatched.map((command) => [command.commandId, command.threadId])).toEqual([
        ["server:child-result:child:r1:lead", "lead"],
        ["server:child-result:child:r1:peer", "peer"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("answers the next sender, then retries a card after its dispatch attempts fail", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const runs = [run("r1", "completed")];
    const messages = [fromLead("m1", "r1"), fromPeer("m2", "r1"), answer("r1", "Codeword HERON.")];
    yield* harness(runs, messages, { stateDir }).follow;
    const attempts = yield* Queue.unbounded<void>();
    const sleeps = yield* Queue.unbounded<void>();
    const delivered = yield* Deferred.make<void>();
    let failures = 5;
    const { dispatched, asked, followUntil } = harness(runs, messages, {
      stateDir,
      events: [{ sequence: 10, id: "r1", status: "completed" }],
      onDispatch: (command) =>
        command.type !== "message.dispatch" || command.threadId !== "lead"
          ? Effect.void
          : Queue.offer(attempts, undefined).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  failures-- > 0 ? Effect.die("the database is busy") : Effect.void,
                ),
              ),
            ),
      onRemoved: Effect.suspend(() =>
        dispatched.length === 2
          ? Deferred.succeed(delivered, undefined).pipe(Effect.asVoid)
          : Effect.void,
      ),
    });
    yield* asked({ messageId: "m2", sender: "peer", reply: true });
    const following = yield* trackRetrySleeps(followUntil(Deferred.await(delivered)), sleeps).pipe(
      Effect.forkChild,
    );
    yield* Queue.take(sleeps);
    yield* Queue.take(attempts);
    for (const delay of [5, 10, 20, 40, 60]) {
      for (let elapsed = 5; elapsed <= delay; elapsed += 5) {
        yield* TestClock.adjust("5 seconds");
        if (delay !== 60 || elapsed !== delay) yield* Queue.take(sleeps);
      }
      yield* Queue.take(attempts);
    }
    yield* Fiber.join(following);
    expect(dispatched.map((command) => command.threadId)).toEqual(["peer", "lead"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([true, false])(
  "does not give a requester the answer to an independent workflow (already queued: %s)",
  (queued) =>
    Effect.gen(function* () {
      const runs = [run("r1", "completed")];
      const messages = [fromLead("m1", "r1"), answer("r1", "Original answer.")];
      const workflow = { ...fromApp("m2", "r2"), notification: undefined };
      if (queued) {
        runs.push(run("r2", "queued"));
        messages.push(workflow);
      }
      const { dispatched, ended } = harness(runs, messages);
      yield* ended("r1", "completed");
      runs[1] = run("r2", "completed");
      if (!queued) messages.push(workflow);
      messages.push(answer("r2", "Private workflow answer."));
      yield* ended("r2", "completed");
      expect(dispatched.map((command) => command.text)).toEqual([
        expect.stringContaining("Original answer."),
      ]);
    }),
);

it.effect("only replies after the turn woken by awaited work finishes", () =>
  Effect.gen(function* () {
    const runs = [run("r1", "completed")];
    const messages = [fromLead("m1", "r1"), answer("r1", "Still working.")];
    let awaited = true;
    const { dispatched, ended } = harness(runs, messages, {
      background: () => [{ taskId: "command", kind: "command", awaited }],
    });
    yield* ended("r1", "completed");
    expect(dispatched).toEqual([]);

    awaited = false;
    runs.push(run("r2", "completed"));
    messages.push(
      {
        ...fromApp("m2", "r2", "command"),
        notification: { source: { kind: "command" }, sourceRunId: "r1" },
      },
      answer("r2", "Final answer."),
    );
    yield* ended("r2", "completed");
    expect(dispatched.map((command) => command.text)).toEqual([
      expect.stringContaining("Final answer."),
    ]);
  }),
);

it.effect("holds an answer only for awaited work its own turns started", () =>
  Effect.gen(function* () {
    // The user's turn started work the child waits on; a thread's question came in meanwhile.
    const answered = (startedBy: string) =>
      harness(
        [run("r1", "completed"), run("r2", "completed")],
        [fromUser("m1", "r1"), fromLead("m2", "r2"), answer("r2", "Codeword HERON.")],
        {
          background: () => [{ taskId: "build", kind: "command", awaited: true, runId: startedBy }],
        },
      );
    const other = answered("r1");
    yield* other.ended("r2", "completed");
    expect(cards(other.dispatched)).toEqual([
      ["server:child-result:child:r2:lead", expect.stringContaining("Codeword HERON.")],
    ]);
    const own = answered("r2");
    yield* own.ended("r2", "completed");
    expect(own.dispatched).toEqual([]);
  }),
);

it.effect("does not hold a reply for a command or monitor the child is not waiting on", () =>
  Effect.gen(function* () {
    const { dispatched, ended } = harness(
      [run("r1", "completed")],
      [fromLead("m1", "r1"), answer("r1", "Final answer.")],
      {
        background: () => [
          { taskId: "server", kind: "command" },
          { taskId: "watch", kind: "monitor" },
        ],
      },
    );
    yield* ended("r1", "completed");
    expect(dispatched).toHaveLength(1);
  }),
);

it.effect("includes who interrupted a run and the reason on its card", () =>
  Effect.gen(function* () {
    const { dispatched, ended } = harness(
      [run("r1", "interrupted")],
      [fromLead("m1", "r1"), answer("r1", "Still working.")],
      {
        turnItems: [
          {
            type: "run_interrupt_request",
            runId: "r1",
            message: "Stopped by an agent: the requirements changed",
          },
        ],
      },
    );
    yield* ended("r1", "interrupted");
    expect(dispatched[0]?.text).toContain("Stopped by an agent: the requirements changed");
  }),
);

it.effect("includes the server recovery reason on an interrupted turn's card", () =>
  Effect.gen(function* () {
    const { dispatched, ended } = harness([run("r1", "interrupted")], [fromLead("m1", "r1")], {
      turnItems: [
        {
          id: "turn-item:run:r1:signal:server-recovery",
          type: "system_notice",
          runId: "r1",
          message: "T3 Code restarted before the provider turn finished.",
        },
        { type: "system_notice", runId: "r1", message: "Unrelated notice." },
      ],
    });
    yield* ended("r1", "interrupted");
    expect(dispatched[0]?.text).toContain("T3 Code restarted before the provider turn finished.");
    expect(dispatched[0]?.text).not.toContain("Unrelated notice.");
  }),
);

it.effect("only the requester reading the answer withdraws a queued reply card", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const { dispatched, ended, acknowledge } = harness(
      [run("r1", "completed")],
      [fromLead("m1", "r1"), answer("r1", "The final answer.")],
      { stateDir },
    );
    yield* ended("r1", "completed");
    yield* acknowledge("peer", ["answer-r1"]);
    yield* acknowledge("lead", ["m1"]);
    expect(dispatched.map((command) => command.type)).toEqual(["message.dispatch"]);
    yield* acknowledge("lead", ["answer-r1"]);
    yield* ended("r1", "completed");
    expect(dispatched.map((command) => command.type)).toEqual([
      "message.dispatch",
      "queued-run.cancel",
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a failed reply delivery while advancing the event cursor", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const runs = [run("r1", "completed")];
    const messages = [fromLead("m1", "r1"), answer("r1", "The final answer.")];
    const first = { sequence: 10, id: "r0", status: "completed" };
    yield* harness(runs, messages, { stateDir, events: [first] }).follow;
    const events = [first, { sequence: 20, id: "r1", status: "completed" }];
    const failing = harness(runs, messages, { stateDir, events, failures: 5 });
    yield* failing.follow;
    const recovered = harness(runs, messages, { stateDir, events, waitForDelivery: true });
    yield* recovered.follow;
    expect(recovered.streamedFrom[0]).toBe(20);
    expect(recovered.dispatched).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("prunes an admitted card after it leaves the queue and replays its receipt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const requesterRuns: Array<Run> = [];
    const seenCommands = new Set();
    const runs = [run("r1", "completed")];
    const messages = [fromLead("m1", "r1"), answer("r1", "Codeword HERON.")];
    const removed = yield* Deferred.make<void>();
    const options = { stateDir, requesterRuns, seenCommands };
    const reactor = harness(runs, messages, {
      ...options,
      onSettledRemoved: Deferred.succeed(removed, undefined).pipe(Effect.asVoid),
    });
    yield* reactor.ended("r1", "completed");
    const settled = `${stateDir}/userdata/child-replies/settled`;
    expect(yield* fs.readDirectory(settled)).toHaveLength(1);
    requesterRuns[0] = { ...requesterRuns[0]!, status: "running" };
    yield* reactor.followUntil(Deferred.await(removed));
    expect(yield* fs.readDirectory(settled)).toEqual([]);

    let attempts = 0;
    const replay = harness(runs, messages, {
      ...options,
      onDispatch: () =>
        Effect.sync(() => {
          attempts += 1;
        }),
    });
    yield* replay.ended("r1", "completed");
    expect(attempts).toBe(1);
    expect(replay.dispatched).toEqual([]);
    expect(yield* fs.readDirectory(settled)).toEqual([]);
    expect(yield* fs.readDirectory(`${stateDir}/userdata/child-replies/pending`)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const finishMaintenance = <E>(
  followUntil: (until: Effect.Effect<void>) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const swept = yield* Deferred.make<void>();
    yield* TestClock.testClockWith((clock) =>
      followUntil(Deferred.await(swept)).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (duration) =>
            (Duration.toMillis(duration) === 300_000
              ? Deferred.succeed(swept, undefined)
              : Effect.void
            ).pipe(Effect.andThen(clock.sleep(duration))),
        }),
      ),
    );
  });

it.effect("compacts resolved reply preferences and preserves pending settings", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reply-requests-" });
    const userdata = `${stateDir}/userdata`;
    const file = `${userdata}/reply-requests.jsonl`;
    const requests = [
      ...Array.from({ length: 10_000 }, (_, i) => ({
        messageId: `resolved-${i}`,
        receiver: "child",
        sender: "peer",
        reply: true,
      })),
      { messageId: "pending-yes", receiver: "child", sender: "peer", reply: true },
      { messageId: "pending-no", receiver: "child", sender: "lead", reply: false },
    ];
    yield* fs.makeDirectory(userdata, { recursive: true });
    yield* fs.writeFileString(file, requests.map((request) => JSON.stringify(request)).join("\n"));
    expect(yield* fs.stat(file).pipe(Effect.map(({ size }) => Number(size)))).toBeGreaterThan(
      512 * 1024,
    );
    const requesterRuns: Array<Run> = [];
    const reactor = harness(
      [run("r1", "completed"), run("r2", "queued")],
      [
        ...requests.slice(0, -2).map(({ messageId }) => fromPeer(messageId, "r1")),
        answer("r1", "Done."),
        fromPeer("pending-yes", "r2"),
        fromLead("pending-no", "r2"),
      ],
      { stateDir, requesterRuns },
    );
    yield* reactor.ended("r1", "completed");
    expect(reactor.dispatched).toHaveLength(1);
    requesterRuns[0] = {
      ...requesterRuns[0]!,
      status: "running",
      startedAt: "2026-12-10T00:00:00.000Z",
    };
    yield* finishMaintenance(reactor.followUntil);
    expect(yield* fs.stat(file).pipe(Effect.map(({ size }) => Number(size)))).toBeLessThan(
      512 * 1024,
    );
    const preferences = yield* makeReplyRequestReader(fs, path, userdata);
    expect([...preferences.byMessage.values()]).toEqual(requests.slice(-2));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["started", "withdrawn"] as const)(
  "prunes an acknowledged card once its %s run also proves it was read",
  (result) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
      const requesterRuns: Array<Run> = [];
      const reactor = harness(
        [run("r1", "completed")],
        [fromLead("m1", "r1"), answer("r1", "Codeword HERON.")],
        { stateDir, requesterRuns },
      );
      yield* reactor.ended("r1", "completed");
      expect(yield* reactor.closeOwed).toBe(true);
      if (result === "started") {
        requesterRuns[0] = {
          ...requesterRuns[0]!,
          status: "running",
          startedAt: "2026-12-10T00:00:00.000Z",
        };
      }
      yield* reactor.acknowledge("lead", ["answer-r1"]);
      if (result === "withdrawn") {
        requesterRuns[0] = { ...requesterRuns[0]!, status: "cancelled" };
      }
      expect(yield* reactor.closeOwed).toBe(false);
      const settled = `${stateDir}/userdata/child-replies/settled`;
      expect(yield* fs.readDirectory(settled)).toHaveLength(1);
      yield* finishMaintenance(reactor.followUntil);
      expect(yield* fs.readDirectory(settled)).toEqual([]);
      expect(yield* reactor.closeOwed).toBe(false);
      yield* reactor.ended("r1", "completed");
      expect(
        reactor.dispatched.filter((command) => command.type === "message.dispatch"),
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a read-before-admission marker through cleanup and replay", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const runs = [run("r1", "completed")];
    const messages = [fromLead("m1", "r1"), answer("r1", "Codeword HERON.")];
    const reactor = harness(runs, messages, { stateDir });
    yield* reactor.acknowledge("lead", ["answer-r1"]);
    yield* reactor.follow;
    yield* reactor.ended("r1", "completed");
    expect(reactor.dispatched).toEqual([]);
    expect(yield* fs.readDirectory(`${stateDir}/userdata/child-replies/settled`)).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("advances past a replay while dispatch for its pending card is still in flight", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const runs = [run("r1", "completed")];
    const messages = [fromLead("m1", "r1"), answer("r1", "Codeword HERON.")];
    yield* harness(runs, messages, { stateDir }).follow;
    const dispatching = yield* Deferred.make<void>();
    const reactor = harness(runs, messages, {
      stateDir,
      events: [
        { sequence: 10, id: "r1", status: "completed" },
        { sequence: 20, id: "r1", status: "completed" },
      ],
      onDispatch: () => Deferred.succeed(dispatching, undefined).pipe(Effect.andThen(Effect.never)),
      onRunEvent: (sequence) => (sequence === 20 ? Deferred.await(dispatching) : Effect.void),
    });
    yield* reactor.follow;
    expect(yield* fs.readFileString(`${stateDir}/userdata/child-result-cursor`)).toBe("20\n");
    expect(yield* fs.readDirectory(`${stateDir}/userdata/child-replies/pending`)).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("discards a pending card when its command has a permanent rejection receipt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const reactor = harness(
      [run("r1", "completed")],
      [fromLead("m1", "r1"), answer("r1", "Codeword HERON.")],
      {
        stateDir,
        onDispatch: (command) =>
          Effect.fail(
            new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              detail: "The command was permanently refused.",
            }),
          ),
      },
    );
    yield* reactor.ended("r1", "completed");
    expect(reactor.dispatched).toEqual([]);
    expect(yield* fs.readDirectory(`${stateDir}/userdata/child-replies/pending`)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
