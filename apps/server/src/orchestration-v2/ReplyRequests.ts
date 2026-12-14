import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { RunId, subSessionParentOf } from "@t3tools/contracts";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

import * as ServerConfig from "../config.ts";

/** What a sender wants done with the answer to one of its messages. */
const ReplyRequest = Schema.Struct({
  messageId: Schema.String,
  receiver: Schema.String,
  sender: Schema.String,
  senderRunId: Schema.optional(RunId),
  /** True: the answer goes back to the sender as a card. False: not even to the receiver's parent. */
  reply: Schema.Boolean,
});
export type ReplyRequest = typeof ReplyRequest.Type;

/** The thread that delegated this task: the task's own result answers it, so it gets no card. */
export const taskCoordinatorOf = (thread: {
  readonly lineage: {
    readonly relationshipToParent: string | null;
    readonly parentThreadId: string | null;
  };
}): string | null =>
  thread.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
const ReplyRequestLine = Schema.fromJsonString(ReplyRequest);
const encodeLine = Schema.encodeEffect(ReplyRequestLine);
const decodeLine = Schema.decodeUnknownOption(ReplyRequestLine);

const FILE = "reply-requests.jsonl";
const COMPACT_AT_BYTES = 512 * 1024;
const absentFile = <A>(effect: Effect.Effect<A, PlatformError>) =>
  effect.pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
    }),
  );
const writing = Semaphore.makeUnsafe(1);
const writers = new WeakMap<FileSystem.FileSystem, Map<string, Set<string>>>();

/**
 * Keeps a sender's wish where T3 keeps its state, so it outlives a restart. False when it could
 * not be written, so the caller sends nothing it cannot keep its word on; a server without a state
 * folder, as in some tests, keeps none.
 */
export const recordReplyRequest = Effect.fn("ReplyRequests.record")(function* (
  request: ReplyRequest,
) {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(config) || Option.isNone(fs) || Option.isNone(path)) return true;
  const file = path.value.join(config.value.stateDir, FILE);
  let readers = writers.get(fs.value);
  if (readers === undefined) {
    readers = new Map();
    writers.set(fs.value, readers);
  }
  return yield* Effect.gen(function* () {
    let written = readers.get(file);
    if (written === undefined) {
      const loaded = yield* makeReplyRequestReader(fs.value, path.value, config.value.stateDir);
      written = new Set(loaded.byMessage.keys());
      readers.set(file, written);
    }
    if (written.has(request.messageId)) return true;
    const line = yield* encodeLine(request);
    yield* Effect.gen(function* () {
      const handle = yield* fs.value.open(file, { flag: "a", mode: 0o600 });
      yield* handle.writeAll(new TextEncoder().encode(`\n${line}\n`));
      yield* handle.sync;
    }).pipe(Effect.scoped);
    written.add(request.messageId);
    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("recording a reply request failed", {
        messageId: request.messageId,
        cause,
      }).pipe(Effect.as(false)),
    ),
    writing.withPermit,
  );
});

export interface ReplyRequests {
  readonly byMessage: ReadonlyMap<string, ReplyRequest>;
  readonly sendersByReceiver: ReadonlyMap<string, ReadonlySet<string>>;
}

const NONE: ReplyRequests = { byMessage: new Map(), sendersByReceiver: new Map() };

/** Reads the wishes, parsing the file again only when it changed. */
export const makeReplyRequestReader = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
) => {
  const file = path.join(stateDir, FILE);
  let cached: { readonly key: string; readonly requests: ReplyRequests } | null = null;
  return Effect.gen(function* () {
    const info = yield* absentFile(fs.stat(file));
    if (info === undefined) return NONE;
    const modified = Option.match(info.mtime, {
      onNone: () => 0,
      onSome: (at) => at.getTime(),
    });
    const key = `${modified}:${info.size}:${Option.getOrUndefined(info.ino)}`;
    if (cached?.key === key) return cached.requests;
    const byMessage = new Map<string, ReplyRequest>();
    // A line cut short by a crash, or an empty one, is skipped.
    for (const line of (yield* fs.readFileString(file)).split("\n")) {
      const request = decodeLine(line);
      if (Option.isSome(request) && !byMessage.has(request.value.messageId)) {
        byMessage.set(request.value.messageId, request.value);
      }
    }
    const sendersByReceiver = new Map<string, Set<string>>();
    for (const request of byMessage.values()) {
      if (!request.reply) continue;
      let senders = sendersByReceiver.get(request.receiver);
      if (senders === undefined) {
        senders = new Set();
        sendersByReceiver.set(request.receiver, senders);
      }
      senders.add(request.sender);
    }
    cached = { key, requests: { byMessage, sendersByReceiver } };
    return cached.requests;
  });
};

export const compactReplyRequests = Effect.fn("ReplyRequests.compact")(function* <E>(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
  obsolete: (requests: Iterable<ReplyRequest>) => Effect.Effect<ReadonlySet<string>, E>,
) {
  const file = path.join(stateDir, FILE);
  const info = yield* absentFile(fs.stat(file));
  if (info === undefined || info.size < COMPACT_AT_BYTES) return;
  const read = makeReplyRequestReader(fs, path, stateDir);
  const snapshot = yield* read;
  const remove = yield* obsolete(snapshot.byMessage.values());
  if (remove.size === 0) return;
  // Projection reads run outside the writer lock. Merge sends recorded while they ran.
  yield* Effect.gen(function* () {
    const current = yield* read;
    const keep = [...current.byMessage.values()].filter((request) => {
      if (!remove.has(request.messageId)) return true;
      const previous = snapshot.byMessage.get(request.messageId);
      return (
        previous?.sender !== request.sender ||
        previous.receiver !== request.receiver ||
        previous.reply !== request.reply ||
        previous.senderRunId !== request.senderRunId
      );
    });
    const lines = yield* Effect.forEach(keep, (request) => encodeLine(request));
    yield* writeFileStringAtomically({ filePath: file, contents: lines.join("\n") + "\n" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    writers.get(fs)?.delete(file);
  }).pipe(writing.withPermit);
});

/**
 * Whether the answer to a message from another thread goes back to its sender, by the reactor's rule:
 * the sender's wish, else whether it is the receiver's parent. Undefined for a message no thread
 * sent, for a delegated task (its end reaches its coordinator anyway), and without a state folder.
 */
export const makeAnswerBackCheck = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const read =
    Option.isNone(config) || Option.isNone(fs) || Option.isNone(path)
      ? null
      : makeReplyRequestReader(fs.value, path.value, config.value.stateDir);
  return <E>(
    message: { readonly id: string; readonly senderThreadId?: string | undefined },
    receiver: Effect.Effect<Parameters<typeof subSessionParentOf>[0] | null, E>,
  ): Effect.Effect<boolean | undefined> => {
    const sender = message.senderThreadId;
    if (read === null || sender === undefined) return Effect.undefined;
    return receiver.pipe(
      Effect.flatMap((thread) =>
        thread === null || thread.lineage.relationshipToParent === "subagent"
          ? Effect.undefined
          : read.pipe(
              Effect.map(
                (requests) =>
                  requests.byMessage.get(message.id)?.reply ??
                  subSessionParentOf(thread) === sender,
              ),
            ),
      ),
      Effect.orElseSucceed(() => undefined),
    );
  };
});
