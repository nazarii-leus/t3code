import { nextAgentHop } from "./AgentMessagePolicy.ts";
import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  RunId,
  subSessionParentOf,
  ThreadId,
} from "@t3tools/contracts";
import { usageLimitResetMessage } from "@t3tools/provider-core/server/failure";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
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
import * as Semaphore from "effect/Semaphore";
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
const RETRY_DELAY = "5 seconds";
const RETRIES = 2;
const ENDED = new Set(["completed", "failed", "cancelled", "interrupted"]);
const LIVE = new Set(["queued", "preparing", "starting", "running", "waiting"]);

const ParkedResult = Schema.Struct({ requester: ThreadId, threadId: ThreadId, runId: RunId });
type ParkedResult = typeof ParkedResult.Type;
type ResultSource = Pick<ParkedResult, "threadId" | "runId">;
const ParkedResultBacklog = Schema.fromJsonString(Schema.Array(ParkedResult));
const decodeParked = Schema.decodeUnknownOption(ParkedResultBacklog);
const encodeParked = Schema.encodeEffect(ParkedResultBacklog);
const resultSource = (event: OrchestrationV2DomainEvent): ResultSource | null =>
  event.type === "run.updated" && ENDED.has(event.payload.status)
    ? { threadId: event.threadId, runId: event.payload.id }
    : null;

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
    source: ResultSource,
    decided: boolean,
    only?: ReadonlyArray<ThreadId>,
  ) {
    // Most finished turns are not a child's: the thread says so before history is read.
    const thread = yield* projections.findThread(source.threadId);
    if (thread === null) return null;
    const parentId = subSessionParentOf(thread);
    const replies = yield* readReplyRequests;
    if (parentId === null && !replies.receivers.has(thread.id)) return null;
    const { runs, messages } = yield* projections.getThreadRecords(source.threadId, [
      "runs",
      "messages",
    ]);
    const ended = runs.find((run) => run.id === source.runId);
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
      if (
        !decided &&
        (limited ||
          (yield* engine.runContinuationPending(result)) ||
          // T3 tries again when a restart continuation fails before the agent took its prompt.
          (result.status === "failed" && result.restartContinuationOfRunId !== undefined))
      )
        return result;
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
    const retry: ThreadId[] = [];
    const parked: ThreadId[] = [];
    for (const [index, requester] of requesters.entries()) {
      const recipient = ThreadId.make(requester);
      if (only !== undefined && !only.includes(recipient)) continue;
      const parent = yield* projections.findThread(recipient);
      if (parent === null || parent.deletedAt !== null) continue;
      if (parent.archivedAt !== null) {
        parked.push(recipient);
        continue;
      }
      const kind = requester === parentId ? "child session" : "thread";
      const name = `${kind} "${thread.title.replaceAll('"', "'")}" (${thread.id})`;
      const key =
        index === 0 ? `${thread.id}:${resultKey}` : `${thread.id}:${resultKey}:${requester}`;
      // One card that keeps failing does not hold back the others of this turn.
      const outcome = yield* engine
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
          Effect.as("delivered" as const),
          Effect.catchTags({
            OrchestratorChildResultRecipientArchivedError: () => Effect.succeed("parked" as const),
          }),
          Effect.sandbox,
          Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") }),
          Effect.catchCause((cause) =>
            Effect.logWarning("bringing a child session's result to a thread failed", {
              threadId: thread.id,
              to: requester,
              cause,
            }).pipe(Effect.as("retry" as const)),
          ),
        );
      if (outcome === "parked") parked.push(recipient);
      if (outcome === "retry") retry.push(recipient);
    }
    return retry.length > 0 || parked.length > 0 ? { retry, parked } : null;
  });

  const attempt = (source: ResultSource, decided = false, only?: ReadonlyArray<ThreadId>) =>
    settle(source, decided, only).pipe(
      Effect.sandbox,
      Effect.catchCause((cause) =>
        Effect.logWarning("bringing a child session's result to its parent failed", {
          ...source,
          cause,
        }).pipe(Effect.as("retry" as const)),
      ),
    );

  const finish = Effect.fn("ChildResultReactor.finish")(function* (
    source: ResultSource,
    initial: Effect.Success<ReturnType<typeof attempt>>,
    only?: ReadonlyArray<ThreadId>,
    decided = false,
  ) {
    const parked = new Set<ThreadId>();
    let retries = 0;
    let candidate = initial;
    while (candidate !== null) {
      if (candidate !== "retry" && "id" in candidate) {
        // The retry of a failed restart continuation is written in answer to this same event.
        if (candidate.status === "failed" && candidate.restartContinuationOfRunId !== undefined) {
          yield* Effect.sleep(CONTINUATION_RETRY_GRACE);
        }
        const decision = yield* engine.awaitRunContinuation(candidate).pipe(
          Effect.sandbox,
          Effect.tapError((cause) =>
            Effect.logWarning("waiting for a child session's continuation failed", {
              ...source,
              cause,
            }),
          ),
          Effect.retry({ times: RETRIES, schedule: Schedule.spaced(RETRY_DELAY) }),
          Effect.option,
        );
        if (Option.isNone(decision)) break;
        decided = true;
      } else {
        if (candidate !== "retry") {
          for (const requester of candidate.parked) parked.add(requester);
          only = candidate.retry;
          if (only.length === 0) break;
        }
        if (retries++ >= RETRIES) break;
        yield* Effect.sleep(RETRY_DELAY);
      }
      candidate = yield* attempt(source, decided, only);
    }
    return parked;
  });

  const handle: ChildResultReactor["Service"]["handle"] = Effect.fn("ChildResultReactor.handle")(
    function* (event) {
      const source = resultSource(event);
      if (source !== null) yield* finish(source, yield* attempt(source));
    },
  );

  // Keep the cursor and parked results in one atomic save. A restart can skip the original
  // event even if the requester is still archived or the event log has pruned that run update.
  const cursorPath = path.join(config.stateDir, CURSOR_FILE);
  const readCursor = Effect.gen(function* () {
    const latest = yield* eventSink.latestSequence();
    const [cursor, backlog] = (yield* fs
      .readFileString(cursorPath)
      .pipe(Effect.orElseSucceed(() => ""))).split("\n", 2);
    const sequence = Number.parseInt(cursor ?? "", 10);
    if (!Number.isSafeInteger(sequence) || sequence > latest) {
      return { sequence: latest, parked: [] };
    }
    return { sequence, parked: Option.getOrElse(decodeParked(backlog), () => []) };
  });

  const start: ChildResultReactor["Service"]["start"] = Effect.fn("ChildResultReactor.start")(
    function* () {
      const checkpoint = yield* Semaphore.make(1);
      const requesterReactions = yield* KeyedLock.makeRunner<ThreadId>();
      const wakes = yield* Queue.unbounded<ThreadId>();
      const parked = new Map<ThreadId, Map<RunId, ParkedResult>>();
      const remember = (entry: ParkedResult) => {
        let byRun = parked.get(entry.requester);
        if (byRun === undefined) {
          byRun = new Map();
          parked.set(entry.requester, byRun);
        }
        byRun.set(entry.runId, entry);
      };
      // Events whose turn may still continue are replayed if this server stops before deciding.
      const open = new Set<number>();
      let position: number | null = null;
      const savePosition = Effect.gen(function* () {
        if (position === null) return;
        const sequence = [...open].reduce((low, entry) => Math.min(low, entry - 1), position);
        const backlog = [...parked.values()].flatMap((entries) => [...entries.values()]);
        const contents =
          backlog.length === 0 ? `${sequence}\n` : `${sequence}\n${yield* encodeParked(backlog)}\n`;
        yield* writeFileStringAtomically({ filePath: cursorPath, contents }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("saving the child result cursor failed", { cause }),
        ),
        checkpoint.withPermit,
      );
      const initialize = Effect.gen(function* () {
        const saved = yield* readCursor;
        position = saved.sequence;
        for (const entry of saved.parked) remember(entry);
        yield* savePosition;
        yield* Queue.offerAll(wakes, parked.keys());
      });

      // Read before recovery runs, which ends turns while this still waits for activation.
      yield* initialize.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reading the child result cursor failed", { cause }),
        ),
      );

      const resumeRequester = Effect.fn("ChildResultReactor.resumeRequester")(function* (
        requester: ThreadId,
      ) {
        const entries = parked.get(requester);
        if (entries === undefined) return;
        const recipient = yield* projections.findThread(requester);
        if (recipient !== null && recipient.deletedAt === null && recipient.archivedAt !== null)
          return;
        for (const entry of entries.values()) {
          if (recipient !== null && recipient.deletedAt === null) {
            const only = [requester];
            const stillParked = yield* finish(entry, yield* attempt(entry, true, only), only, true);
            if (stillParked.has(requester)) continue;
          }
          if (entries.get(entry.runId) === entry) entries.delete(entry.runId);
        }
        if (entries.size === 0) parked.delete(requester);
        yield* savePosition;
      });
      yield* forkParked(
        Stream.fromQueue(wakes).pipe(
          Stream.runForEach((requester) =>
            requesterReactions.run(
              requester,
              resumeRequester(requester).pipe(
                Effect.retry({ times: RETRIES, schedule: Schedule.spaced(RETRY_DELAY) }),
                Effect.catchCause((cause) =>
                  Effect.logWarning("resuming parked child results failed", { requester, cause }),
                ),
              ),
            ),
          ),
        ),
      );

      const follow = Effect.gen(function* () {
        if (position === null) yield* initialize;
        const afterSequence = position ?? 0;
        yield* Stream.runForEach(
          eventSink.stream({ afterSequence, eventType: "run.updated" }),
          Effect.fnUntraced(function* ({ event, sequence }) {
            const source = resultSource(event);
            if (source === null) return;
            const result = yield* attempt(source);
            position = sequence;
            if (result !== null) {
              open.add(sequence);
              yield* finish(source, result).pipe(
                Effect.flatMap((requesters) =>
                  Effect.gen(function* () {
                    for (const requester of requesters) remember({ requester, ...source });
                    open.delete(sequence);
                    yield* savePosition;
                    // Recheck in case the requester reopened just before its result was parked.
                    yield* Queue.offerAll(wakes, requesters);
                  }),
                ),
                Effect.forkScoped,
              );
            }
            yield* savePosition;
          }),
        );
      });
      const followRequester = (eventType: "thread.unarchived" | "thread.deleted") => {
        let afterSequence = position;
        return Effect.gen(function* () {
          afterSequence ??= yield* eventSink.latestSequence();
          yield* eventSink.stream({ afterSequence, eventType }).pipe(
            Stream.runForEach(({ event, sequence }) =>
              (parked.has(event.threadId) ? Queue.offer(wakes, event.threadId) : Effect.void).pipe(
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
      for (const reactor of [
        follow,
        followRequester("thread.unarchived"),
        followRequester("thread.deleted"),
      ]) {
        yield* forkParked(
          reactor.pipe(
            Effect.tapCause((cause) =>
              Effect.logWarning("child result event stream failed; following it again", { cause }),
            ),
            Effect.retry(Schedule.spaced(RETRY_DELAY)),
            Effect.ignore,
          ),
        );
      }
    },
  );

  return { start, handle } satisfies ChildResultReactor["Service"];
});

export const layer = Layer.effect(ChildResultReactor, make);
