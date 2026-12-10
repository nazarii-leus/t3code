import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import { ChildResultReactor, layer } from "./ChildResultReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

type Run = { id: string; ordinal: number; status: string; userMessageId: string };
type Message = {
  id: string;
  role: "user" | "assistant";
  runId: string | null;
  text: string;
  createdBy: string;
  creationSource: string;
  senderThreadId?: string;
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

const harness = (runs: Array<Run>, messages: Array<Message>) => {
  const dispatched: Array<Record<string, unknown>> = [];
  const provided = layer.pipe(
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.empty,
        dispatch: (command) => {
          dispatched.push(command as never);
          return Effect.succeed({ sequence: 1 } as never);
        },
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: (threadId) =>
          Effect.succeed(
            (threadId === "child"
              ? {
                  id: "child",
                  tags: ["parent:lead", "in:Tasks"],
                  lineage: { relationshipToParent: null, parentThreadId: null },
                }
              : null) as never,
          ),
        getThreadRecords: (threadId) =>
          Effect.succeed(
            (threadId === "child"
              ? {
                  thread: {
                    id: "child",
                    title: "Codeword hunt",
                    tags: ["parent:lead", "in:Tasks"],
                    lineage: { relationshipToParent: null, parentThreadId: null },
                    archivedAt: null,
                    deletedAt: null,
                  },
                  runs,
                  messages,
                }
              : { thread: { id: threadId, archivedAt: null, deletedAt: null } }) as never,
          ),
      }),
    ),
  );
  const ended = (id: string, status: string) =>
    Effect.gen(function* () {
      const reactor = yield* ChildResultReactor;
      yield* reactor.handle({
        type: "run.updated",
        threadId: "child",
        payload: { id, status },
      } as never);
    }).pipe(Effect.provide(provided));
  return { dispatched, ended };
};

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
          commandId: "server:child-result:child:r1",
          text: '[T3 Code: thread "Codeword hunt" (child), which this thread started, finished the turn your message started: completed.]\n\nCodeword HERON.',
          dispatchMode: { type: "queue_after_active" },
          creationSource: "server",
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
      { id: "r2", ordinal: 2, status: "running", userMessageId: "m2" },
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
        commandId: "server:child-result:child:r2",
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
        commandId: "server:child-result:child:r2",
        text: expect.stringContaining("All done."),
      }),
    ]);
  }),
);
