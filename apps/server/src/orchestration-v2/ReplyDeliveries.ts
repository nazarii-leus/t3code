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
import type { PlatformError } from "effect/PlatformError";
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
const Discovery = Schema.fromJsonString(Schema.Struct({ threadId: ThreadId, runId: RunId }));
export type ReplyDiscovery = typeof Discovery.Type;
const encodeDiscovery = Schema.encodeEffect(Discovery);
const decodeDiscovery = Schema.decodeEffect(Discovery);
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
export const replyReadCommandId = (key: string) =>
  CommandId.make(`server:child-result-read:${key}`);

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
  const discoveryDir = path.join(root, "discovery");
  const settledDir = path.join(root, "settled");
  const hash = (parts: string[]) =>
    NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const name = ({ source, runId, requester }: ReplyIdentity) => hash([source, runId, requester]);
  const discoveryName = ({ threadId, runId }: ReplyDiscovery) => hash([threadId, runId]);
  const lockName = <A, E, R>(file: string, effect: Effect.Effect<A, E, R>) =>
    locks.withLock(path.join(root, file), effect);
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
  const quarantine = Effect.fn("ReplyDeliveries.quarantine")(function* (
    kind: "pending" | "settled" | "discovery",
    name: string,
    file: string,
    cause: Schema.SchemaError,
  ) {
    const dir = path.join(root, "unreadable", kind);
    yield* fs.makeDirectory(dir, { recursive: true });
    const quarantined = path.join(dir, name);
    yield* fs.rename(file, quarantined);
    yield* Effect.logWarning("quarantined an unreadable child reply file", {
      file,
      quarantined,
      cause,
    });
  });
  const readForSweep = <A>(
    kind: "pending" | "settled" | "discovery",
    name: string,
    decode: (text: string) => Effect.Effect<A, Schema.SchemaError>,
  ): Effect.Effect<A | undefined, PlatformError> => {
    const file = path.join(root, kind, name);
    return read(file, decode).pipe(
      Effect.catchIf(Schema.isSchemaError, () =>
        lockName(
          name,
          read(file, decode).pipe(
            Effect.catchIf(Schema.isSchemaError, (cause) =>
              quarantine(kind, name, file, cause).pipe(Effect.as(undefined)),
            ),
          ),
        ),
      ),
    );
  };
  return {
    name,
    lock: <A, E, R>(reply: ReplyIdentity, effect: Effect.Effect<A, E, R>) =>
      lockName(name(reply), effect),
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
    settledByName: (file: string) => readForSweep("settled", file, decodeSettled),
    forget: (reply: ReplyIdentity) =>
      fs.remove(path.join(settledDir, name(reply)), { force: true }),
    pendingNames: names(pendingDir),
    pending: (file: string) => read(path.join(pendingDir, file), decodePending),
    pendingForSweep: (file: string) => readForSweep("pending", file, decodePending),
    pendingFor: (reply: ReplyIdentity) => read(path.join(pendingDir, name(reply)), decodePending),
    discoveryNames: names(discoveryDir),
    discovery: (file: string) => readForSweep("discovery", file, decodeDiscovery),
    deferDiscovery: (discovery: ReplyDiscovery) =>
      encodeDiscovery(discovery).pipe(
        Effect.flatMap((contents) => write(discoveryDir, discoveryName(discovery), contents)),
      ),
    finishDiscovery: (file: string) => fs.remove(path.join(discoveryDir, file), { force: true }),
    discoveryName,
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
    commandId: replyReadCommandId(key),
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
        yield* store
          .lock(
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
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("acknowledging a child session reply failed", {
                source: source.id,
                requester,
                runId,
                cause,
              }),
            ),
          );
      }
    },
    (effect, _access, requester, source, page) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("acknowledging a child session reply failed", {
            source: source.id,
            requester,
            runIds: [...new Set(page.map(({ runId }) => runId))],
            cause,
          }),
        ),
      ),
  );
});
