import {
  MessageId,
  type RunId,
  ThreadId,
  subSessionParentOf,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import {
  type makeReplyDeliveries,
  type ReplyDelivery,
  replyContinuationOf,
  replyMessageId,
} from "./ReplyDeliveries.ts";
import type { ReplyRequest, ReplyRequests } from "./ReplyRequests.ts";

type ReplyPreferences = Pick<ReplyRequests, "byMessage">;

export const makeCloseReplyCheck = (
  projections: Pick<ProjectionStoreV2Shape, "findThread" | "getMessagesById" | "getThreadRecords">,
  read: Effect.Effect<ReplyPreferences>,
  deliveries: Pick<
    ReturnType<typeof makeReplyDeliveries>,
    "pendingNames" | "pending" | "settled"
  > | null,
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

  const replyWasSettled = Effect.fnUntraced(function* (
    source: ThreadId,
    requestedRunId: RunId,
    requester: ThreadId,
  ) {
    if (deliveries === null) return false;
    if ((yield* deliveries.settled({ source, runId: requestedRunId, requester })) !== undefined) {
      return true;
    }
    const { runs } = yield* projections.getThreadRecords(source, ["runs"]);
    const request = runs.find((run) => run.id === requestedRunId);
    if (request === undefined) return false;
    const later = runs
      .filter((run) => run.ordinal > request.ordinal)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    if (later.length === 0) return false;
    const starts = yield* projections.getMessagesById(
      source,
      later.map((run) => run.userMessageId),
    );
    const continuations = new Set([requestedRunId]);
    for (const run of later) {
      const earlier = replyContinuationOf(run, starts.get(run.userMessageId));
      if (earlier === undefined || !continuations.has(earlier)) continue;
      continuations.add(run.id);
      if ((yield* deliveries.settled({ source, runId: run.id, requester })) !== undefined)
        return true;
    }
    return false;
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
      const key = `${receiver}:${message.runId}`;
      const cards = yield* projections.getMessagesById(sender, [
        replyMessageId(key),
        replyMessageId(`${key}:${sender}`),
        replyMessageId([receiver, message.runId, sender].map(encodeURIComponent).join(":")),
      ]);
      return cards.size === 0 && !(yield* replyWasSettled(receiver, message.runId, sender));
    });

    return Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
      if (deliveries !== null) {
        for (const reply of pending.get(thread.id) ?? []) {
          if ((yield* deliveries.settled(reply)) === undefined) return true;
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
