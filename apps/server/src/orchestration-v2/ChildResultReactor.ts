import {
  CommandId,
  MessageId,
  type RunId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  subSessionParentOf,
  ThreadId,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { usageLimitResetMessage } from "@t3tools/provider-core/server/failure";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import { nextAgentHop } from "./AgentMessagePolicy.ts";
import { replyCardWasRead } from "./CloseReplyCheck.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  makeReplyDeliveries,
  queuedReplyRun,
  type ReplyDelivery,
  type ReplyDiscovery,
  replyContinuationOf,
  replyMessageId,
  withdrawQueuedReply,
} from "./ReplyDeliveries.ts";
import {
  compactReplyRequests,
  makeReplyRequestReader,
  taskCoordinatorOf,
} from "./ReplyRequests.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";

const RESULT_MAX_CHARS = 4_000;
const CURSOR_FILE = "child-result-cursor";
const CONTINUATION_RETRY_GRACE = "5 seconds";
const RETRY_DELAY = 5_000;
const MAX_DELIVERY_DELAY = 60_000;
const WORKERS = 8;
const retrySchedule = Schedule.spaced(RETRY_DELAY);
const discoveryRetries = { times: 2, schedule: retrySchedule };
const ENDED = new Set(["completed", "failed", "cancelled", "interrupted"]);
const LIVE = new Set(["queued", "preparing", "starting", "running", "waiting"]);

