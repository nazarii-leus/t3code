import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  type RuntimeMode,
  type SidebarFolderEntry,
  threadFolderOf,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { McpSchema, McpServer } from "effect/ai";
import { expect } from "vite-plus/test";

import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadWorkspace from "../../../project/ThreadWorkspaceService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorDispatchError } from "../../../orchestration-v2/Orchestrator.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
} from "../../../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import { editThreadFolder } from "../../threadFolders.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

type Tagged = {
  id: string;
  tags: string[];
  archived?: boolean;
  asks?: boolean;
  runtimeMode?: RuntimeMode;
};
const pendingQuestion = { id: "pick", header: "Choice", question: "Which one?", options: [] };

/** Agents' folder tools over threads and settings that keep what the tools change. */
const machine = (input: {
  readonly threads: Array<Tagged>;
  readonly closeFinishedChildren?: ThreadManagement.ThreadManagementService["Service"]["closeFinishedChildren"];
  readonly folders: ReadonlyArray<SidebarFolderEntry>;
  /** What the person does with an approval card, and what happens while it is open. */
  readonly answer?: (message: string) => Effect.Effect<"accept" | "decline">;
  /** Moves of a thread to another project, and the refusal to give instead. */
  readonly moves?: Array<{ threadId: string; projectId: string }>;
  readonly moveRefusal?: string;
  readonly refuseRemoval?: (threadId: string) => boolean;
  readonly refuseAddition?: (threadId: string) => boolean;
  /** Give each folder write the next sequence instead of 1. */
  readonly countSequence?: boolean;
}) => {
  const asked: string[] = [];
  let onDispatch: Effect.Effect<unknown> = Effect.void;
  let written = 0;
  const shellOf = (thread: Tagged) =>
    ({
      ...McpToolAccessTestkit.liveThreadShell(
        ThreadId.make(thread.id),
        thread.runtimeMode === undefined ? {} : { runtimeMode: thread.runtimeMode },
      ),
      title: `Title of ${thread.id}`,
      tags: [...thread.tags],
      pendingRuntimeRequest: thread.asks === true ? { kind: "user_input" } : null,
    }) as unknown as OrchestrationV2ThreadShell;
  const find = (id: string) =>
    shellOf(input.threads.find((thread) => thread.id === id) ?? { id, tags: [] });
  const call = (name: string, args: Record<string, unknown>, as = "lead") =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const elicitation = { elicitation: { form: {} } };
      const result = yield* server.callTool({ name, arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env"),
          requestNamespace: "session",
          thread: {
            threadId: ThreadId.make(as),
            providerSessionId: "session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          issuedAt: 0,
          capabilities: new Set(["orchestration"]),
        } as McpInvocationContext.McpInvocationScope),
        Effect.provideService(McpSchema.McpRequestContext, {
          clientCapabilities: elicitation,
        } as never),
        Effect.provideService(
          McpSchema.McpServerClient,
          McpSchema.McpServerClient.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: elicitation,
            clientInfo: { name: "t", version: "1" },
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: elicitation,
              clientInfo: { name: "t", version: "1" },
            },
            getClient: Effect.succeed({
              elicit: (request: { readonly message: string }) => {
                asked.push(request.message);
                return (input.answer?.(request.message) ?? Effect.succeed("decline")).pipe(
                  Effect.map((action) => ({ action })),
                );
              },
            }),
          } as never),
        ),
      );
      const text = result.content[0];
      return result.isError === true
        ? { refused: text?.type === "text" ? (JSON.parse(text.text).message as string) : "" }
        : (result.structuredContent as Record<string, unknown>);
    });
  const layer = McpHttpServer.layerThreadToolkit.pipe(
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        snapshot: Effect.succeed({
          projects: [
            { id: "project:acme", title: "Acme", deletedAt: null, archivedAt: null },
            { id: "project:old", title: "Old", deletedAt: null, archivedAt: "2026-12-01" },
          ],
        } as never),
      }),
    ),
    Layer.provide(
      Layer.succeed(ThreadWorkspace.ThreadWorkspaceService, {
        moveWorkspace: ({ threadId, target }) =>
          input.moveRefusal !== undefined
            ? Effect.fail(new ThreadWorkspace.ThreadWorkspaceError({ reason: input.moveRefusal }))
            : Effect.sync(() => {
                input.moves?.push({
                  threadId,
                  projectId: target.type === "project" ? target.projectId : "",
                });
                return { projectId: ProjectId.make("project:acme"), cwd: "/acme" };
              }),
        promote: () => Effect.die("unused"),
      }),
    ),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        ...(input.closeFinishedChildren === undefined
          ? {}
          : { closeFinishedChildren: input.closeFinishedChildren }),
        getThreadShell: (id) => Effect.sync(() => find(id)),
        getProjectThreadRecords: ({ threadId }) =>
          Effect.sync(() => {
            const projection = McpToolAccessTestkit.idleThreadProjection(find(threadId));
            if (!input.threads.find((thread) => thread.id === threadId)?.asks) return projection;
            return {
              ...projection,
              runtimeRequests: [{ id: "question", kind: "user_input", status: "pending" }],
              turnItems: [
                {
                  type: "user_input_request",
                  requestId: "question",
                  questions: [pendingQuestion],
                },
              ],
            } as unknown as typeof projection;
          }),
        getShellSnapshot: () =>
          Effect.sync(
            () =>
              ({
                threads: input.threads.filter((thread) => thread.archived !== true).map(shellOf),
                archivedThreads: input.threads
                  .filter((thread) => thread.archived === true)
                  .map(shellOf),
              }) as never,
          ),
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type === "thread.tag.set") {
              const limit = yield* DispatchModeLimit;
              const target = find(command.threadId);
              const mode =
                limit === undefined ? undefined : exceededDispatchModeLimit(limit, target);
              if (mode !== undefined) {
                if (limit?.refused !== undefined) {
                  yield* Ref.set(limit.refused, {
                    threadId: target.id,
                    runtimeMode: target.runtimeMode,
                    interactionMode: target.interactionMode,
                    mode,
                  });
                }
                return yield* new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "The thread's modes exceed the caller's.",
                });
              }
              if (command.tagged && input.refuseAddition?.(command.threadId)) {
                return yield* new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Could not add the folder tag.",
                });
              }
              if (!command.tagged && input.refuseRemoval?.(command.threadId)) {
                return yield* new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Could not remove the old folder tag.",
                });
              }
              const thread = input.threads.find((entry) => entry.id === command.threadId)!;
              thread.tags = thread.tags.filter((tag) => tag !== command.tag);
              if (command.tagged) thread.tags.push(command.tag);
            }
            const during = onDispatch;
            onDispatch = Effect.void;
            yield* during;
            written += 1;
            return { sequence: input.countSequence === true ? written : 1 };
          }) as never,
      }),
    ),
    Layer.provideMerge(ServerSettings.layerTest({ sidebarFolders: [...input.folders] })),
  );
  return {
    asked,
    call,
    layer,
    folders: () =>
      Object.fromEntries(
        input.threads.map((thread) => [thread.id, threadFolderOf(thread.tags)?.path ?? null]),
      ),
    duringNextDispatch: (effect: Effect.Effect<unknown>) => {
      onDispatch = effect;
    },
  };
};
const layoutNow = Effect.gen(function* () {
  return (yield* (yield* ServerSettings.ServerSettingsService).getSettings).sidebarFolders;
});

