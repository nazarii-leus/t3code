import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  threadParentTagOf,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const RESULT_MAX_CHARS = 4_000;
const ENDED = new Set(["completed", "failed", "cancelled", "interrupted"]);
const LIVE = new Set(["queued", "preparing", "starting", "running", "waiting"]);

/**
 * Brings a child session's answer back to the thread that started it: when the child settles
 * after work the parent's message started (its own turn, or turns the app woke it for since,
 * such as a continuation after a restart or a grandchild's result), the parent gets a card with
 * the child's last answer, after its own current turn. Delegated tasks have their own wake.
 */
export class ChildResultReactor extends Context.Service<
  ChildResultReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ChildResultReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const handle: ChildResultReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "run.updated" || !ENDED.has(event.payload.status)) return;
      // Most finished turns are not a child's: the shell says so before history is read.
      const shell = yield* projections.getThreadShell(event.threadId);
      if (shell === null || shell.lineage.relationshipToParent === "subagent") return;
      const parentId = threadParentTagOf(shell.tags);
      if (parentId === null) return;
      const child = yield* projections.getThreadRecords(event.threadId, ["runs", "messages"]);
      const ended = child.runs.find((run) => run.id === event.payload.id);
      if (ended === undefined) return;
      // While more work is queued or running in the child, the answer is not final yet.
      if (child.runs.some((run) => run.ordinal > ended.ordinal && LIVE.has(run.status))) return;
      // The parent's message this turn answers: this run's, or the one a continuation goes on from.
      const byOrdinal = child.runs
        .filter((run) => run.ordinal <= ended.ordinal)
        .toSorted((left, right) => right.ordinal - left.ordinal);
      let origin: (typeof child.runs)[number] | undefined;
      for (const run of byOrdinal) {
        const message = child.messages.find((entry) => entry.id === run.userMessageId);
        if (message?.senderThreadId === parentId) {
          origin = run;
          break;
        }
        // The user took over the child, or another thread asked it: not the parent's turn.
        if (
          message === undefined ||
          (message.creationSource !== "server" && message.creationSource !== "provider")
        ) {
          return;
        }
      }
      if (origin === undefined) return;
      const parent = yield* projections.getThreadRecords(ThreadId.make(parentId), []);
      if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
      const answer =
        child.messages
          .filter((message) => message.role === "assistant" && message.runId === ended.id)
          .at(-1)
          ?.text.trim() ?? "";
      const status = event.payload.status;
      const outcome =
        status === "completed" ? "completed" : status === "failed" ? "failed" : "cancelled";
      // One card per settled turn: a later turn the app woke the child for brings a new answer.
      const key = `${child.thread.id}:${ended.id}`;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:child-result:${key}`),
        threadId: ThreadId.make(parentId),
        messageId: MessageId.make(`message:child-result:${key}`),
        text: [
          `[T3 Code: thread "${child.thread.title.replaceAll('"', "'")}" (${child.thread.id}), which this thread started, finished the turn your message started: ${status}.]`,
          ...(answer === ""
            ? []
            : [
                "",
                answer.length > RESULT_MAX_CHARS
                  ? `${answer.slice(0, RESULT_MAX_CHARS)}\n[Cut; read the rest with t3_thread_read.]`
                  : answer,
              ]),
        ].join("\n"),
        notification: {
          source: { kind: "subagent", childThreadId: child.thread.id },
          outcome,
          summary: `Result from ${child.thread.title}`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bringing a child session's result to its parent failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: ChildResultReactor["Service"]["start"] = Effect.fn("ChildResultReactor.start")(
    function* () {
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, handle).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("child result event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies ChildResultReactor["Service"];
});

export const layer = Layer.effect(ChildResultReactor, make);
