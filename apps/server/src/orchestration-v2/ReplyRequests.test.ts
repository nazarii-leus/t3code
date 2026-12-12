import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  makeAnswerBackCheck,
  makeReplyRequestReader,
  recordReplyRequest,
} from "./ReplyRequests.ts";

const withStateDir = (stateDir: string) =>
  Effect.provide(
    ServerConfig.layerTest(process.cwd(), stateDir).pipe(Layer.provideMerge(NodeServices.layer)),
  );

it.effect(
  "says whether an answer goes back: the sender's wish, else whether it is the parent",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reply-requests-" });
      yield* Effect.gen(function* () {
        yield* recordReplyRequest({ messageId: "m1", receiver: "b", sender: "a", reply: true });
        yield* recordReplyRequest({ messageId: "m2", receiver: "b", sender: "lead", reply: false });
        const answerBack = yield* makeAnswerBackCheck;
        const child = Effect.succeed({
          tags: ["parent:lead"],
          lineage: { relationshipToParent: null },
        });
        expect(yield* answerBack({ id: "m1", senderThreadId: "a" }, child)).toBe(true);
        expect(yield* answerBack({ id: "m2", senderThreadId: "lead" }, child)).toBe(false);
        expect(yield* answerBack({ id: "m3", senderThreadId: "lead" }, child)).toBe(true);
        expect(yield* answerBack({ id: "m4", senderThreadId: "c" }, child)).toBe(false);
        expect(yield* answerBack({ id: "m5" }, child)).toBeUndefined();
        // A delegated task's end reaches its coordinator anyway: its prompt stays as it was.
        const task = Effect.succeed({ tags: [], lineage: { relationshipToParent: "subagent" } });
        expect(yield* answerBack({ id: "m6", senderThreadId: "lead" }, task)).toBeUndefined();
      }).pipe(withStateDir(stateDir));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps pending true and false preferences beyond 512 KiB and a restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reply-requests-" });
    const old = [
      { messageId: "old-true", receiver: "b", sender: "a", reply: true },
      { messageId: "old-false", receiver: "b", sender: "lead", reply: false },
    ];
    const stateDir = yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const file = path.join(config.stateDir, "reply-requests.jsonl");
      const lines = [
        ...old,
        ...Array.from({ length: 10_000 }, (_, i) => ({ ...old[0]!, messageId: `other-${i}` })),
      ];
      yield* fs.writeFileString(
        file,
        lines.map((request) => JSON.stringify(request)).join("\n") + "\n",
      );
      yield* recordReplyRequest({ messageId: "new", receiver: "b", sender: "a", reply: true });
      return config.stateDir;
    }).pipe(withStateDir(baseDir));
    const requests = yield* makeReplyRequestReader(fs, path, stateDir);
    expect(old.map(({ messageId }) => requests.byMessage.get(messageId)?.reply)).toEqual([
      true,
      false,
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the first reply setting for a replay of the same message", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reply-requests-" });
    const first = { messageId: "send", receiver: "child", sender: "lead", reply: false };
    const stateDir = yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* recordReplyRequest(first);
      yield* recordReplyRequest({ ...first, reply: true });
      return config.stateDir;
    }).pipe(withStateDir(baseDir));
    const requests = yield* makeReplyRequestReader(fs, path, stateDir);
    expect(requests.byMessage.get(first.messageId)).toEqual(first);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
