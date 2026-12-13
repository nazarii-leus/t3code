import {
  ProjectId,
  drawnDescendantsInFolder,
  effectiveThreadFolder,
  subSessionParentOf,
  planThreadDetachTagChanges,
  threadDrawnParentOf,
  SIDEBAR_FOLDER_CONTEXT_MAX_CHARS,
  setSidebarFolderAgentContextEdits,
  setSidebarFolderContext,
  sidebarFolderAllowsAgentContext,
  sidebarFolderContexts,
  sidebarFolderProjectSource,
  knownThreadFolders,
  type CommandId,
  type RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type RunId,
  OrchestratorMcpFailure,
  type OrchestrationV2Command,
  moveSidebarTopFolder,
  otherThreadFolders,
  renameThreadFolderPath,
  setSidebarFolderIcon,
  setSidebarFolderProject,
  setSidebarFolderSort,
  sidebarFolderProject,
  SIDEBAR_FOLDER_ICON_NAMES,
  type SidebarFolderEntry,
  upsertSidebarFolder,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as ThreadWorkspace from "../../../project/ThreadWorkspaceService.ts";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertTargetWithinLimits,
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { AgentQueueActor } from "../../../orchestration-v2/AgentMessagePolicy.ts";
import { DispatchModeLimit } from "../../../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { ThreadToolkit } from "./tools.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as McpClientInput from "../../McpClientInput.ts";
import {
  applyThreadFolder,
  editThreadFolder,
  readThreadFolders,
  resolveThreadFolder,
  setThreadFolder,
} from "../../threadFolders.ts";

function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const characters = Array.from(message.text);
  return {
    queuedRunId: run.id,
    text: characters.slice(0, limit).join(""),
    truncated: characters.length > limit,
    ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
  };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagementService.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"]);
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** An open project by its id or exact title, else a refusal that lists the open ones. */
const openProjectNamed = Effect.fn("mcp.openProjectNamed")(function* (named: string) {
  const open = (yield* Project.ProjectService.pipe(
    Effect.flatMap((projects) => projects.snapshot),
    Effect.mapError(unavailable),
  )).projects.filter((entry) => entry.deletedAt === null && entry.archivedAt == null);
  const byId = open.find((entry) => entry.id === named);
  const byTitle = open.filter((entry) => entry.title === named);
  if (byId === undefined && byTitle.length !== 1) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        byTitle.length > 1
          ? `${byTitle.length} open projects are titled "${named}"; pass the project's id.`
          : `No open project is "${named}". Open projects: ${open.map((entry) => entry.title).join(", ")}.`,
    });
  }
  return (byId ?? byTitle[0]!).id;
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
/** Top folders in saved order, then the rest by name; each followed by its subfolders. */
function listThreadFolders(
  layout: ReadonlyArray<SidebarFolderEntry>,
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
) {
  const known = knownThreadFolders(shells, layout);
  const byId = new Map<string, OrchestrationV2ThreadShell>(
    shells.map((shell) => [shell.id, shell]),
  );
  const filed = shells.map((shell) => effectiveThreadFolder(shell, (id) => byId.get(id)));
  const byName = (left: string, right: string) =>
    left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" });
  const ordered = (paths: ReadonlyArray<string>) => {
    const saved = layout.map((entry) => entry.path).filter((path) => paths.includes(path));
    return [...new Set(saved), ...paths.filter((path) => !saved.includes(path)).toSorted(byName)];
  };
  const tops = ordered([...new Set(known.map((path) => path.split("/")[0]!))]);
  return tops
    .flatMap((top) => [top, ...ordered(known.filter((path) => path.startsWith(`${top}/`)))])
    .map((path) => {
      const entry = layout.find((candidate) => candidate.path === path);
      const project = sidebarFolderProject(layout, path);
      return {
        path,
        ...(entry?.icon === undefined ? {} : { icon: entry.icon }),
        ...(entry?.sort === undefined ? {} : { sort: entry.sort }),
        ...(project === null ? {} : { project }),
        threadCount: filed.filter(
          (folder) => folder !== null && renameThreadFolderPath(folder, path, path) !== null,
        ).length,
      };
    });
}

const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

