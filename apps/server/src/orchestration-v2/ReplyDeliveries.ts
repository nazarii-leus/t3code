import {
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2Command,
  MessageId,
  RunId,
  ThreadId,
  subSessionParentOf,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off - stable filenames for a small identity tuple.
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import type {
  ProjectionRecordField,
  ProjectionRecords,
  ProjectionRecordFilter,
} from "./ProjectionStore.ts";
import { makeReplyRequestReader } from "./ReplyRequests.ts";

const identity = Schema.Struct({
  source: ThreadId,
  runId: RunId,
  requester: ThreadId,
});
const Pending = Schema.fromJsonString(
  Schema.Struct({
    ...identity.fields,
    key: Schema.String,
    agentHop: Schema.optional(Schema.Number),
    continuationEventRunId: Schema.optional(RunId),
    legacyResultRunId: Schema.optional(RunId),
    requesterRunId: Schema.optional(RunId),
    text: Schema.String,
    summary: Schema.String,
    outcome: Schema.Literals(["completed", "failed", "cancelled"]),
  }),
);
const Settled = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.Literals(["admitted", "read", "unavailable"]),
    key: Schema.optional(Schema.String),
    reply: Schema.optional(identity),
    hasReceipt: Schema.optional(Schema.Literal(true)),
  }),
);
const encodePending = Schema.encodeEffect(Pending);
const decodePending = Schema.decodeEffect(Pending);
const encodeSettled = Schema.encodeEffect(Settled);
const decodeSettled = Schema.decodeEffect(Settled);
export type ReplyDelivery = typeof Pending.Type;
type ReplyIdentity = typeof identity.Type;

const locks = Effect.runSync(KeyedLock.make<string>());
export const replyMessageId = (key: string) => MessageId.make(`message:child-result:${key}`);

export function replyContinuationOf(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
): RunId | undefined {
  return (
    run.usageLimitContinuationOfRunId ??
    run.restartContinuationOfRunId ??
    message?.delegatedCompletion?.parentRunId ??
    message?.notification?.sourceRunId
  );
}

export function makeReplyDeliveries(fs: FileSystem.FileSystem, path: Path.Path, stateDir: string) {
  const root = path.join(stateDir, "child-replies");
  const pendingDir = path.join(root, "pending");
  const settledDir = path.join(root, "settled");
  const name = ({ source, runId, requester }: ReplyIdentity) =>
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify([source, runId, requester]))
      .digest("hex");
  const read = <A, E>(file: string, decode: (text: string) => Effect.Effect<A, E>) =>
    fs.readFileString(file).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
      }),
      Effect.flatMap((text) => (text === undefined ? Effect.undefined : decode(text))),
    );
  const write = (dir: string, file: string, contents: string) =>
    writeFileStringAtomically({ filePath: path.join(dir, file), contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const names = (dir: string) =>
    fs.readDirectory(dir).pipe(
      Effect.map((entries) => entries.filter((file) => /^[0-9a-f]{64}$/.test(file))),
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed([]) : Effect.fail(error),
      }),
    );
  return {
    name,
    lock: <A, E, R>(reply: ReplyIdentity, effect: Effect.Effect<A, E, R>) =>
      locks.withLock(path.join(root, name(reply)), effect),
    settled: (reply: ReplyIdentity) => read(path.join(settledDir, name(reply)), decodeSettled),
    settle: ({ source, runId, requester }: ReplyIdentity, value: typeof Settled.Type) =>
      encodeSettled({ ...value, reply: { source, runId, requester } }).pipe(
        Effect.flatMap((contents) =>
          write(settledDir, name({ source, runId, requester }), contents),
        ),
      ),
    stage: (reply: ReplyDelivery) =>
      encodePending(reply).pipe(
        Effect.flatMap((contents) => write(pendingDir, name(reply), contents)),
      ),
    remove: (reply: ReplyIdentity) =>
      fs.remove(path.join(pendingDir, name(reply)), { force: true }),
    settledNames: names(settledDir),
    settledByName: (file: string) => read(path.join(settledDir, file), decodeSettled),
    forget: (reply: ReplyIdentity) =>
      fs.remove(path.join(settledDir, name(reply)), { force: true }),
    pendingNames: names(pendingDir),
    pending: (file: string) => read(path.join(pendingDir, file), decodePending),
    pendingFor: (reply: ReplyIdentity) => read(path.join(pendingDir, name(reply)), decodePending),
  };
}

