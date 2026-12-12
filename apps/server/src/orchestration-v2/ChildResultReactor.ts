import {
  CommandId,
  type MessageId,
  type OrchestrationV2AppThread,
  type RunId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  subSessionParentOf,
  ThreadId,
} from "@t3tools/contracts";
import { usageLimitResetMessage } from "@t3tools/provider-core/server/failure";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  makeReplyAcknowledger,
  makeReplyDeliveries,
  type ReplyDelivery,
  replyMessageId,
} from "./ReplyDeliveries.ts";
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
    readonly acknowledge: (
      requester: ThreadId,
      source: Pick<OrchestrationV2AppThread, "id" | "tags" | "lineage">,
      page: ReadonlyArray<{ readonly messageId: MessageId; readonly runId: RunId }>,
    ) => Effect.Effect<void>;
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

  const deliveries = makeReplyDeliveries(fs, path, config.stateDir);
  const acknowledgePage = yield* makeReplyAcknowledger;
  const ready = yield* Queue.unbounded<ReplyDelivery>();

  const deliver = Effect.fn("ChildResultReactor.deliver")(
    function* (reply: ReplyDelivery) {
      return yield* deliveries.lock(
        reply,
        Effect.gen(function* () {
          const current = yield* deliveries.settled(reply);
          if (current !== undefined) {
            yield* deliveries.remove(reply);
            return true;
          }
          const requester = yield* projections.findThread(reply.requester);
          if (requester?.archivedAt != null && requester.deletedAt === null) return false;
          if (requester === null || requester.deletedAt !== null) {
            yield* deliveries.settle(reply, { state: "unavailable" });
          } else {
            // Old cursors can replay a reply admitted with the previous message ID.
            const oldKey = `${reply.source}:${reply.legacyResultRunId ?? reply.runId}`;
            const oldKeys = [oldKey, `${oldKey}:${reply.requester}`].filter(
              (key) => key !== reply.key,
            );
            const existing = (yield* projections.getThreadRecords(reply.requester, ["messages"], {
              messageIds: oldKeys.map(replyMessageId),
            })).messages;
            const priorKey = oldKeys.find((key) =>
              existing.some((message) => message.id === replyMessageId(key)),
            );
            if (priorKey !== undefined) {
              yield* deliveries.settle(reply, { state: "admitted", key: priorKey });
              yield* deliveries.remove(reply);
              return true;
            }
            yield* engine.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`server:child-result:${reply.key}`),
              threadId: reply.requester,
              messageId: replyMessageId(reply.key),
              text: reply.text,
              notification: {
                source: { kind: "subagent", childThreadId: reply.source },
                outcome: reply.outcome,
                summary: reply.summary,
                ...(reply.requesterRunId === undefined
                  ? {}
                  : { sourceRunId: reply.requesterRunId }),
              },
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
            });
            yield* deliveries.settle(reply, { state: "admitted", key: reply.key });
          }
          yield* deliveries.remove(reply);
          return true;
        }),
      );
    },
    (effect, reply) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bringing a child session's result to a thread failed", {
            threadId: reply.source,
            to: reply.requester,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
  );

  const retryAt = new Map<string, { readonly at: number; readonly delay: number }>();
  const offerDelivery = Effect.fnUntraced(function* (reply: ReplyDelivery) {
    const now = yield* Clock.currentTimeMillis;
    const retry = retryAt.get(reply.key);
    if (retry !== undefined && retry.at > now) return;
    if (yield* deliver(reply)) {
      retryAt.delete(reply.key);
    } else {
      const delay = Math.min((retry?.delay ?? 2_500) * 2, 60_000);
      retryAt.set(reply.key, { at: now + delay, delay });
    }
  });

  const resumeDeliveries = Effect.fn("ChildResultReactor.resumeDeliveries")(
    function* (requester: ThreadId | undefined) {
      yield* Effect.forEach(
        yield* deliveries.pendingNames,
        (name) =>
          deliveries.pending(name).pipe(
            Effect.flatMap((reply) => {
              if (reply === undefined || (requester !== undefined && reply.requester !== requester))
                return Effect.void;
              if (requester !== undefined) retryAt.delete(reply.key);
              return offerDelivery(reply);
            }),
            Effect.catchCause((cause) =>
              Effect.logWarning("reading a pending reply failed", { name, cause }),
            ),
          ),
        { concurrency: 8, discard: true },
      );
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("loading pending replies failed", { cause }),
        ),
      ),
  );

  /**
   * Sends the card this ended turn owes, or returns the turn a restart may still continue;
   * `decided` says that question is settled.
   */
  const settle = Effect.fn("ChildResultReactor.settle")(function* (
    event: OrchestrationV2DomainEvent,
    decided: boolean,
    waitDelivery: boolean,
  ) {
    if (event.type !== "run.updated" || !ENDED.has(event.payload.status)) return null;
    // Most finished turns are not a child's: the thread says so before history is read.
    const thread = yield* projections.findThread(event.threadId);
    if (thread === null) return null;
    const parentId = subSessionParentOf(thread);
    const replies = yield* readReplyRequests;
    if (parentId === null && !replies.sendersByReceiver.has(thread.id)) return null;
    const { runs, messages } = yield* projections.getThreadRecords(event.threadId, [
      "runs",
      "messages",
    ]);
    const ended = runs.find((run) => run.id === event.payload.id);
    if (ended === undefined || !ENDED.has(ended.status)) return null;
    // Who wants the answer of this turn: the sender that asked for it, else the parent unless it
    // declined. A message steered into a turn, or promoted to one, belongs to the turn that read it.
    // Several senders' messages read in one turn each get the answer.
    const requestsByRun = new Map<RunId, Map<string, RunId | undefined>>();
    for (const message of messages) {
      if (message.role !== "user" || message.runId === null) continue;
      const preference = replies.byMessage.get(message.id);
      const request = preference?.receiver === thread.id ? preference : undefined;
      const requester =
        request?.reply === true
          ? request.sender
          : request === undefined && parentId !== null && message.senderThreadId === parentId
            ? parentId
            : undefined;
      if (requester === undefined || requester === thread.id) continue;
      let requesters = requestsByRun.get(message.runId);
      if (requesters === undefined) {
        requesters = new Map();
        requestsByRun.set(message.runId, requesters);
      }
      requesters.set(requester, request?.senderRunId ?? requesters.get(requester));
    }
    const startingMessages = new Map(messages.map((message) => [message.id, message]));
    const continuationOf = (run: OrchestrationV2Run) => {
      const message = startingMessages.get(run.userMessageId);
      return (
        run.usageLimitContinuationOfRunId ??
        run.restartContinuationOfRunId ??
        message?.delegatedCompletion?.parentRunId ??
        message?.notification?.sourceRunId
      );
    };
    // Older background wakes did not record their source run.
    const wokenByApp = (run: OrchestrationV2Run) => {
      const message = startingMessages.get(run.userMessageId);
      const kind = message?.notification?.source.kind;
      return (
        continuationOf(run) !== undefined ||
        ((message?.creationSource === "server" || message?.creationSource === "provider") &&
          (kind === "command" ||
            kind === "subagent" ||
            kind === "background_task" ||
            kind === "delegated_task"))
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
    const indexById = new Map(byOrdinal.map((run, index) => [run.id, index]));
    // Back from the ended turn to the one that read the parent's message, over the app's wakes.
    const work: Array<OrchestrationV2Run> = [];
    for (let index = indexById.get(ended.id) ?? -1; index >= 0;) {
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
      const source = continuationOf(run);
      if (source !== undefined) {
        const earlier = indexById.get(source);
        if (earlier === undefined || earlier >= index) break;
        index = earlier;
        continue;
      }
      if (requestsByRun.has(run.id)) break;
      // The user's turn, or another thread's: nothing here answers the parent.
      if (!wokenByApp(run) && (run === ended || !cancelledBeforeStart(run))) return null;
      index -= 1;
    }
    const requesters = new Map(work.flatMap((run) => [...(requestsByRun.get(run.id) ?? [])]));
    if (requesters.size === 0 || work[0] === undefined) return null;
    // A held message waits for the user, who may never release it.
    if (
      byOrdinal.some(
        (run) =>
          run.ordinal > ended.ordinal &&
          run.queueHeld !== true &&
          continuationOf(run) === ended.id &&
          !cancelledBeforeStart(run),
      )
    )
      return null;
    const next = byOrdinal.find(
      (run) => run.ordinal > ended.ordinal && run.queueHeld !== true && LIVE.has(run.status),
    );
    const result = work.findLast((run) => !cancelledBeforeStart(run)) ?? work[0];
    const stopped = result.status === "cancelled" || result.status === "interrupted";
    const failure = result.status === "failed" ? yield* failureOf(result) : undefined;
    const limited = failure?.class === "usage_limit";
    if (next !== undefined && !limited && result.usageLimitContinuationOfRunId === undefined) {
      // The app goes on with this work in the next turn, so the answer is not final yet.
      if (continuationOf(next) === undefined && wokenByApp(next) && !requestsByRun.has(next.id))
        return null;
    }
    if (result.status === "completed" && thread.deletedAt === null) {
      const shell = yield* projections.getThreadShell(thread.id);
      if (backgroundWorkHoldsCompletion(shell?.pendingBackgroundTasks ?? [])) return null;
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
    const answer =
      result.status === "completed"
        ? (messages
            .filter((message) => message.role === "assistant" && message.runId === result.id)
            .at(-1)
            ?.text.trim() ?? "")
        : "";
    const resultKey = work[0].id;
    const legacyResultRunId = work.find(
      (run, index) => work[index + 1]?.usageLimitContinuationOfRunId === run.id,
    )?.id;
    const stopReason =
      stopped && !cancelledBeforeStart(result)
        ? (yield* projections.getThreadRecords(thread.id, ["turnItems"], {
            turnItemRunIds: [result.id],
            turnItemTypes: ["run_interrupt_request"],
          })).turnItems.findLast(
            (item) => item.type === "run_interrupt_request" && item.runId === result.id,
          )
        : undefined;
    const reason =
      stopReason?.type === "run_interrupt_request" ? stopReason.message : failure?.message;
    let retryDelivery = false;
    for (const [requester, requesterRunId] of requesters) {
      const kind = requester === parentId ? "child session" : "thread";
      const name = `${kind} "${thread.title.replaceAll('"', "'")}" (${thread.id})`;
      const reply: ReplyDelivery = {
        source: thread.id,
        runId: result.id,
        requester: ThreadId.make(requester),
        key: [thread.id, resultKey, requester].map(encodeURIComponent).join(":"),
        ...(legacyResultRunId === undefined ? {} : { legacyResultRunId }),
        ...(requesterRunId === undefined ? {} : { requesterRunId }),
        text: [
          thread.deletedAt !== null && stopped
            ? `[T3 Code: ${name} was deleted before it answered your message.]`
            : cancelledBeforeStart(result)
              ? `[T3 Code: your message to ${name} was taken off its queue before it was read.]`
              : limited
                ? `[T3 Code: The turn for your request in the ${kind} (${thread.id}) stopped at a usage limit. ${usageLimitResetMessage(failure.resetAt)}]`
                : `[T3 Code: ${name} finished the turn that read your message: ${result.status}.]`,
          ...(reason === undefined || limited ? [] : ["", reason]),
          ...(answer === ""
            ? []
            : [
                "",
                answer.length > RESULT_MAX_CHARS
                  ? `${answer.slice(0, RESULT_MAX_CHARS)}\n[Cut; read the rest with t3_thread_read.]`
                  : answer,
              ]),
        ].join("\n"),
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
      };
      const staged = yield* deliveries.lock(
        reply,
        Effect.gen(function* () {
          if ((yield* deliveries.settled(reply)) !== undefined) return false;
          yield* deliveries.stage(reply);
          return true;
        }),
      );
      if (!staged) continue;
      if (waitDelivery) {
        const accepted = yield* deliver(reply);
        retryDelivery ||= !accepted;
      } else {
        yield* Queue.offer(ready, reply);
      }
    }
    return retryDelivery ? ("retry" as const) : null;
  });

  const attempt = (event: OrchestrationV2DomainEvent, decided = false, waitDelivery = false) =>
    settle(event, decided, waitDelivery).pipe(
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
    waitDelivery = false,
  ) {
    let candidate = initial;
    let decided = false;
    let delay = 250;
    for (;;) {
      if (candidate === "retry") {
        yield* Effect.sleep(waitDelivery ? delay : 5_000);
        delay = Math.min(delay * 2, 5_000);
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
      const result = yield* attempt(event, decided, waitDelivery);
      if (result === null) return;
      candidate = result;
    }
  });

  const handle: ChildResultReactor["Service"]["handle"] = Effect.fn("ChildResultReactor.handle")(
    function* (event) {
      const result = yield* attempt(event, false, true);
      if (result !== null) yield* finish(event, result, true);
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
      const cursorWrites = yield* Semaphore.make(1);
      const savePosition = Ref.get(position).pipe(
        Effect.flatMap((sequence) =>
          sequence === null
            ? Effect.void
            : saveCursor([...open].reduce((low, entry) => Math.min(low, entry - 1), sequence)),
        ),
        cursorWrites.withPermit,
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
      yield* forkParked(resumeDeliveries(undefined).pipe(Effect.repeat(deliveryRetry)));
      yield* forkParked(
        engine.streamDomainEvents.pipe(
          Stream.filter((event) => event.type === "thread.unarchived"),
          Stream.runForEach((event) => resumeDeliveries(event.threadId)),
        ),
      );
      yield* forkParked(
        Stream.fromQueue(ready).pipe(
          Stream.mapEffect(offerDelivery, { concurrency: 8 }),
          Stream.runDrain,
        ),
      );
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

  const acknowledge: ChildResultReactor["Service"]["acknowledge"] = (requester, source, page) =>
    acknowledgePage?.(
      {
        getThreadRecords: projections.getThreadRecords,
        dispatch: engine.dispatch,
      },
      requester,
      source,
      page,
    ) ?? Effect.void;
  return { start, handle, acknowledge } satisfies ChildResultReactor["Service"];
});

export const layer = Layer.effect(ChildResultReactor, make);
