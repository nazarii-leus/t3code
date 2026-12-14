import {
  MessageId,
  type RunId,
  ThreadId,
  subSessionParentOf,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { CommandReceiptStoreV2Shape } from "./CommandReceiptStore.ts";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import {
  type makeReplyDeliveries,
  type ReplyDelivery,
  replyContinuationOf,
  replyMessageId,
  replyReadCommandId,
} from "./ReplyDeliveries.ts";
import { type ReplyRequest, type ReplyRequests, taskCoordinatorOf } from "./ReplyRequests.ts";

export const replyCardWasRead = Effect.fnUntraced(function* (
  projections: Pick<ProjectionStoreV2Shape, "getMessagesById" | "getThreadRecords">,
  source: ThreadId,
  requester: ThreadId,
  keys: ReadonlyArray<string>,
  receipts?: Pick<CommandReceiptStoreV2Shape, "getByCommandId">,
) {
  const cards = yield* projections.getMessagesById(requester, keys.map(replyMessageId));
  const runIds = new Set<RunId>();
  for (const key of keys) {
    const card = cards.get(replyMessageId(key));
    if (
      card?.runId == null ||
      card.notification?.source.kind !== "subagent" ||
      card.notification.source.childThreadId !== source
    )
      continue;
    runIds.add(card.runId);
    if (receipts !== undefined) {
      const receipt = yield* receipts.getByCommandId(replyReadCommandId(key));
      if (
        Option.isSome(receipt) &&
        receipt.value.status === "accepted" &&
        receipt.value.threadId === requester
      )
        return true;
    }
  }
  if (runIds.size === 0) return false;
  const { runs } = yield* projections.getThreadRecords(requester, ["runs"], {
    runIds: [...runIds],
  });
  // Admission can leave a card queued, or its run can be cancelled before it starts.
  return runs.some((run) => run.startedAt !== null);
});

type ReplyPreferences = Pick<ReplyRequests, "byMessage">;

export const makeCloseReplyCheck = <E>(
  projections: Pick<ProjectionStoreV2Shape, "findThread" | "getMessagesById" | "getThreadRecords">,
  read: Effect.Effect<ReplyPreferences, E>,
  deliveries: Pick<
    ReturnType<typeof makeReplyDeliveries>,
    "pendingNames" | "pending" | "settled"
  > | null,
  receipts?: Pick<CommandReceiptStoreV2Shape, "getByCommandId">,
) => {
  const indexes = new WeakMap<ReplyPreferences, ReadonlyMap<string, ReplyRequest[]>>();
  const requestsByThread = (requests: ReplyPreferences) => {
    const cached = indexes.get(requests);
    if (cached !== undefined) return cached;
    const byThread = new Map<string, ReplyRequest[]>();
    for (const request of requests.byMessage.values()) {
      if (!request.reply || request.sender === request.receiver) continue;
      for (const id of [request.sender, request.receiver]) {
        const entries = byThread.get(id);
        if (entries === undefined) byThread.set(id, [request]);
        else entries.push(request);
      }
    }
    indexes.set(requests, byThread);
    return byThread;
  };

  const cardWasRead = (source: ThreadId, requester: ThreadId, keys: ReadonlyArray<string>) =>
    replyCardWasRead(projections, source, requester, keys, receipts);

  const replyWasRead = Effect.fnUntraced(function* (
    source: ThreadId,
    requestedRunId: RunId,
    requester: ThreadId,
  ) {
    const explicitlyRead = (runId: RunId) =>
      deliveries === null
        ? Effect.succeed(false)
        : deliveries
            .settled({ source, runId, requester })
            .pipe(Effect.map((settled) => settled?.state === "read"));
    if (yield* explicitlyRead(requestedRunId)) return true;
    const key = `${source}:${requestedRunId}`;
    const canonicalKey = (runId: RunId) =>
      [source, runId, requester].map(encodeURIComponent).join(":");
    if (
      yield* cardWasRead(source, requester, [
        canonicalKey(requestedRunId),
        key,
        `${key}:${requester}`,
      ])
    ) {
      return true;
    }

    const { runs } = yield* projections.getThreadRecords(source, ["runs"]);
    const byId = new Map(runs.map((run) => [run.id, run]));
    const request = byId.get(requestedRunId);
    if (request === undefined) return false;

    // A message steered into a continuation can share a card keyed to the original run.
    const earlierKeys: Array<string> = [];
    let root = request;
    for (;;) {
      const starts = yield* projections.getMessagesById(source, [root.userMessageId]);
      const parentId = replyContinuationOf(root, starts.get(root.userMessageId));
      if (parentId === undefined) break;
      const previous = byId.get(parentId);
      if (previous === undefined || previous.ordinal >= root.ordinal) break;
      earlierKeys.push(canonicalKey(previous.id));
      root = previous;
    }
    if (earlierKeys.length > 0 && (yield* cardWasRead(source, requester, earlierKeys))) return true;

    const later = runs
      .filter((run) => run.ordinal > request.ordinal)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    if (later.length === 0) return false;
    const starts = yield* projections.getMessagesById(
      source,
      later.map((run) => run.userMessageId),
    );
    const continuations = new Set([requestedRunId]);
    const oldKeys: Array<string> = [];
    for (const run of later) {
      const earlier = replyContinuationOf(run, starts.get(run.userMessageId));
      if (earlier === undefined || !continuations.has(earlier)) continue;
      continuations.add(run.id);
      if (yield* explicitlyRead(run.id)) return true;
      const legacy = `${source}:${run.id}`;
      // A later message read in the continuation names the one card that answers both.
      oldKeys.push(canonicalKey(run.id), legacy, `${legacy}:${requester}`);
    }
    return oldKeys.length > 0 && (yield* cardWasRead(source, requester, oldKeys));
  });

  return Effect.gen(function* () {
    const requests = yield* read;
    const byThread = requestsByThread(requests);
    const pending = new Map<ThreadId, ReplyDelivery[]>();
    if (deliveries !== null) {
      const staged = yield* Effect.forEach(yield* deliveries.pendingNames, deliveries.pending, {
        concurrency: 8,
      });
      for (const reply of staged) {
        if (reply === undefined) continue;
        for (const id of [reply.source, reply.requester]) {
          const entries = pending.get(id);
          if (entries === undefined) pending.set(id, [reply]);
          else entries.push(reply);
        }
      }
    }
    const replyIsOwed = Effect.fnUntraced(function* (request: ReplyRequest) {
      const sender = ThreadId.make(request.sender);
      const receiver = ThreadId.make(request.receiver);
      const messageId = MessageId.make(request.messageId);
      const message = (yield* projections.getMessagesById(receiver, [messageId])).get(messageId);
      // The preference is recorded before intake. A refused send owes nothing.
      if (message === undefined || message.runId === null) return false;
      const requester = yield* projections.findThread(sender);
      if (requester === null || requester.deletedAt !== null) return false;
      const answering = yield* projections.findThread(receiver);
      if (answering === null || answering.deletedAt !== null) return false;
      if (taskCoordinatorOf(answering) === sender) return false;
      return !(yield* replyWasRead(receiver, message.runId, sender));
    });

    return Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
      if (deliveries !== null) {
        for (const reply of pending.get(thread.id) ?? []) {
          const settled = yield* deliveries.settled(reply);
          if (settled?.state === "read" || settled?.state === "unavailable") continue;
          if (!(yield* cardWasRead(reply.source, reply.requester, [settled?.key ?? reply.key]))) {
            return true;
          }
        }
      }
      for (const request of byThread.get(thread.id) ?? []) {
        if (yield* replyIsOwed(request)) return true;
      }
      const parent = subSessionParentOf(thread);
      if (parent === null) return false;
      const { messages } = yield* projections.getThreadRecords(thread.id, ["messages"], {
        messageRoles: ["user"],
        messageSenderThreadId: ThreadId.make(parent),
      });
      for (const message of messages) {
        if (requests.byMessage.has(message.id)) continue;
        if (
          yield* replyIsOwed({
            messageId: message.id,
            sender: parent,
            receiver: thread.id,
            reply: true,
          })
        ) {
          return true;
        }
      }
      return false;
    });
  });
};
