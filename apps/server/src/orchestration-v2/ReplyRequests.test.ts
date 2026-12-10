import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { makeAnswerBackCheck, recordReplyRequest } from "./ReplyRequests.ts";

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
        const parent = Effect.succeed("lead");
        expect(yield* answerBack({ id: "m1", senderThreadId: "a" }, parent)).toBe(true);
        expect(yield* answerBack({ id: "m2", senderThreadId: "lead" }, parent)).toBe(false);
        expect(yield* answerBack({ id: "m3", senderThreadId: "lead" }, parent)).toBe(true);
        expect(yield* answerBack({ id: "m4", senderThreadId: "c" }, parent)).toBe(false);
        expect(yield* answerBack({ id: "m5" }, parent)).toBeUndefined();
      }).pipe(withStateDir(stateDir));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the newest wishes once the file grows long", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reply-requests-" });
    const old = `${JSON.stringify({ messageId: "old", receiver: "b", sender: "a", reply: true })}\n`;
    const file = yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const file = path.join(config.stateDir, "reply-requests.jsonl");
      yield* fs.writeFileString(file, old.repeat(10_000));
      yield* recordReplyRequest({ messageId: "new", receiver: "b", sender: "a", reply: true });
      return file;
    }).pipe(withStateDir(baseDir));
    const lines = (yield* fs.readFileString(file)).trim().split("\n");
    expect(lines.length).toBe(1_000);
    expect(lines.at(-1)).toContain('"messageId":"new"');
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