interface ReplyAccess<ReadError, DispatchError> {
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, ReadError>;
  readonly dispatch: (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.cancel" }>,
  ) => Effect.Effect<unknown, DispatchError>;
}

export const queuedReplyRun = Effect.fn("ReplyDeliveries.queuedReplyRun")(function* <E>(
  getThreadRecords: ReplyAccess<E, never>["getThreadRecords"],
  requester: ThreadId,
  key: string,
) {
  const messageId = replyMessageId(key);
  const { runs } = yield* getThreadRecords(requester, ["runs"], { runForMessageId: messageId });
  return runs.find(
    (run) => run.status === "queued" && run.startedAt === null && run.userMessageId === messageId,
  );
});

export const withdrawQueuedReply = Effect.fn("ReplyDeliveries.withdrawQueuedReply")(function* <
  E,
  D,
>(access: ReplyAccess<E, D>, requester: ThreadId, key: string) {
  const queued = yield* queuedReplyRun(access.getThreadRecords, requester, key);
  if (queued === undefined) return;
  yield* access.dispatch({
    type: "queued-run.cancel",
    commandId: CommandId.make(`server:child-result-read:${key}`),
    threadId: requester,
    runId: queued.id,
  });
});

type ReadAnswer = { readonly messageId: MessageId; readonly runId: RunId };
type ReplySource = Pick<OrchestrationV2AppThread, "id" | "tags" | "lineage">;

export const makeReplyAcknowledger = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(config) || Option.isNone(fs) || Option.isNone(path)) return undefined;
  const store = makeReplyDeliveries(fs.value, path.value, config.value.stateDir);
  const requests = makeReplyRequestReader(fs.value, path.value, config.value.stateDir);
  return Effect.fn("ReplyDeliveries.acknowledge")(
    function* <ReadError, DispatchError>(
      access: ReplyAccess<ReadError, DispatchError>,
      requester: ThreadId,
      source: ReplySource,
      page: ReadonlyArray<ReadAnswer>,
    ) {
      if (requester === source.id || page.length === 0) return;
      if (subSessionParentOf(source) !== requester) {
        const bySender = (yield* requests).sendersByReceiver.get(source.id);
        if (bySender?.has(requester) !== true) return;
      }
      const runIds = [...new Set(page.map(({ runId }) => runId))];
      const records = yield* access.getThreadRecords(source.id, ["runs", "messages"], {
        runIds,
        messageRunIds: runIds,
        messageRoles: ["assistant"],
      });
      const completed = new Set(
        records.runs.filter((run) => run.status === "completed").map((run) => run.id),
      );
      const shown = new Set(page.map(({ messageId }) => messageId));
      for (const [runId, answers] of Map.groupBy(records.messages, (message) => message.runId)) {
        const answer = answers.at(-1);
        if (
          runId === null ||
          !completed.has(runId) ||
          answer === undefined ||
          !shown.has(answer.id) ||
          !answer.text.trim()
        )
          continue;
        const reply = { source: source.id, runId, requester };
        yield* store.lock(
          reply,
          Effect.gen(function* () {
            const previous = yield* store.settled(reply);
            const key = previous?.key ?? (yield* store.pendingFor(reply))?.key;
            yield* store.settle(reply, {
              state: "read",
              ...(key === undefined ? {} : { key }),
              ...(previous?.hasReceipt === true ? { hasReceipt: true } : {}),
            });
            if (key !== undefined) yield* withdrawQueuedReply(access, requester, key);
          }),
        );
      }
    },
    (effect, _access, requester, source) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("acknowledging a child session reply failed", {
            source: source.id,
            requester,
            cause,
          }),
        ),
      ),
  );
});
