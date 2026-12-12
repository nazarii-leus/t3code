import {
  MessageId,
  ThreadId,
  subSessionParentOf,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import type { ReplyRequest, ReplyRequests } from "./ReplyRequests.ts";

export const makeCloseReplyCheck = (
  projections: Pick<ProjectionStoreV2Shape, "findThread" | "getMessagesById" | "getThreadRecords">,
  read: Effect.Effect<ReplyRequests>,
) =>
  Effect.map(read, (requests) => {
    const byThread = new Map<string, ReplyRequest[]>();
    for (const request of requests.byMessage.values()) {
      if (!request.reply || request.sender === request.receiver) continue;
      for (const id of [request.sender, request.receiver]) {
        const entries = byThread.get(id);
        if (entries === undefined) byThread.set(id, [request]);
        else entries.push(request);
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
        MessageId.make(`message:child-result:${key}`),
        MessageId.make(`message:child-result:${key}:${sender}`),
      ]);
      return cards.size === 0;
    });

    return Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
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