it.effect("renames and removes a folder for archived threads too", () => {
  const { call, folders, layer } = machine({
    threads: [
      { id: "lead", tags: [] },
      { id: "open", tags: ["in:A/B"] },
      { id: "old", tags: ["in:A/B"], archived: true },
      { id: "deep", tags: ["in:A/B/C"], archived: true },
    ],
    folders: [{ path: "A/B" }],
  });
  return Effect.gen(function* () {
    yield* call("t3_folder", { action: "rename", path: "A/B", to: "A/E" });
    expect(folders()).toEqual({ lead: null, open: "A/E", old: "A/E", deep: "A/E/C" });
    yield* call("t3_folder", { action: "remove", path: "A/E" });
    expect(folders()).toEqual({ lead: null, open: "A", old: "A", deep: "A" });
  }).pipe(Effect.provide(layer));
});

it.effect("takes along a thread filed in the folder while the rename runs", () => {
  const threads: Tagged[] = [
    { id: "lead", tags: [] },
    { id: "one", tags: ["in:A"] },
  ];
  const { call, duringNextDispatch, folders, layer } = machine({
    threads,
    folders: [{ path: "A" }],
  });
  return Effect.gen(function* () {
    duringNextDispatch(Effect.sync(() => threads.push({ id: "late", tags: ["in:A"] })));
    yield* call("t3_folder", { action: "rename", path: "A", to: "B" });
    expect(folders()).toEqual({ lead: null, one: "B", late: "B" });
  }).pipe(Effect.provide(layer));
});