// The tool is hidden while the setting is off. A call that still arrives is refused here too.
const threadGroupsOn = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.threadGroups === true
      ? Effect.void
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Thread groups is off on this machine. The user can turn it on in its Settings → Labs.",
          }),
        ),
  ),
);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus: task.lastRunStatus,
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { allProjects, ...query } = input;
      const { matches } = yield* threadSearch
        .searchThreads({
          ...query,
          projectId: allProjects === true ? undefined : (input.projectId ?? caller?.projectId),
        })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId, status: "pending" as const };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const title = firstLineTitle(input.title);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const modelSelection = yield* required(input.modelSelection, "modelSelection");
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        yield* refuseAgentModePick({
          callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held:
            thread.modelSelection.instanceId === modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        });
        const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
        const result = yield* threads
          .dispatch({ type, threadId: thread.id, commandId: yield* newCommandId(), modelSelection })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        // Respond refuses a thread caller a sub-session's question; the flag says so up front.
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const requiresUser = (thread: Parameters<typeof subSessionParentOf>[0]) =>
          scope.thread !== undefined && subSessionParentOf(thread) !== null
            ? { requiresUser: true as const }
            : {};
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"]);
          const requestIds = projection.runtimeRequests
            .filter((request) => request.kind === "user_input" && request.status === "pending")
            .map((request) => request.id);
          return {
            requestIds,
            ...(requestIds.length === 0 ? {} : requiresUser(projection.thread)),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { projection, item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions, ...requiresUser(projection.thread) };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const answers = yield* required(input.answers, "answers");
        const { threads, projection } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        // A sub-session is the user's own session: its questions are theirs, not another agent's.
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.thread !== undefined && subSessionParentOf(projection.thread) !== null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "This sub-session's question is for the user, who sees it on its parent's row too. Leave it to them.",
          });
        }
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers,
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        return yield* Effect.gen(function* () {
          const runId = yield* required(input.queuedRunId, "queuedRunId");
          switch (input.action) {
            case "edit": {
              const text = yield* required(input.text, "text");
              return yield* dispatch(input.threadId, (common) => ({
                ...common,
                type: "queued-run.edit",
                runId,
                text,
              }));
            }
            case "reorder": {
              const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
              return yield* dispatch(input.threadId, (common) => ({
                ...common,
                type: "queued-run.reorder",
                runId,
                beforeRunId,
              }));
            }
            case "promote_to_steer": {
              const targetRunId = yield* required(input.targetRunId, "targetRunId");
              return yield* dispatch(input.threadId, (common) => ({
                ...common,
                type: "queued-message.promote-to-steer",
                queuedRunId: runId,
                targetRunId,
              }));
            }
            default:
              return yield* dispatch(input.threadId, (common) => ({
                ...common,
                type: "queued-run.cancel",
                runId,
              }));
          }
        }).pipe(
          Effect.provideService(AgentQueueActor, {
            ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
            ...(scope.client?.senderThread === undefined
              ? {}
              : { linkedSender: scope.client.senderThread }),
          }),
        );
      }),
    ),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const context = yield* readThread(input.threadId);
      const { threads, projection, caller } = context;
      if (input.action === "close_children") {
        return yield* threads
          .closeFinishedChildren(projection.thread.id)
          .pipe(Effect.mapError(dispatchFailure));
      }
      if (input.action === "move" || input.action === "unfile") {
        const { known, shells, folderOf } = yield* readThreadFolders(threads);
        const current = folderOf(projection.thread);
        const folder =
          input.action === "unfile"
            ? null
            : yield* resolveThreadFolder(yield* required(input.folder, "folder"), known);
        // With no folder of its own, a child is in its parent's: only `detach` takes it out.
        const parentId = threadDrawnParentOf(projection.thread);
        const parent = shells.find((shell) => shell.id === parentId);
        if (projection.thread.lineage.relationshipToParent === "subagent" && parent !== undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `A delegated task stays with "${parent.title}", the thread it works for.`,
          });
        }
        if (folder === null && parent !== undefined && folderOf(parent) !== null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `This thread is listed under "${parent.title}" in folder "${folderOf(parent)}". Move it to another folder, or \`detach\` it first.`,
          });
        }
        // The threads drawn under it in its folder go with it, as a drag in the sidebar takes them.
        const children = drawnDescendantsInFolder(shells, projection.thread.id, current);
        if (input.action === "move") {
          const limit = yield* DispatchModeLimit;
          const moveRow = Effect.fn("mcp.t3Folder.moveRow")(function* (
            thread: (typeof children)[number] | typeof projection.thread,
          ) {
            const refused = limit?.refused;
            if (refused !== undefined) yield* Ref.set(refused, undefined);
            const access = yield* assertSameLink(context, thread).pipe(
              Effect.andThen(
                assertTargetWithinLimits(context.limits, thread, context.scope.client),
              ),
              Effect.result,
            );
            const outcome = Result.isFailure(access)
              ? { sequence: 0, appliedTagChanges: 0, error: access.failure }
              : yield* applyThreadFolder(threads, thread, folder);
            const refusal = refused === undefined ? undefined : yield* Ref.get(refused);
            const error =
              refusal === undefined ? outcome.error : McpToolAccess.escalationDenied(refusal);
            const { sequence, appliedTagChanges } = outcome;
            return {
              sequence,
              error,
              row: {
                threadId: thread.id,
                appliedTagChanges,
                status:
                  error === undefined
                    ? appliedTagChanges === 0
                      ? ("unchanged" as const)
                      : ("moved" as const)
                    : appliedTagChanges === 0
                      ? ("failed" as const)
                      : ("partially_moved" as const),
                ...(error === undefined
                  ? {}
                  : { error: { code: error.code, message: error.message } }),
              },
            };
          });
          // The threads under it follow only a thread that moved whole; one that could not move fails the call.
          const first = yield* moveRow(projection.thread);
          if (first.row.status === "failed" && first.error !== undefined) return yield* first.error;
          const outcomes = [
            first,
            ...(first.error === undefined ? yield* Effect.forEach(children, moveRow) : []),
          ];
          return {
            sequence: Math.max(...outcomes.map((outcome) => outcome.sequence)),
            rows: outcomes.map(({ row }) => row),
          };
        }
        const moved = yield* setThreadFolder(threads, projection.thread, folder);
        yield* Effect.forEach(children, (child) => setThreadFolder(threads, child, folder), {
          discard: true,
        });
        return moved;
      }
      if (input.action === "move_project") {
        const projectId = yield* openProjectNamed(yield* required(input.project, "project"));
        const workspaces = yield* Effect.serviceOption(ThreadWorkspace.ThreadWorkspaceService);
        if (Option.isNone(workspaces)) return yield* unavailable();
        yield* workspaces.value
          .moveWorkspace({
            threadId: projection.thread.id,
            target: { type: "project", projectId: ProjectId.make(projectId) },
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          );
        return { sequence: 0 };
      }
      if (input.action === "detach") {
        const thread = projection.thread;
        if (thread.lineage.relationshipToParent === "subagent") {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "A delegated task is part of its parent's work. Fork it with t3_thread_transfer to go on as its own thread.",
          });
        }
        if (threadDrawnParentOf(thread) === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "This thread is not listed under another one.",
          });
        }
        // Its open question is the user's; an ordinary thread's could be answered by an agent.
        const shell = yield* threads.getThreadShell(thread.id).pipe(Effect.mapError(unavailable));
        if (shell?.pendingRuntimeRequest != null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "This thread waits on the user. Detach it once they have answered.",
          });
        }
        let sequence = 0;
        for (const change of planThreadDetachTagChanges(thread)) {
          sequence = (yield* threads
            .dispatch({
              type: "thread.tag.set",
              commandId: yield* newCommandId(),
              threadId: thread.id,
              ...change,
            })
            .pipe(Effect.mapError(dispatchFailure))).sequence;
        }
        return { sequence };
      }
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      if (input.action === "settle") {
        return yield* threads
          .settleThread({ ...common, byOwnAgent: caller?.id === projection.thread.id })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          if (input.snoozedUntil === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "snooze requires snoozedUntil.",
            });
          }
          command = { ...common, type: "thread.snooze", snoozedUntil: input.snoozedUntil };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_folder: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const { layout, shells, known, folderOf } = yield* readThreadFolders(threads);
      const refuse = (message: string) =>
        Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));
      const path = Effect.fn("mcp.t3Folder.path")(function* () {
        return yield* resolveThreadFolder(yield* required(input.path, "path"), known);
      });
      const existing = Effect.fn("mcp.t3Folder.existing")(function* () {
        const value = yield* path();
        if (!known.includes(value)) return yield* refuse(`There is no folder "${value}".`);
        return value;
      });
      const existingTop = Effect.fn("mcp.t3Folder.existingTop")(function* () {
        const value = yield* existing();
        if (value.includes("/")) {
          return yield* refuse("Only a top folder can be reordered, sorted or given an icon.");
        }
        return value;
      });
      const afterEdit = (edited: { readonly layout: ReadonlyArray<SidebarFolderEntry> }) =>
        threads.getShellSnapshot().pipe(
          Effect.mapError(unavailable),
          Effect.map((snapshot) => listThreadFolders(edited.layout, snapshot.threads)),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const callerShell = shells.find((shell) => shell.id === scope.thread?.threadId);
      // Every thread in a folder reads its context, so a change to one asks the user.
      const approve = Effect.fn("mcp.t3Folder.approve")(function* (
        subject: string,
        wants: string,
        rememberLabel?: string,
      ) {
        const digest = yield* (yield* Digest.Digest)
          .digest(Digest.sha256, new TextEncoder().encode(`${subject}\n${wants}`))
          .pipe(Effect.mapError(unavailable));
        const state = `folder-context ${Hex.encode(digest)}`;
        const reply = yield* McpClientInput.answered("folder-context");
        const who =
          callerShell === undefined ? "An agent" : `The agent in thread "${callerShell.title}"`;
        const answer =
          reply !== undefined && reply.state === state
            ? reply.answer
            : yield* McpClientInput.askApproval({
                key: "folder-context",
                state,
                message: `${who} wants to ${wants}`,
                ...(rememberLabel === undefined ? {} : { rememberLabel }),
              });
        if (answer !== "accepted" && answer !== "acceptedAlways") {
          return yield* refuse(
            answer === "unavailable"
              ? "This client cannot ask the user, who decides about a folder's context. Ask them to do it in the folder's menu."
              : answer === "asked"
                ? "Waiting for the user's approval."
                : "The user did not allow this change to the folder's context.",
          );
        }
        return answer;
      });
      const under = (entry: SidebarFolderEntry, path: string) =>
        renameThreadFolderPath(entry.path, path, path) !== null;
      let edit:
        | ((current: ReadonlyArray<SidebarFolderEntry>) => ReadonlyArray<SidebarFolderEntry>)
        | null = null;
      switch (input.action) {
        case "list":
          break;
        case "get": {
          const own = input.path === undefined ? callerShell : undefined;
          const folder =
            input.path === undefined
              ? own === undefined
                ? null
                : folderOf(own)
              : yield* existing();
          const parent = own === undefined ? null : threadDrawnParentOf(own);
          const source = folder === null ? null : sidebarFolderProjectSource(layout, folder);
          return {
            folders: listThreadFolders(layout, shells),
            place: {
              folder,
              project: source === null ? null : { id: source.project, from: source.from },
              contexts: folder === null ? [] : sidebarFolderContexts(layout, folder),
              ...(own === undefined ? {} : { threadProject: own.projectId }),
              ...(parent === null ? {} : { parent }),
            },
          };
        }
        case "set_context": {
          const target = yield* existing();
          const text = (yield* required(input.context, "context")).trim();
          if (text.length > SIDEBAR_FOLDER_CONTEXT_MAX_CHARS) {
            return yield* refuse(
              `A folder context has at most ${SIDEBAR_FOLDER_CONTEXT_MAX_CHARS} characters; this one has ${text.length}.`,
            );
          }
          const by = scope.thread?.threadId ?? "an MCP client";
          const answer = sidebarFolderAllowsAgentContext(layout, target)
            ? "accepted"
            : yield* approve(
                `${target}\n${text}`,
                text === ""
                  ? `clear the context of folder "${target}", which every thread in it and its subfolders is told.`
                  : `set the context of folder "${target}", which every thread in it and its subfolders is told, to:\n\n${text}`,
                "Always allow for this folder",
              );
          // The person may have taken minutes, and renamed or removed the folder meanwhile.
          if (!(yield* readThreadFolders(threads)).known.includes(target)) {
            return yield* refuse(
              `Folder "${target}" is gone: it was renamed or removed meanwhile.`,
            );
          }
          edit = (current) =>
            setSidebarFolderContext(
              answer === "acceptedAlways"
                ? setSidebarFolderAgentContextEdits(current, target, true)
                : current,
              target,
              text === "" ? null : text,
              by,
            );
          break;
        }
        case "create": {
          const created = yield* path();
          edit = (current) => upsertSidebarFolder(current, created);
          break;
        }
        case "rename": {
          // Renaming onto an existing folder merges them, so a rename cut short can be repeated.
          const from = yield* existing();
          const to = yield* resolveThreadFolder(
            yield* required(input.to, "to"),
            otherThreadFolders(known, from),
          );
          // A folder moved under one where agents may write context would skip the user's say.
          if (
            sidebarFolderAllowsAgentContext(layout, to) &&
            !sidebarFolderAllowsAgentContext(layout, from)
          ) {
            return yield* refuse(
              "Agents may change the context there without asking; ask the user to move this folder.",
            );
          }
          // Where `to` has settings of its own, they stay and `from`'s go; else it takes `from`'s.
          if (
            known.includes(to) &&
            to !== from &&
            layout.some(
              (entry) => entry.context !== undefined && (under(entry, from) || under(entry, to)),
            ) &&
            !(
              sidebarFolderAllowsAgentContext(layout, from) &&
              sidebarFolderAllowsAgentContext(layout, to)
            )
          ) {
            yield* approve(
              `merge ${from}\n${to}`,
              layout.some((entry) => entry.path === to)
                ? `merge folder "${from}" into "${to}". Where both have a project or context, "${to}" keeps its own and that of "${from}" is dropped; elsewhere "${to}" takes those of "${from}".`
                : `merge folder "${from}" into "${to}", whose threads are then told the context of "${from}" too.`,
            );
          }
          return {
            folders: yield* afterEdit(
              yield* editThreadFolder(threads, { action: "rename", from, to }),
            ),
          };
        }
        case "remove": {
          const target = yield* existing();
          const contexts = layout.filter(
            (entry) =>
              entry.context !== undefined &&
              under(entry, target) &&
              !sidebarFolderAllowsAgentContext(layout, entry.path),
          );
          if (contexts.length > 0) {
            yield* approve(
              `remove ${target}`,
              `remove folder "${target}" with its context:\n\n${contexts.map((entry) => `${entry.path}: ${entry.context}`).join("\n")}`,
            );
          }
          const edited = yield* editThreadFolder(threads, { action: "remove", path: target });
          return { folders: yield* afterEdit(edited), removed: edited.removed };
        }
        case "reorder": {
          const target = yield* existingTop();
          const tops = listThreadFolders(layout, shells)
            .map((folder) => folder.path)
            .filter((candidate) => !candidate.includes("/"));
          const before =
            input.before === undefined ? null : yield* resolveThreadFolder(input.before, known);
          if (before !== null && !tops.includes(before)) {
            return yield* refuse(`\`before\` must be a top folder: ${tops.join(", ")}.`);
          }
          edit = (current) => moveSidebarTopFolder(current, tops, target, before);
          break;
        }
        case "set_project": {
          const target = yield* existing();
          const named = yield* required(input.project, "project");
          const project = named === "none" ? null : yield* openProjectNamed(named);
          edit = (current) => setSidebarFolderProject(current, target, project);
          break;
        }
        case "set_icon": {
          const target = yield* existingTop();
          if (
            input.icon !== undefined &&
            !(SIDEBAR_FOLDER_ICON_NAMES as ReadonlyArray<string>).includes(input.icon)
          ) {
            return yield* refuse(`\`icon\` is one of ${SIDEBAR_FOLDER_ICON_NAMES.join(", ")}.`);
          }
          edit = (current) => setSidebarFolderIcon(current, target, input.icon ?? null);
          break;
        }
        case "set_sort": {
          const target = yield* existingTop();
          const sort = yield* required(input.sort, "sort");
          edit = (current) => setSidebarFolderSort(current, target, sort);
          break;
        }
      }
      const saved =
        edit === null
          ? layout
          : (yield* settings.updateSidebarFolders(edit).pipe(Effect.mapError(unavailable)))
              .sidebarFolders;
      return { folders: listThreadFolders(saved, shells) };
    }),
  ),
  t3_thread_group: writesThread((input) =>
    Effect.gen(function* () {
      yield* threadGroupsOn;
      const { threads, projection } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const current = projection.thread.group ?? null;
      if (input.action === "group" && !input.group) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "group requires `group` with an id and name.",
        });
      }
      // Repeating a call, or renaming the thread's own group, is safe. Moving is the user's call.
      if (input.action === "group" && current !== null && current.id !== input.group?.id) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Thread is already in the group "${current.name}" (${current.id}). Use ungroup first to move it.`,
        });
      }
      const result = yield* threads
        .dispatch(
          input.action === "group" && input.group
            ? { ...common, type: "thread.group.set", group: input.group, expectedGroup: current }
            : { ...common, type: "thread.group.set", group: null },
        )
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