/** A message asked about is a steer the agent did not confirm, which T3 has yet to move or drop. */
class UnreadSteerPending extends Schema.TaggedError<UnreadSteerPending>()("UnreadSteerPending", {
  threadId: Schema.String,
  runId: Schema.String,
}) {}
const isUnreadSteerPending = Schema.is(UnreadSteerPending);
const steerPending = <E>(cause: Cause.Cause<E>) =>
  Option.exists(Cause.findErrorOption(cause), isUnreadSteerPending);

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

  const deliveries = makeReplyDeliveries(fs, path, config.stateDir);
  const receipts = Option.getOrUndefined(yield* Effect.serviceOption(CommandReceiptStoreV2));
  // The pending files are the queue of record. A dropped in-memory wake is picked up by the sweep.
  const ready = yield* Queue.dropping<ReplyDelivery>(WORKERS);

  const discover = Effect.fn("ChildResultReactor.discover")(function* (
    threadId: ThreadId,
    runId: RunId,
    decided: boolean,
  ) {
    // Most finished turns are not a child's: the thread says so before history is read.
    const thread = yield* projections.findThread(threadId);
    if (thread === null) return null;
    const parentId = subSessionParentOf(thread);
    const coordinator = taskCoordinatorOf(thread);
    const replies = yield* readReplyRequests;
    if (parentId === null && !replies.sendersByReceiver.has(thread.id)) return null;
    const { runs, messages } = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
    const ended = runs.find((run) => run.id === runId);
    if (ended === undefined || !ENDED.has(ended.status)) return null;
    // Who wants the answer of this turn: the sender that asked for it, else the parent unless it
    // declined. A message steered into a turn, or promoted to one, belongs to the turn that read it.
    // Several senders' messages read in one turn each get the answer.
    const requestsByRun = new Map<RunId, Map<string, RunId | undefined>>();
    const requested = new Set<string>();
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
      if (requester === undefined || requester === thread.id || requester === coordinator) continue;
      requested.add(message.id);
      let requesters = requestsByRun.get(message.runId);
      if (requesters === undefined) {
        requesters = new Map();
        requestsByRun.set(message.runId, requesters);
      }
      requesters.set(requester, request?.senderRunId ?? requesters.get(requester));
    }
    const startingMessages = new Map(messages.map((message) => [message.id, message]));
    const continuationOf = (run: OrchestrationV2Run) =>
      replyContinuationOf(run, startingMessages.get(run.userMessageId));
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
    // A steer the agent did not confirm reading moves to a turn of its own, or is dropped at
    // Stop. Until T3 has done either, this turn's answer is not the answer to it.
    const { turnItems: unread } = yield* projections.getThreadRecords(thread.id, ["turnItems"], {
      turnItemRunIds: work.flatMap((run) => (requestsByRun.has(run.id) ? [run.id] : [])),
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["pending"],
    });
    if (
      unread.some(
        (item) =>
          item.type === "user_message" &&
          item.status === "pending" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
          requested.has(item.messageId),
      )
    )
      return yield* new UnreadSteerPending({ threadId: thread.id, runId: ended.id });
    // A card is named by the last turn here that read its sender's message, so a new question
    // read in a later wake is not taken for an answer already sent.
    const askedIn = new Map(
      work.flatMap((run) =>
        [...(requestsByRun.get(run.id)?.keys() ?? [])].map((id) => [id, run.id]),
      ),
    );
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
    // A wake dropped behind a running turn: that turn's own end brings the answer.
    if (!ENDED.has(result.status)) return null;
    const stopped = result.status === "cancelled" || result.status === "interrupted";
    const failure = result.status === "failed" ? yield* failureOf(result) : undefined;
    const limited = failure?.class === "usage_limit";
    if (next !== undefined && !limited && result.usageLimitContinuationOfRunId === undefined) {
      // The app goes on with this work in the next turn, so the answer is not final yet.
      if (continuationOf(next) === undefined && wokenByApp(next) && !requestsByRun.has(next.id))
        return null;
    }
    if (result.status === "completed" && thread.deletedAt === null) {
      // Work another turn started wakes that turn, not this one; work of no known turn holds.
      const own = new Set<string>(work.map((run) => run.id));
      const shell = yield* projections.getThreadShell(thread.id);
      if (
        backgroundWorkHoldsCompletion(
          (shell?.pendingBackgroundTasks ?? []).filter(
            (task) => task.runId === undefined || own.has(task.runId),
          ),
        )
      )
        return null;
    }
    let continuationPending = false;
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
      if (!decided) {
        const pending = yield* engine.runContinuationPending(result);
        continuationPending =
          pending ||
          limited ||
          // A failed restart continuation may be retried before the agent reads its prompt.
          (result.status === "failed" && result.restartContinuationOfRunId !== undefined);
      }
    }
    const answer =
      result.status === "completed"
        ? (messages
            .filter((message) => message.role === "assistant" && message.runId === result.id)
            .at(-1)
            ?.text.trim() ?? "")
        : "";
    const legacyResultRunId = work.find(
      (run, index) => work[index + 1]?.usageLimitContinuationOfRunId === run.id,
    )?.id;
    const recoveryNoticeId = derive.runSignalTurnItem({
      runId: result.id,
      signal: "server-recovery",
    });
    const stopReasons =
      stopped && !cancelledBeforeStart(result)
        ? (yield* projections.getThreadRecords(thread.id, ["turnItems"], {
            turnItemRunIds: [result.id],
            turnItemTypes: ["run_interrupt_request", "system_notice"],
          })).turnItems
        : [];
    const interrupt = stopReasons.findLast(
      (item) => item.type === "run_interrupt_request" && item.runId === result.id,
    );
    const recovery = stopReasons.findLast(
      (item) => item.type === "system_notice" && item.id === recoveryNoticeId,
    );
    const reason =
      (recovery?.type === "system_notice" ? recovery.message : undefined) ??
      (interrupt?.type === "run_interrupt_request" ? interrupt.message : undefined) ??
      failure?.message;
    const repliesToStage: Array<ReplyDelivery> = [];
    for (const [requester, requesterRunId] of requesters) {
      const kind = requester === parentId ? "child session" : "thread";
      const name = `${kind} "${thread.title.replaceAll('"', "'")}" (${thread.id})`;
      const reply: ReplyDelivery = {
        source: thread.id,
        runId: result.id,
        requester: ThreadId.make(requester),
        key: [thread.id, askedIn.get(requester) ?? work[0].id, requester]
          .map(encodeURIComponent)
          .join(":"),
        agentHop: nextAgentHop(startingMessages.get(result.userMessageId)),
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
      repliesToStage.push(reply);
    }
    return { result, continuationPending, replies: repliesToStage };
  });

  const stageResult = Effect.fn("ChildResultReactor.stageResult")(function* (
    { threadId, runId }: ReplyDiscovery,
    retry: boolean,
  ) {
    // An unread steer is waited for by the persisted recheck, not retried in place.
    const attempt = <A, E>(effect: Effect.Effect<A, E>, message: string) => {
      const logged = effect.pipe(
        Effect.sandbox,
        Effect.tapError((cause) =>
          steerPending(cause)
            ? Effect.void
            : Effect.logWarning(message, { threadId, runId, cause }),
        ),
      );
      return retry
        ? logged.pipe(Effect.retry({ ...discoveryRetries, while: (cause) => !steerPending(cause) }))
        : logged;
    };
    const find = (decided: boolean) =>
      attempt(discover(threadId, runId, decided), "reading a child session's result failed");
    let found = yield* find(false);
    if (found === null) return [];
    let deferred = false;
    if (found.continuationPending) {
      // The retry of a failed restart continuation is written in answer to this same event.
      if (
        found.result.status === "failed" &&
        found.result.restartContinuationOfRunId !== undefined
      ) {
        yield* Effect.sleep(CONTINUATION_RETRY_GRACE);
      }
      const decision = yield* attempt(
        engine.awaitRunContinuation(found.result),
        "waiting for a child session's continuation failed",
      ).pipe(Effect.timeoutOption("30 seconds"));
      if (Option.isSome(decision)) {
        // The continuation may have committed while the decision was pending.
        found = yield* find(true);
        if (found === null) return [];
      } else {
        // A usage limit can stay armed for hours. Persist the recheck with each
        // reply so the worker and the event cursor can move on.
        deferred = true;
      }
    }
    const replies = found.replies.map((reply) =>
      deferred ? { ...reply, continuationEventRunId: runId } : reply,
    );
    return yield* Effect.filter(replies, (reply) =>
      attempt(
        Effect.gen(function* () {
          // A replay of already-durable work must not wait on delivery or withdrawal.
          if ((yield* deliveries.settled(reply)) !== undefined) return false;
          const existing = yield* deliveries.pendingFor(reply);
          if (
            existing !== undefined &&
            (existing.continuationEventRunId === undefined ||
              reply.continuationEventRunId !== undefined)
          )
            return true;
          return yield* deliveries.lock(
            reply,
            Effect.gen(function* () {
              if ((yield* deliveries.settled(reply)) !== undefined) return false;
              const pending = yield* deliveries.pendingFor(reply);
              if (
                pending === undefined ||
                (pending.continuationEventRunId !== undefined &&
                  reply.continuationEventRunId === undefined)
              ) {
                yield* deliveries.stage(reply);
              }
              return true;
            }),
          );
        }),
        "staging a child session's reply failed",
      ),
    );
  });

  const discoveryRetryAt = new Map<string, { readonly at: number; readonly delay: number }>();
  const stageEvent = Effect.fn("ChildResultReactor.stageEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    if (event.type !== "run.updated" || !ENDED.has(event.payload.status)) return [];
    const discovery = { threadId: event.threadId, runId: event.payload.id };
    return yield* stageResult(discovery, true).pipe(
      Effect.catch(() =>
        deliveries.deferDiscovery(discovery).pipe(
          Effect.tap(() => setRetry(discoveryRetryAt, deliveries.discoveryName(discovery))),
          Effect.as([]),
        ),
      ),
    );
  });

  const engineAccess = {
    getThreadRecords: projections.getThreadRecords,
    dispatch: engine.dispatch,
  };

  const deliver = Effect.fn("ChildResultReactor.deliver")(function* (reply: ReplyDelivery) {
    const requester = yield* projections.findThread(reply.requester);
    if (requester === null || requester.deletedAt !== null) {
      yield* deliveries.remove(reply);
      return "done" as const;
    }
    const settled = yield* deliveries.settled(reply);
    if (settled !== undefined) {
      if (settled.state === "read" && settled.key !== undefined) {
        yield* withdrawQueuedReply(engineAccess, reply.requester, settled.key);
      }
      yield* deliveries.remove(reply);
      return "done" as const;
    }
    if (requester.archivedAt !== null) return "parked" as const;

    if (reply.continuationEventRunId !== undefined) {
      const eventRunId = reply.continuationEventRunId;
      let found = yield* discover(reply.source, eventRunId, true);
      if (found?.result.id === reply.runId) {
        if (yield* engine.runContinuationPending(found.result)) return "parked" as const;
        found = yield* discover(reply.source, eventRunId, true);
      }
      const updated = found?.replies.find(
        (candidate) => candidate.runId === reply.runId && candidate.requester === reply.requester,
      );
      if (updated === undefined) {
        yield* deliveries.remove(reply);
        return "done" as const;
      }
      reply = updated;
      yield* deliveries.stage(reply);
    }

    // Old cursors can replay a reply admitted with the previous message ID.
    const oldKey = `${reply.source}:${reply.legacyResultRunId ?? reply.runId}`;
    const oldKeys = [oldKey, `${oldKey}:${reply.requester}`].filter((key) => key !== reply.key);
    const existing = (yield* projections.getThreadRecords(reply.requester, ["messages"], {
      messageIds: oldKeys.map(replyMessageId),
    })).messages;
    const priorKey = oldKeys.find((key) =>
      existing.some((message) => message.id === replyMessageId(key)),
    );
    if (priorKey !== undefined) {
      yield* deliveries.settle(reply, { state: "admitted", key: priorKey });
    } else {
      const outcome = yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:child-result:${reply.key}`),
          threadId: reply.requester,
          messageId: replyMessageId(reply.key),
          ...(reply.agentHop === undefined ? {} : { agentHop: reply.agentHop }),
          text: reply.text,
          notification: {
            source: { kind: "subagent", childThreadId: reply.source },
            outcome: reply.outcome,
            summary: reply.summary,
            ...(reply.requesterRunId === undefined ? {} : { sourceRunId: reply.requesterRunId }),
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as("admitted" as const),
          Effect.catchTags({
            OrchestratorChildResultRecipientArchivedError: () => Effect.succeed("parked" as const),
            OrchestratorCommandPreviouslyRejectedError: (cause) =>
              Effect.logWarning("child session reply has a rejected command receipt", {
                threadId: reply.source,
                runId: reply.runId,
                to: reply.requester,
                cause,
              }).pipe(Effect.as("discard" as const)),
          }),
        );
      if (outcome === "parked") return "parked" as const;
      if (outcome === "discard") {
        yield* deliveries.remove(reply);
        return "done" as const;
      }
      if (
        (yield* queuedReplyRun(projections.getThreadRecords, reply.requester, reply.key)) !==
        undefined
      ) {
        yield* deliveries.settle(reply, { state: "admitted", key: reply.key, hasReceipt: true });
      }
    }
    yield* deliveries.remove(reply);
    return "done" as const;
  });

  const setRetry = Effect.fnUntraced(function* (
    retries: Map<string, { readonly at: number; readonly delay: number }>,
    name: string,
    parked = false,
  ) {
    const last = retries.get(name);
    const delay = parked
      ? MAX_DELIVERY_DELAY
      : Math.min(last === undefined ? RETRY_DELAY : last.delay * 2, MAX_DELIVERY_DELAY);
    retries.set(name, { at: (yield* Clock.currentTimeMillis) + delay, delay });
  });

  const retryAt = new Map<string, { readonly at: number; readonly delay: number }>();
  const offerDelivery = Effect.fnUntraced(function* (reply: ReplyDelivery, wake = false) {
    yield* deliveries.lock(
      reply,
      Effect.gen(function* () {
        const name = deliveries.name(reply);
        const retry = retryAt.get(name);
        if (!wake && retry !== undefined && retry.at > (yield* Clock.currentTimeMillis)) return;
        const result = yield* deliveries.pendingFor(reply).pipe(
          Effect.flatMap((pending) =>
            pending === undefined
              ? Effect.succeed("done" as const)
              : deliver(pending).pipe(Effect.timeout("30 seconds")),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("bringing a child session's result to a thread failed", {
              threadId: reply.source,
              runId: reply.runId,
              to: reply.requester,
              cause,
            }).pipe(Effect.as("retry" as const)),
          ),
        );
        if (result === "done") {
          retryAt.delete(name);
        } else {
          yield* setRetry(retryAt, name, result === "parked");
        }
      }),
    );
  });

  const resumeDeliveries = Effect.fn("ChildResultReactor.resumeDeliveries")(
    function* (requester: ThreadId | undefined) {
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.forEach(
        yield* deliveries.pendingNames,
        (name) => {
          if (requester === undefined && (retryAt.get(name)?.at ?? 0) > now) return Effect.void;
          return deliveries.pendingForSweep(name).pipe(
            Effect.flatMap((reply) =>
              reply === undefined || (requester !== undefined && reply.requester !== requester)
                ? Effect.void
                : offerDelivery(reply, requester !== undefined),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("reading a pending reply failed", { name, cause }),
            ),
          );
        },
        { concurrency: WORKERS, discard: true },
      );
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("loading pending replies failed", { cause }),
        ),
      ),
  );

  const resumeDiscovery = Effect.fn("ChildResultReactor.resumeDiscovery")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.forEach(
        yield* deliveries.discoveryNames,
        (name) =>
          Effect.gen(function* () {
            if ((discoveryRetryAt.get(name)?.at ?? 0) > now) return;
            const discovery = yield* deliveries.discovery(name);
            if (discovery !== undefined) {
              const replies = yield* stageResult(discovery, false);
              yield* deliveries.finishDiscovery(name);
              yield* Queue.offerAll(ready, replies);
            }
            discoveryRetryAt.delete(name);
          }).pipe(
            Effect.catchCause((cause) =>
              (steerPending(cause)
                ? Effect.logDebug("a child session's result waits for an unread steer to move", {
                    name,
                  })
                : Effect.logWarning("retrying a child session's result failed", { name, cause })
              ).pipe(Effect.andThen(setRetry(discoveryRetryAt, name))),
            ),
          ),
        { concurrency: WORKERS, discard: true },
      );
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("loading child result retries failed", { cause }),
        ),
      ),
  );

  const readBeforeAdmission = new Set<string>();
  const pruneSettled = Effect.fn("ChildResultReactor.pruneSettled")(
    function* () {
      yield* Effect.forEach(
        yield* deliveries.settledNames,
        (name) =>
          Effect.gen(function* () {
            if (readBeforeAdmission.has(name)) return;
            const reply = (yield* deliveries.settledByName(name))?.reply;
            if (reply === undefined) return;
            yield* deliveries.lock(
              reply,
              Effect.gen(function* () {
                const settled = yield* deliveries.settled(reply);
                if (settled === undefined) return;
                const requester = yield* projections.findThread(reply.requester);
                if (
                  requester === null ||
                  requester.deletedAt !== null ||
                  settled.state === "unavailable"
                ) {
                  yield* deliveries.forget(reply);
                  return;
                }
                if (settled.state === "read") {
                  if (settled.key !== undefined) {
                    yield* withdrawQueuedReply(engineAccess, reply.requester, settled.key);
                  }
                  // Close and replay still need a read made before any card was admitted.
                  if (settled.key === undefined) {
                    if ((yield* projections.findThread(reply.source)) !== null) {
                      readBeforeAdmission.add(name);
                      return;
                    }
                  } else if (
                    !(yield* replyCardWasRead(
                      projections,
                      reply.source,
                      reply.requester,
                      [settled.key],
                      receipts,
                    )) &&
                    (yield* projections.findThread(reply.source)) !== null
                  ) {
                    return;
                  }
                } else if (settled.key !== undefined) {
                  // Keep the key while an MCP read can withdraw the queued card.
                  if (
                    (yield* queuedReplyRun(
                      projections.getThreadRecords,
                      reply.requester,
                      settled.key,
                    )) !== undefined
                  )
                    return;
                  // A projected legacy card also deduplicates replay, without a command receipt.
                  if (
                    settled.hasReceipt !== true &&
                    (yield* projections.getMessagesById(reply.requester, [
                      replyMessageId(settled.key),
                    ])).size === 0 &&
                    (yield* projections.findThread(reply.source)) !== null
                  )
                    return;
                } else if ((yield* projections.findThread(reply.source)) !== null) {
                  return;
                }
                yield* deliveries.forget(reply);
              }),
            );
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("pruning a settled child session reply failed", { name, cause }),
            ),
          ),
        { concurrency: WORKERS, discard: true },
      );
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("loading settled child session replies failed", { cause }),
        ),
      ),
  );

  const compactPreferences = compactReplyRequests(fs, path, config.stateDir, (requests) =>
    Effect.gen(function* () {
      const obsolete = new Set<string>();
      const threads = new Map<string, OrchestrationV2AppThread | null>();
      const find = Effect.fnUntraced(function* (id: string) {
        const cached = threads.get(id);
        if (cached !== undefined) return cached;
        const thread = yield* projections.findThread(ThreadId.make(id));
        threads.set(id, thread);
        return thread;
      });
      for (const [receiver, entries] of Map.groupBy(requests, (request) => request.receiver)) {
        const source = ThreadId.make(receiver);
        const answering = yield* find(receiver);
        if (answering === null) {
          for (const request of entries) obsolete.add(request.messageId);
          continue;
        }
        const parent = subSessionParentOf(answering);
        const messages = yield* projections.getMessagesById(
          source,
          entries.map((request) => MessageId.make(request.messageId)),
        );
        const testedRuns = new Map<string, boolean>();
        for (const request of entries) {
          const sender = yield* find(request.sender);
          if (sender === null || sender.deletedAt !== null) {
            obsolete.add(request.messageId);
            continue;
          }
          const message = messages.get(MessageId.make(request.messageId));
          const requester = ThreadId.make(request.sender);
          if (message === undefined) {
            // The request can be between the preference write and intake.
            const operation = request.messageId.split(":")[3];
            if (
              receipts !== undefined &&
              operation === "thread-send" &&
              request.messageId.startsWith("message:mcp:")
            ) {
              const receipt = yield* receipts.getByCommandId(
                CommandId.make(`command:${request.messageId.slice("message:".length)}`),
              );
              if (Option.isSome(receipt) && receipt.value.status === "rejected") {
                obsolete.add(request.messageId);
              }
            }
            continue;
          }
          if (!request.reply && requester !== parent) {
            // A thread can detach, but it cannot gain a new parent through a tag edit.
            obsolete.add(request.messageId);
            continue;
          }
          const runId = message.runId;
          if (runId === null) continue;
          const key = [source, runId, requester].map(encodeURIComponent).join(":");
          if (!testedRuns.has(key)) {
            const read = yield* replyCardWasRead(
              projections,
              source,
              requester,
              [key, `${source}:${runId}`, `${source}:${runId}:${requester}`],
              receipts,
            );
            testedRuns.set(key, read);
          }
          if (testedRuns.get(key) === true) obsolete.add(request.messageId);
        }
      }
      return obsolete;
    }),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("compacting reply preferences failed", { cause }),
    ),
  );

  const handle: ChildResultReactor["Service"]["handle"] = Effect.fn("ChildResultReactor.handle")(
    function* (event) {
      const replies = yield* stageEvent(event).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("saving a child result retry failed", { cause }).pipe(Effect.as([])),
        ),
      );
      yield* Effect.forEach(replies, (reply) => offerDelivery(reply), { discard: true });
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
      let position = first;
      const follow = Effect.gen(function* () {
        const afterSequence = position ?? (yield* readCursor);
        yield* eventSink.stream({ afterSequence, eventType: "run.updated" }).pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && ENDED.has(event.payload.status),
          ),
          // Bound continuation work and checkpoint staged events in stream order.
          Stream.mapEffect(
            ({ event, sequence }) =>
              stageEvent(event).pipe(
                Effect.tap((replies) => Queue.offerAll(ready, replies)),
                Effect.as(sequence),
              ),
            { concurrency: WORKERS },
          ),
          Stream.runForEach((sequence) =>
            saveCursor(sequence).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  position = sequence;
                }),
              ),
            ),
          ),
        );
      });
      const followRequester = (eventType: "thread.unarchived" | "thread.deleted") => {
        let afterSequence = first;
        return Effect.gen(function* () {
          afterSequence ??= yield* eventSink.latestSequence();
          yield* eventSink.stream({ afterSequence, eventType }).pipe(
            Stream.runForEach(({ event, sequence }) =>
              Effect.sync(() => {
                if (eventType === "thread.deleted") readBeforeAdmission.clear();
              }).pipe(
                Effect.andThen(resumeDeliveries(event.threadId)),
                Effect.andThen(
                  Effect.sync(() => {
                    afterSequence = sequence;
                  }),
                ),
              ),
            ),
          );
        });
      };
      yield* forkParked(
        Effect.all([resumeDiscovery(), resumeDeliveries(undefined)], {
          concurrency: 2,
          discard: true,
        }).pipe(Effect.repeat(retrySchedule)),
      );
      yield* forkParked(
        pruneSettled().pipe(
          Effect.andThen(compactPreferences),
          Effect.repeat(Schedule.spaced("5 minutes")),
        ),
      );
      yield* forkParked(
        Stream.fromQueue(ready).pipe(
          Stream.mapEffect((reply) => offerDelivery(reply), { concurrency: WORKERS }),
          Stream.runDrain,
        ),
      );
      for (const stream of [
        follow,
        followRequester("thread.unarchived"),
        followRequester("thread.deleted"),
      ]) {
        yield* forkParked(
          stream.pipe(
            Effect.tapCause((cause) =>
              Effect.logWarning("child result event stream failed; following it again", { cause }),
            ),
            Effect.retry(retrySchedule),
          ),
        );
      }
    },
  );

  return { start, handle } satisfies ChildResultReactor["Service"];
});

export const layer = Layer.effect(ChildResultReactor, make);