it.effect("keeps an edit the user makes while a rename moves threads", () => {
  const { call, duringNextDispatch, layer } = machine({
    threads: [
      { id: "lead", tags: [] },
      { id: "one", tags: ["in:A"] },
    ],
    folders: [{ path: "A" }, { path: "Team", agentContextEdits: "allowed" }],
  });
  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    duringNextDispatch(
      Effect.orDie(settings.updateSettings({ sidebarFolders: [{ path: "A" }, { path: "Team" }] })),
    );
    yield* call("t3_folder", { action: "rename", path: "A", to: "B" });
    expect(yield* layoutNow).toEqual([{ path: "B" }, { path: "Team" }]);
  }).pipe(Effect.provide(layer));
});

it.effect("applies an approved context to the folders as they are once the user answers", () => {
  let meanwhile: ReadonlyArray<SidebarFolderEntry> = [{ path: "Team", icon: "users" }];
  const { asked, call, layer } = machine({
    threads: [{ id: "lead", tags: [] }],
    folders: [{ path: "Team" }],
    answer: () =>
      Effect.gen(function* () {
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          sidebarFolders: meanwhile,
        });
        return "accept" as const;
      }).pipe(Effect.orDie, Effect.provide(settingsOf())) as Effect.Effect<"accept">,
  });
  let settings: ServerSettings.ServerSettingsService["Service"];
  const settingsOf = () => Layer.succeed(ServerSettings.ServerSettingsService, settings);
  return Effect.gen(function* () {
    settings = yield* ServerSettings.ServerSettingsService;
    const set = { action: "set_context", path: "Team", context: "Ours." };
    yield* call("t3_folder", set);
    expect(asked[0]).toContain('The agent in thread "Title of lead" wants to set the context');
    expect(yield* layoutNow).toEqual([
      { path: "Team", icon: "users", context: "Ours.", contextBy: "lead" },
    ]);
    // The folder went away while the card was open: nothing brings it back.
    meanwhile = [];
    expect(yield* call("t3_folder", { ...set, context: "New." })).toEqual({
      refused: expect.stringContaining('"Team" is gone'),
    });
    expect(yield* layoutNow).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect("asks the user before an agent removes a context or merges it away", () => {
  const { asked, call, folders, layer } = machine({
    threads: [
      { id: "lead", tags: [] },
      { id: "one", tags: ["in:Acme"] },
      { id: "two", tags: ["in:Notes"] },
    ],
    folders: [
      { path: "Acme", context: "Site Acme." },
      { path: "Open", context: "Any agent's.", agentContextEdits: "allowed" },
    ],
  });
  return Effect.gen(function* () {
    const refused = { refused: expect.stringContaining("did not allow") };
    expect(yield* call("t3_folder", { action: "remove", path: "Acme" })).toEqual(refused);
    expect(asked.at(-1)).toContain("Acme: Site Acme.");
    // Into a folder only threads name, and the other way round.
    expect(yield* call("t3_folder", { action: "rename", path: "Acme", to: "Notes" })).toEqual(
      refused,
    );
    expect(yield* call("t3_folder", { action: "rename", path: "Notes", to: "Acme" })).toEqual(
      refused,
    );
    // Where agents may write without asking, merging would give `Notes` that text unasked.
    expect(yield* call("t3_folder", { action: "rename", path: "Open", to: "Notes" })).toEqual(
      refused,
    );
    expect(folders()).toEqual({ lead: null, one: "Acme", two: "Notes" });
    expect(yield* layoutNow).toHaveLength(2);
    const before = asked.length;
    yield* call("t3_folder", { action: "rename", path: "Acme", to: "Acme Corp" });
    yield* call("t3_folder", { action: "remove", path: "Open" });
    expect(asked).toHaveLength(before);
    expect(yield* layoutNow).toEqual([{ path: "Acme Corp", context: "Site Acme." }]);
  }).pipe(Effect.provide(layer));
});

it.effect("closes finished children of the calling thread and returns every outcome", () => {
  const { call, layer } = machine({
    threads: [{ id: "lead", tags: [] }],
    folders: [],
    closeFinishedChildren: (threadId) =>
      Effect.sync(() => {
        expect(threadId).toBe("lead");
        return {
          children: [
            { threadId: ThreadId.make("done"), taskId: null, status: "archived" },
            {
              threadId: ThreadId.make("running"),
              taskId: null,
              status: "skipped",
              reason: "still running",
            },
          ],
        };
      }),
  });
  return Effect.gen(function* () {
    expect(yield* call("t3_thread_organize", { action: "close_children" })).toEqual({
      children: [
        { threadId: "done", taskId: null, status: "archived" },
        { threadId: "running", taskId: null, status: "skipped", reason: "still running" },
      ],
    });
  }).pipe(Effect.provide(layer));
});

it.effect("treats a child with no folder of its own as in its parent's", () => {
  const { call, folders, layer } = machine({
    threads: [
      { id: "lead", tags: ["in:Acme"] },
      { id: "child", tags: ["parent:lead"] },
      { id: "below", tags: ["parent:child", "in:Acme"] },
    ],
    folders: [{ path: "Acme" }, { path: "Team" }],
  });
  return Effect.gen(function* () {
    expect(yield* call("t3_folder", { action: "list" })).toMatchObject({
      folders: [
        { path: "Acme", threadCount: 3 },
        { path: "Team", threadCount: 0 },
      ],
    });
    expect(yield* call("t3_folder", { action: "get" }, "child")).toMatchObject({
      place: { folder: "Acme", parent: "lead" },
    });
    // Unfiled it would still be listed in Acme, under its parent.
    expect(yield* call("t3_thread_organize", { action: "unfile", threadId: "child" })).toEqual({
      refused: expect.stringContaining('under "Title of lead" in folder "Acme"'),
    });
    yield* call("t3_thread_organize", { action: "move", threadId: "child", folder: "Team" });
    expect(folders()).toEqual({ lead: "Acme", child: "Team", below: "Team" });
  }).pipe(Effect.provide(layer));
});

it.effect("reports a moved parent and refused descendant so the descendant can be retried", () => {
  const threads: Tagged[] = [
    { id: "lead", tags: ["in:Acme"], runtimeMode: "approval-required" },
    { id: "child", tags: ["parent:lead", "in:Acme"], runtimeMode: "full-access" },
  ];
  const { call, folders, layer } = machine({ threads, folders: [] });
  return Effect.gen(function* () {
    expect(yield* call("t3_thread_organize", { action: "move", folder: "Team" })).toMatchObject({
      sequence: 1,
      rows: [
        { threadId: "lead", status: "moved", appliedTagChanges: 2 },
        {
          threadId: "child",
          status: "failed",
          appliedTagChanges: 0,
          error: {
            code: "runtime_mode_escalation_denied",
            message: expect.stringContaining('Thread "child"'),
          },
        },
      ],
    });
    expect(folders()).toEqual({ lead: "Team", child: "Acme" });
    threads[0]!.runtimeMode = "full-access";
    expect(
      yield* call("t3_thread_organize", { action: "move", threadId: "child", folder: "Team" }),
    ).toMatchObject({ rows: [{ threadId: "child", status: "moved", appliedTagChanges: 2 }] });
    expect(folders()).toEqual({ lead: "Team", child: "Team" });
  }).pipe(Effect.provide(layer));
});

it.effect("fails a move whose thread could not be moved and leaves the threads under it", () => {
  const threads: Tagged[] = [
    { id: "lead", tags: ["in:Acme"] },
    { id: "child", tags: ["parent:lead", "in:Acme"] },
  ];
  const { call, folders, layer } = machine({
    threads,
    folders: [],
    refuseAddition: (threadId) => threadId === "lead",
  });
  return Effect.gen(function* () {
    expect(yield* call("t3_thread_organize", { action: "move", folder: "Team" })).toEqual({
      refused: expect.stringContaining("Could not add the folder tag."),
    });
    expect(folders()).toEqual({ lead: "Acme", child: "Acme" });
  }).pipe(Effect.provide(layer));
});

it.effect("returns the sequence of the last folder write of a move", () => {
  const threads: Tagged[] = [
    { id: "lead", tags: ["in:Acme"] },
    { id: "child", tags: ["parent:lead", "in:Acme"] },
  ];
  const { call, layer } = machine({ threads, folders: [], countSequence: true });
  return Effect.gen(function* () {
    expect(yield* call("t3_thread_organize", { action: "move", folder: "Team" })).toMatchObject({
      sequence: 4,
      rows: [
        { threadId: "lead", status: "moved", appliedTagChanges: 2 },
        { threadId: "child", status: "moved", appliedTagChanges: 2 },
      ],
    });
  }).pipe(Effect.provide(layer));
});

it.effect("reports a move that added the destination tag but could not remove the old one", () => {
  const threads: Tagged[] = [
    { id: "lead", tags: ["in:Acme"] },
    { id: "child", tags: ["parent:lead", "in:Acme"] },
  ];
  let refuseRemoval = true;
  const { call, folders, layer } = machine({
    threads,
    folders: [],
    refuseRemoval: (threadId) => refuseRemoval && threadId === "lead",
  });
  return Effect.gen(function* () {
    const move = { action: "move", folder: "Team" };
    // It already shows in Team, so the threads under it follow.
    expect(yield* call("t3_thread_organize", move)).toMatchObject({
      sequence: 1,
      rows: [
        {
          threadId: "lead",
          status: "partially_moved",
          appliedTagChanges: 1,
          error: { message: "Could not remove the old folder tag." },
        },
        { threadId: "child", status: "moved", appliedTagChanges: 2 },
      ],
    });
    expect(threads[0]!.tags).toEqual(["in:Acme", "in:Team"]);
    expect(folders()).toEqual({ lead: "Team", child: "Team" });
    refuseRemoval = false;
    expect(yield* call("t3_thread_organize", move)).toMatchObject({
      rows: [
        { threadId: "lead", status: "moved", appliedTagChanges: 1 },
        { threadId: "child", status: "unchanged", appliedTagChanges: 0 },
      ],
    });
    expect(threads[0]!.tags).toEqual(["in:Team"]);
  }).pipe(Effect.provide(layer));
});

it.effect("detaches a sub-session for its parent, but not while it waits on the user", () => {
  const threads: Tagged[] = [
    { id: "lead", tags: [] },
    { id: "child", tags: ["parent:lead"], asks: true },
  ];
  const { call, layer } = machine({ threads, folders: [] });
  return Effect.gen(function* () {
    const detach = { action: "detach", threadId: "child" };
    expect(yield* call("t3_thread_organize", detach)).toEqual({
      refused: expect.stringContaining("waits on the user"),
    });
    threads[1]!.asks = false;
    yield* call("t3_thread_organize", detach);
    expect(threads[1]!.tags).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect("tells agents the user's child-session question is for the user", () => {
  const { call, layer } = machine({
    threads: [
      { id: "lead", tags: [], asks: true },
      { id: "child", tags: ["parent:lead"], asks: true },
      { id: "quiet", tags: ["parent:lead"] },
    ],
    folders: [],
  });
  return Effect.gen(function* () {
    expect(yield* call("t3_pending_request", { threadId: "quiet", action: "list" })).toEqual({
      requestIds: [],
    });
    const target = { threadId: "child" };
    expect(yield* call("t3_pending_request", { ...target, action: "list" })).toEqual({
      requestIds: ["question"],
      requiresUser: true,
    });
    const request = { ...target, requestId: "question" };
    expect(yield* call("t3_pending_request", { ...request, action: "read" })).toEqual({
      requestId: "question",
      questions: [pendingQuestion],
      requiresUser: true,
    });
    expect(
      yield* call("t3_pending_request", {
        ...request,
        action: "respond",
        answers: { pick: "First" },
      }),
    ).toEqual({ refused: expect.stringContaining("question is for the user") });
    expect(yield* call("t3_pending_request", { action: "list" })).toEqual({
      requestIds: ["question"],
    });
  }).pipe(Effect.provide(layer));
});

it.effect("reports a merge-back as pending after the dispatch commits", () => {
  const { call, layer } = machine({
    threads: [
      { id: "lead", tags: [] },
      { id: "fork", tags: [] },
    ],
    folders: [],
  });
  return Effect.gen(function* () {
    expect(
      yield* call("t3_thread_transfer", {
        action: "merge_back",
        threadId: "fork",
        targetThreadId: "lead",
      }),
    ).toEqual({ sequence: 1, targetThreadId: "lead", status: "pending" });
  }).pipe(Effect.provide(layer));
});

it.effect("moves a thread to another open project for an agent, as the menu does", () => {
  const moves: Array<{ threadId: string; projectId: string }> = [];
  const { call, layer } = machine({
    threads: [
      { id: "lead", tags: [] },
      { id: "one", tags: [] },
    ],
    folders: [],
    moves,
  });
  return Effect.gen(function* () {
    yield* call("t3_thread_organize", { action: "move_project", threadId: "one", project: "Acme" });
    expect(moves).toEqual([{ threadId: "one", projectId: "project:acme" }]);
    expect(
      yield* call("t3_thread_organize", {
        action: "move_project",
        threadId: "one",
        project: "Old",
      }),
    ).toEqual({ refused: 'No open project is "Old". Open projects: Acme.' });
  }).pipe(Effect.provide(layer));
});

it.effect("says why a thread cannot move to another project", () => {
  const { call, layer } = machine({
    threads: [{ id: "lead", tags: [] }],
    folders: [],
    moveRefusal: "Finish or stop the thread's current work before moving it.",
  });
  return Effect.gen(function* () {
    expect(yield* call("t3_thread_organize", { action: "move_project", project: "Acme" })).toEqual({
      refused: "Finish or stop the thread's current work before moving it.",
    });
  }).pipe(Effect.provide(layer));
});

it.effect("says what a merge dropped and which threads it moved, so the app can undo it", () => {
  const { layer } = machine({
    threads: [
      { id: "one", tags: ["in:A"] },
      { id: "two", tags: ["in:A/Sub"], archived: true },
      { id: "three", tags: ["in:B"] },
    ],
    folders: [
      { path: "A", context: "Old name." },
      { path: "A/Sub" },
      { path: "B", context: "Kept." },
    ],
  });
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const merged = yield* editThreadFolder(threads, { action: "rename", from: "A", to: "B" });
    // The folders moved, and the one merged into, come back as they were.
    expect(merged.removed).toEqual([
      { path: "A", context: "Old name." },
      { path: "A/Sub" },
      { path: "B", context: "Kept." },
    ]);
    expect(merged.moved).toEqual([
      { threadId: "one", from: "A" },
      { threadId: "two", from: "A/Sub" },
    ]);
    expect(merged.layout).toEqual([{ path: "B/Sub" }, { path: "B", context: "Kept." }]);
  }).pipe(Effect.provide(Layer.merge(layer, NodeCrypto.layer)));
});
