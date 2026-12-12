import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { ChildResultReactor, layer } from "./ChildResultReactor.ts";
import { recordReplyRequest } from "./ReplyRequests.ts";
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
  notification?: { source: { kind: string }; sourceRunId?: string } | undefined;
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
    /** The continuation stays undecided for as long as this server runs. */
    undecided?: boolean;
    events?: ReadonlyArray<{ sequence: number; id: string; status: string }>;
    stateDir?: string;
    waitForDelivery?: boolean;
    /** Dispatches that fail before one goes through. */
    failures?: number;
    /** The thread's tags, a sub-session of `lead` unless given. */
    tags?: ReadonlyArray<string>;
    turnItems?: ReadonlyArray<unknown>;
    background?: () => ReadonlyArray<{ taskId: string; kind: string; awaited?: boolean }>;
  } = {},
) => {
  const dispatched: Array<Record<string, unknown>> = [];
  const requesterRuns: Array<Run> = [];
  let failures = options.failures ?? 0;
  const streamedFrom: Array<number | undefined> = [];
  // Done once the reactor has handled every event it was given.
  const followed = Deferred.makeUnsafe<void>();
  const delivered = Deferred.makeUnsafe<void>();
  const thread = {
    id: ThreadId.make("child"),
    title: "Codeword hunt",
    tags: options.tags ?? ["parent:lead", "in:Tasks"],
    lineage: {
      relationshipToParent: null,
      parentThreadId: null,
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
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.empty,
        runContinuationPending: (candidate) =>
          Effect.sync(() => options.pending?.has(candidate.id) === true),
        awaitRunContinuation: (candidate) =>
          options.awaitDecision ??
          (options.undecided === true
            ? Effect.never
            : Effect.sync(() => {
                options.pending?.delete(candidate.id);
                options.decide?.();
              })),
        dispatch: (command) =>
          Effect.suspend(() => {
            if (failures > 0) {
              failures -= 1;
              return Effect.die("the database is busy");
            }
            if (!dispatched.some((entry) => entry.commandId === command.commandId)) {
              dispatched.push(command as never);
              if (command.type === "message.dispatch") {
                requesterRuns.push(run("r99", "queued", { userMessageId: command.messageId }));
              }
            }
            return Deferred.succeed(delivered, undefined).pipe(Effect.as({ sequence: 1 } as never));
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(EventSink.EventSinkV2)({
        latestSequence: () => Effect.succeed(options.events?.at(-1)?.sequence ?? 0),
        stream: (input) => {
          streamedFrom.push(input?.afterSequence);
          return Stream.fromIterable(
            (options.events ?? [])
              .filter((stored) => stored.sequence > (input?.afterSequence ?? 0))
              .map(
                (stored) =>
                  ({ sequence: stored.sequence, event: event(stored.id, stored.status) }) as never,
              ),
          ).pipe(
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(followed, undefined)).pipe(Stream.drain),
            ),
          );
        },
      }),
    ),
    Layer.provide(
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
                    archivedAt: options.leadArchived?.() === true ? DateTime.makeUnsafe(0) : null,
                  }) as never,
          ).pipe(
            Effect.tap(() =>
              threadId === "lead" ? (options.onLeadRead ?? Effect.void) : Effect.void,
            ),
          ),
        getThreadRecords: (threadId) =>
          Effect.succeed(
            (threadId === "child"
              ? { thread, runs, messages, turnItems: options.turnItems ?? [] }
              : { thread: lead, runs: requesterRuns, messages: [] }) as never,
          ),
      }),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), options.stateDir ?? { prefix: "t3-child-result-" }),
    ),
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
  const follow = Effect.gen(function* () {
    yield* (yield* ChildResultReactor).start();
    yield* Deferred.await(followed);
    if (options.waitForDelivery === true) yield* Deferred.await(delivered);
  }).pipe(Effect.scoped, Effect.provide(provided));
  const acknowledge = (requester: string, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const reactor = yield* ChildResultReactor;
      yield* reactor.acknowledge(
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
    follow,
    acknowledge,
  };
};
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

it.effect("keeps a usage-limit result for an archived requester until unarchive", () =>
  Effect.gen(function* () {
    let archived = true;
    const read = yield* Deferred.make<void>();
    const { dispatched, ended } = harness([run("r1", "failed")], [fromLead("m1", "r1")], {
      turnItems: [usageLimit],
      leadArchived: () => archived,
      onLeadRead: Deferred.succeed(read, undefined).pipe(Effect.asVoid),
    });
    const waiting = yield* ended("r1", "failed").pipe(Effect.forkChild);
    yield* Deferred.await(read);
    yield* TestClock.adjust("10 seconds");
    expect(dispatched).toEqual([]);
    archived = false;
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(waiting);
    expect(dispatched.map((command) => command.text)).toEqual([
      expect.stringContaining("stopped at a usage limit"),
    ]);
  }),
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

it.live("waits when a continuation failed to start and T3 tries it again", () =>
  Effect.gen(function* () {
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
      { decide: () => runs.push(run("r3", "running", { restartContinuationOfRunId: "r2" })) },
    );
    yield* ended("r2", "failed");
    expect(dispatched).toEqual([]);
    runs[2] = run("r3", "completed", { restartContinuationOfRunId: "r2" });
    yield* ended("r3", "completed");
    expect(cards(dispatched)).toEqual([
      ["server:child-result:child:r1:lead", expect.stringContaining("Codeword HERON.")],
    ]);
  }),
);

it.live("tries a card again when sending it fails", () =>
  Effect.gen(function* () {
    const { dispatched, ended } = harness(
      [run("r1", "completed")],
      [fromLead("m1", "r1"), answer("r1", "Codeword HERON.")],
      { failures: 2 },
    );
    yield* ended("r1", "completed");
    expect(dispatched).toHaveLength(1);
  }),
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

it.live("answers the next sender, then retries a card after its dispatch attempts fail", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-result-" });
    const { dispatched, asked, ended } = harness(
      [run("r1", "completed")],
      [fromLead("m1", "r1"), fromPeer("m2", "r1"), answer("r1", "Codeword HERON.")],
      { stateDir, failures: 5 },
    );
    yield* asked({ messageId: "m2", sender: "peer", reply: true });
    yield* ended("r1", "completed");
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
