import { nextAgentHop } from "./AgentMessagePolicy.ts";
import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  subSessionParentOf,
  ThreadId,
} from "@t3tools/contracts";
import { usageLimitResetMessage } from "@t3tools/provider-core/server/failure";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeReplyRequestReader } from "./ReplyRequests.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";

const RESULT_MAX_CHARS = 4_000;
const CURSOR_FILE = "child-result-cursor";
const CONTINUATION_RETRY_GRACE = "5 seconds";
const deliveryRetry = Schedule.spaced("5 seconds");
const ENDED = new Set(["completed", "failed", "cancelled", "interrupted"]);
const LIVE = new Set(["queued", "preparing", "starting", "running", "waiting"]);

/**
 * Brings an answer back to whoever asked: a turn that read a message from a session's parent, or
 * from a thread that asked for a reply, with the app's wakes right after it, ends in one card for
 * that thread. A parent that sent `reply: false` gets none; delegated tasks have their own wake.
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
  const eventSink = yield* EventSink.EventSinkV2;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readReplyRequests = makeReplyRequestReader(fs, path, config.stateDir);

  /**
   * Sends the card this ended turn owes, or returns the turn a restart may still continue;
   * `decided` says that question is settled.
   */
  const settle = Effect.fn("ChildResultReactor.settle")(function* (
    event: OrchestrationV2DomainEvent,
    decided: boolean,
  ) {
    if (event.type !== "run.updated" || !ENDED.has(event.payload.status)) return null;
    // Most finished turns are not a child's: the thread says so before history is read.
    const thread = yield* projections.findThread(event.threadId);
    if (thread === null) return null;
    const parentId = subSessionParentOf(thread);
    const replies = yield* readReplyRequests;
    if (parentId === null && !replies.receivers.has(thread.id)) return null;
    const { runs, messages } = yield* projections.getThreadRecords(event.threadId, [
      "runs",
      "messages",
    ]);
    const ended = runs.find((run) => run.id === event.payload.id);
    if (ended === undefined) return null;
    // Who wants the answer of this turn: the sender that asked for it, else the parent unless it
    // declined. A message steered into a turn, or promoted to one, belongs to the turn that read it.
    // Several senders' messages read in one turn each get the answer.
    const requestersOf = (run: OrchestrationV2Run): string[] => [
      ...new Set(
        messages.flatMap((message) => {
          if (message.role !== "user" || message.runId !== run.id) return [];
          const request = replies.byMessage.get(message.id);
          // A thread's answer to itself is its own turn; a card would wake it again without end.
          if (request?.reply === true) return request.sender === thread.id ? [] : [request.sender];
          return request === undefined && parentId !== null && message.senderThreadId === parentId
            ? [parentId]
            : [];
        }),
      ),
    ];
    const readsParent = (run: OrchestrationV2Run) => requestersOf(run).length > 0;
    // A pull request the child watches is its own business; other wakes go on with its work.
    const wokenByApp = (run: OrchestrationV2Run) => {
      const message = messages.find((entry) => entry.id === run.userMessageId);
      return (
        message?.creationSource === "provider" ||
        (message?.creationSource === "server" && message.notification?.source.kind !== "monitor")
      );
    };
    const failureOf = (run: OrchestrationV2Run) =>
      projections
        .getThreadRecords(thread.id, ["turnItems"], {
          turnItemRunIds: [run.id],
          turnItemTypes: ["error"],
        })
        .pipe(Effect.map(({ turnItems }) => latestRootProviderFailure(run, turnItems)));
    const byOrdinal = runs.toSorted((left, right) => left.ordinal - right.ordinal);
    // Back from the ended turn to the one that read the parent's message, over the app's wakes.
    const work: Array<OrchestrationV2Run> = [];
    for (let index = byOrdinal.indexOf(ended); index >= 0;) {
      const run = byOrdinal[index]!;
      // An ordinary queued wake cannot take over a request that stopped at a usage limit.
      if (
        run !== ended &&
        run.status === "failed" &&
        work[0]?.usageLimitContinuationOfRunId !== run.id &&
        (yield* failureOf(run))?.class === "usage_limit"
      )
        return null;
      work.unshift(run);
      // The continuation resumed a specific turn, even if the queue ran other work in between.
      const source = run.usageLimitContinuationOfRunId;
      if (source !== undefined) {
        index = byOrdinal.findIndex(
          (candidate) => candidate.id === source && candidate.ordinal < run.ordinal,
        );
        continue;
      }
      if (readsParent(run)) break;
      // The user's turn, or another thread's: nothing here answers the parent.
      if (!wokenByApp(run) && (run === ended || !cancelledBeforeStart(run))) return null;
      index -= 1;
    }
    const requesters = [...new Set(work.flatMap(requestersOf))];
    if (requesters.length === 0 || work[0] === undefined) return null;
    // A held message waits for the user, who may never release it.
    const next = byOrdinal.find(
      (run) => run.ordinal > ended.ordinal && LIVE.has(run.status) && run.queueHeld !== true,
    );
    const result = work.findLast((run) => !cancelledBeforeStart(run)) ?? work[0];
    const stopped = result.status === "cancelled" || result.status === "interrupted";
    const failure = result.status === "failed" ? yield* failureOf(result) : undefined;
    const limited = failure?.class === "usage_limit";
    if (next !== undefined && !limited && result.usageLimitContinuationOfRunId === undefined) {
      // The app goes on with this work in the next turn, so the answer is not final yet.
      if (wokenByApp(next) && !readsParent(next)) return null;
      // The parent stopped its own request for a new one.
      if (stopped && !cancelledBeforeStart(result) && readsParent(next)) return null;
    }
    if (result.status !== "completed" && thread.deletedAt === null) {
      if (
        runs.some(
          (run) =>
            run.ordinal > ended.ordinal &&
            (run.restartContinuationOfRunId === result.id ||
              run.usageLimitContinuationOfRunId === result.id),
        )
      )
        return null;
      const mayContinue =
        // Even when the effect just settled, read the runs again after observing that fact.
        limited ||
        (yield* engine.runContinuationPending(result)) ||
        // T3 tries again when a restart continuation fails before the agent took its prompt.
        (result.status === "failed" && result.restartContinuationOfRunId !== undefined);
      if (mayContinue && !decided) return result;
    }
    const answer = limited
      ? ""
      : (messages
          .filter((message) => message.role === "assistant" && message.runId === result.id)
          .at(-1)
          ?.text.trim() ?? "");
    const resultKey =
      work.find((run, index) => work[index + 1]?.usageLimitContinuationOfRunId === run.id)?.id ??
      result.id;
    let retryDelivery = false;
    for (const [index, requester] of requesters.entries()) {
      const parent = yield* projections.findThread(ThreadId.make(requester));
      if (parent === null || parent.deletedAt !== null) continue;
      if (parent.archivedAt !== null) {
        retryDelivery = true;
        continue;
      }
      const kind = requester === parentId ? "child session" : "thread";
      const name = `${kind} "${thread.title.replaceAll('"', "'")}" (${thread.id})`;
      const key =
        index === 0 ? `${thread.id}:${resultKey}` : `${thread.id}:${resultKey}:${requester}`;
      // One card that keeps failing does not hold back the others of this turn.
      const accepted = yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:child-result:${key}`),
          threadId: parent.id,
          agentHop: nextAgentHop(messages.find((message) => message.id === result.userMessageId)),
          messageId: MessageId.make(`message:child-result:${key}`),
          text: [
            thread.deletedAt !== null && stopped
              ? `[T3 Code: ${name} was deleted before it answered your message.]`
              : cancelledBeforeStart(result)
                ? `[T3 Code: your message to ${name} was taken off its queue before it was read.]`
                : limited
                  ? `[T3 Code: The turn for your request in the ${kind} (${thread.id}) stopped at a usage limit. ${usageLimitResetMessage(failure.resetAt)}]`
                  : `[T3 Code: ${name} finished the turn that read your message: ${result.status}.]`,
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
            source: { kind: "subagent", childThreadId: thread.id },
            outcome:
              result.status === "completed"
                ? "completed"
                : result.status === "failed"
                  ? "failed"
                  : "cancelled",
            summary: limited
              ? "Turn stopped at a usage limit"
              : requester === parentId
                ? `Result from ${thread.title}`
                : `Reply from ${thread.title}`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.sandbox,
          Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") }),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("bringing a child session's result to a thread failed", {
              threadId: thread.id,
              to: requester,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
      retryDelivery ||= !accepted;
    }
    return retryDelivery ? ("retry" as const) : null;
  });

  const attempt = (event: OrchestrationV2DomainEvent, decided = false) =>
    settle(event, decided).pipe(
      Effect.sandbox,
      Effect.catchCause((cause) =>
        Effect.logWarning("bringing a child session's result to its parent failed", {
          threadId: event.threadId,
          runId: event.runId,
          cause,
        }).pipe(Effect.as("retry" as const)),
      ),
    );

  const finish = Effect.fn("ChildResultReactor.finish")(function* (
    event: OrchestrationV2DomainEvent,
    initial: Exclude<Effect.Success<ReturnType<typeof attempt>>, null>,
  ) {
    let candidate = initial;
    let decided = false;
    for (;;) {
      if (candidate === "retry") {
        yield* Effect.sleep("5 seconds");
      } else {
        // The retry of a failed restart continuation is written in answer to this same event.
        if (candidate.status === "failed" && candidate.restartContinuationOfRunId !== undefined) {
          yield* Effect.sleep(CONTINUATION_RETRY_GRACE);
        }
        yield* engine.awaitRunContinuation(candidate).pipe(
          Effect.sandbox,
          Effect.tapError((cause) =>
            Effect.logWarning("waiting for a child session's continuation failed", {
              threadId: event.threadId,
              runId: event.runId,
              cause,
            }),
          ),
          Effect.retry(deliveryRetry),
          Effect.orDie,
        );
        decided = true;
      }
      const result = yield* attempt(event, decided);
      if (result === null) return;
      candidate = result;
    }
  });

  const handle: ChildResultReactor["Service"]["handle"] = Effect.fn("ChildResultReactor.handle")(
    function* (event) {
      const result = yield* attempt(event);
      if (result !== null) yield* finish(event, result);
    },
  );

  // The last handled event outlives the process: a turn that ended while T3 was stopping, or that
  // the next start cancels before this listens, still reaches the parent.
  const cursorPath = path.join(config.stateDir, CURSOR_FILE);
  const saveCursor = (sequence: number) =>
    writeFileStringAtomically({ filePath: cursorPath, contents: `${sequence}\n` }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Effect.logWarning("saving the child result cursor failed", { cause }),
      ),
    );
  const readCursor = Effect.gen(function* () {
    const latest = yield* eventSink.latestSequence();
    const saved = yield* fs.readFileString(cursorPath).pipe(
      Effect.map((text) => Number.parseInt(text, 10)),
      Effect.orElseSucceed(() => Number.NaN),
    );
    // No file yet, or a database restored from an older copy: only what comes from now on.
    return Number.isSafeInteger(saved) && saved <= latest ? saved : latest;
  });

  const start: ChildResultReactor["Service"]["start"] = Effect.fn("ChildResultReactor.start")(
    function* () {
      // Read before recovery runs, which ends turns while this still waits for activation.
      const first = yield* readCursor.pipe(
        Effect.tap(saveCursor),
        Effect.catchCause((cause) =>
          Effect.logWarning("reading the child result cursor failed", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
      const position = yield* Ref.make(first);
      // Events whose turn may still continue: until that is decided, a restart reads them again.
      const open = new Set<number>();
      const savePosition = Ref.get(position).pipe(
        Effect.flatMap((sequence) =>
          sequence === null
            ? Effect.void
            : saveCursor([...open].reduce((low, entry) => Math.min(low, entry - 1), sequence)),
        ),
      );
      const follow = Effect.gen(function* () {
        const afterSequence = (yield* Ref.get(position)) ?? (yield* readCursor);
        yield* Stream.runForEach(
          eventSink.stream({ afterSequence, eventType: "run.updated" }),
          Effect.fnUntraced(function* (stored) {
            const { event, sequence } = stored;
            if (event.type !== "run.updated" || !ENDED.has(event.payload.status)) return;
            const result = yield* attempt(event);
            if (result !== null) {
              open.add(sequence);
              yield* Effect.forkScoped(
                finish(event, result).pipe(
                  Effect.andThen(Effect.sync(() => open.delete(sequence))),
                  Effect.andThen(savePosition),
                ),
              );
            }
            yield* Ref.set(position, sequence);
            yield* savePosition;
          }),
        );
      });
      yield* forkParked(
        follow.pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning("child result event stream failed; following it again", { cause }),
          ),
          Effect.retry(Schedule.spaced("5 seconds")),
          Effect.ignore,
        ),
      );
    },
  );

  return { start, handle } satisfies ChildResultReactor["Service"];
});

export const layer = Layer.effect(ChildResultReactor, make);
