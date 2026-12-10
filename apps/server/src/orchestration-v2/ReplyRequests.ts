import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { subSessionParentOf } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

import * as ServerConfig from "../config.ts";

/** What a sender wants done with the answer to one of its messages. */
const ReplyRequest = Schema.Struct({
  messageId: Schema.String,
  receiver: Schema.String,
  sender: Schema.String,
  /** True: the answer goes back to the sender as a card. False: not even to the receiver's parent. */
  reply: Schema.Boolean,
});
export type ReplyRequest = typeof ReplyRequest.Type;
const ReplyRequestLine = Schema.fromJsonString(ReplyRequest);
const encodeLine = Schema.encodeEffect(ReplyRequestLine);
const decodeLine = Schema.decodeUnknownOption(ReplyRequestLine);

const FILE = "reply-requests.jsonl";
const TRIM_AT_BYTES = 512 * 1024;
const KEPT_LINES = 1_000;

// One writer at a time, so a trim never replaces the file under another wish's append.
const writing = Semaphore.makeUnsafe(1);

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
  // Only recent wishes still wait for an answer, so a long file keeps its newest lines.
  const trim = fs.value.stat(file).pipe(
    Effect.flatMap((info) =>
      Number(info.size) <= TRIM_AT_BYTES
        ? Effect.void
        : fs.value.readFileString(file).pipe(
            Effect.flatMap((text) =>
              writeFileStringAtomically({
                filePath: file,
                contents: `${text.split("\n").filter(Boolean).slice(-KEPT_LINES).join("\n")}\n`,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fs.value),
                Effect.provideService(Path.Path, path.value),
              ),
            ),
          ),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("trimming the reply requests failed", { cause }),
    ),
  );
  return yield* encodeLine(request).pipe(
    Effect.flatMap((line) => fs.value.writeFileString(file, `${line}\n`, { flag: "a" })),
    Effect.andThen(trim),
    Effect.as(true),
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
  /** Threads that were sent a message whose sender wants the answer. */
  readonly receivers: ReadonlySet<string>;
}

const NONE: ReplyRequests = { byMessage: new Map(), receivers: new Set() };

/** Reads the wishes, parsing the file again only when it changed. */
export const makeReplyRequestReader = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
) => {
  const file = path.join(stateDir, FILE);
  let cached: { readonly key: string; readonly requests: ReplyRequests } | null = null;
  return Effect.gen(function* () {
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info)) return NONE;
    const modified = Option.match(info.value.mtime, {
      onNone: () => 0,
      onSome: (at) => at.getTime(),
    });
    const key = `${modified}:${info.value.size}`;
    if (cached?.key === key) return cached.requests;
    const byMessage = new Map<string, ReplyRequest>();
    // A line cut short by a crash, or an empty one, is skipped.
    for (const line of (yield* fs.readFileString(file)).split("\n")) {
      const request = decodeLine(line);
      if (Option.isSome(request)) byMessage.set(request.value.messageId, request.value);
    }
    const receivers = new Set(
      [...byMessage.values()].flatMap((request) => (request.reply ? [request.receiver] : [])),
    );
    cached = { key, requests: { byMessage, receivers } };
    return cached.requests;
  }).pipe(Effect.orElseSucceed(() => NONE));
};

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
