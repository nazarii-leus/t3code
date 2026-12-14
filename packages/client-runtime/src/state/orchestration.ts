import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  threadDrawnParentOf,
  type OrchestrationV2ThreadShell,
  type EnvironmentId,
  type ThreadId,
  type ScopedThreadRef,
  type ServerConfig,
  type OrchestrationV2ThreadLinkMetadata,
  type OrchestrationGetTurnDiffResult,
  type OrchestrationV2GetTurnItemInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  applyCommandOutputFrame,
  EMPTY_COMMAND_OUTPUT,
  type CommandOutputView,
} from "./commandOutput.ts";

import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentCommand,
  type QueryAnswerHandler,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ManagedRelayDpopSigner from "../relay/managedRelay.ts";
import {
  currentSession,
  EnvironmentRpcUnavailableError,
  request,
  requestInSession,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { fetchEnvironmentThreadTranscript } from "./threadTranscriptHttp.ts";

const readThreadChildren = Effect.fn("ThreadChildren.read")(function* (
  input: EnvironmentRpcInput<typeof ORCHESTRATION_V2_WS_METHODS.getThreadChildren>,
) {
  const session = yield* currentSession();
  const config = yield* session.initialConfig;
  if (config.environment.capabilities.threadFamilyPresence !== true) return "unsupported" as const;
  return yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.getThreadChildren, input);
});

export function createOrchestrationEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  options: {
    /** Re-checks `threadTitles` when one of their threads leaves the shell, and the archive on any removal. */
    readonly shellState?: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
    readonly serverConfigValueAtom?: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ServerConfig | null>;
    /** Runs on each turn-range and full-thread diff the server answers. */
    readonly onCheckpointDiffAnswer?: QueryAnswerHandler<
      { readonly ignoreWhitespace?: boolean },
      OrchestrationGetTurnDiffResult
    >;
  } = {},
) {
  const onCheckpointDiffAnswer =
    options.onCheckpointDiffAnswer === undefined
      ? {}
      : { onAnswer: options.onCheckpointDiffAnswer };
  const shellState = options.shellState;
  const shellFamilyIndex = Atom.family((environmentId: EnvironmentId) => {
    const threads = Atom.make((get) =>
      shellState === undefined
        ? undefined
        : Option.getOrUndefined(
            Option.map(get(shellState(environmentId)).snapshot, (snapshot) => snapshot.threads),
          ),
    );
    return Atom.make((get) => {
      const byId = new Map<ThreadId, OrchestrationV2ThreadShell>();
      const byParent = new Map<ThreadId, ThreadId[]>();
      const sideChats = new Map<ThreadId, ThreadId[]>();
      for (const shell of get(threads) ?? []) {
        byId.set(shell.id, shell);
        if (shell.lineage.sideChat === true) {
          if (shell.lineage.parentThreadId === null) continue;
          const ids = sideChats.get(shell.lineage.parentThreadId) ?? [];
          ids.push(shell.id);
          sideChats.set(shell.lineage.parentThreadId, ids);
          continue;
        }
        const parentId = threadDrawnParentOf(shell) as ThreadId | null;
        if (parentId === null || parentId === shell.id) continue;
        const ids = byParent.get(parentId) ?? [];
        ids.push(shell.id);
        byParent.set(parentId, ids);
      }
      return { byId, byParent, sideChats };
    });
  });

  const liveTurnItem = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:turn-item",
    tag: ORCHESTRATION_V2_WS_METHODS.getTurnItem,
    staleTimeMs: 60_000,
    idleTtlMs: 60_000,
  });
  // A settled item's revision is its updatedAt, so the answer for it never goes stale.
  const settledTurnItem = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:turn-item",
    tag: ORCHESTRATION_V2_WS_METHODS.getTurnItem,
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 5 * 60_000,
  });
  const refreshThreadLookup = ({
    environmentId,
    input,
  }: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadIds: ReadonlyArray<ThreadId> };
  }) => {
    if (shellState === undefined) return undefined;
    const state = shellState(environmentId);
    return Atom.make((get) => {
      const { removedAt } = get(state);
      return Math.max(-1, ...input.threadIds.map((threadId) => removedAt.get(threadId) ?? -1));
    });
  };
  const atoms = {
    threadTitles: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-titles",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
      staleTimeMs: 0,
      idleTtlMs: 0,
      // Deleting a thread the shell already left out keeps these ids, so the query would not rerun.
      // A removal can also be an archive, so it only prompts a re-check.
      refreshTrigger: refreshThreadLookup,
    }),
    threadLinkMetadata: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-link-metadata",
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshTrigger: refreshThreadLookup,
      execute: Effect.fn("orchestration.threadLinkMetadata")(function* (input: {
        readonly threadIds: ReadonlyArray<ThreadId>;
      }) {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const session = yield* SubscriptionRef.get(supervisor.session);
        if (Option.isNone(session)) {
          return yield* new EnvironmentRpcUnavailableError({
            environmentId: supervisor.target.environmentId,
            ...translatableMessage(msg("The environment has no session.")),
          });
        }
        const config = yield* session.value.initialConfig;
        if (config.threadLinkMetadata === true) {
          return yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, input);
        }
        const titles = yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadTitles, input);
        return Object.fromEntries(
          Object.entries(titles).map(([id, title]) => [
            id,
            { title, projectId: null } satisfies OrchestrationV2ThreadLinkMetadata,
          ]),
        );
      }),
    }),
    threadTranscript: createEnvironmentCommand(runtime, {
      label: "environment-data:orchestration:thread-transcript",
      execute: Effect.fn("orchestration.execute")(function* (input: {
        readonly threadId: ThreadId;
      }) {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const prepared = yield* SubscriptionRef.get(supervisor.prepared);
        if (Option.isNone(prepared)) {
          return yield* new EnvironmentRpcUnavailableError({
            environmentId: supervisor.target.environmentId,
            ...translatableMessage(msg("The source environment is not connected.")),
          });
        }
        return yield* fetchEnvironmentThreadTranscript({
          prepared: prepared.value,
          threadId: input.threadId,
          signer: yield* Effect.serviceOption(ManagedRelayDpopSigner.ManagedRelayDpopSigner),
          remoteAuthorization: yield* Effect.serviceOption(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
          ),
        });
      }),
    }),
    v2: {
      dispatchCommand: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:orchestration-v2:dispatch-command",
        tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      }),
      shell: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:shell",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      }),
      thread: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:thread",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
        idleTtlMs: 0,
      }),
      // One expanded command row's output. A running command's subscription ends
      // as soon as its row closes, so hidden rows receive nothing; a finished
      // command's final output stays cached so reopening it does not refetch.
      commandOutput: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:command-output",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
        idleTtlMs: 0,
        completeWhen: (view: CommandOutputView) => !view.running,
        completedTtlMs: 5 * 60_000,
        // `scan` emits its seed first; skipping it keeps the row "loading" until the first frame.
        transform: (frames) =>
          frames.pipe(
            Stream.scan(() => EMPTY_COMMAND_OUTPUT, applyCommandOutputFrame),
            Stream.filter((view) => view !== EMPTY_COMMAND_OUTPUT),
          ),
      }),
      // The open thread's predicted next prompt, while its composer is mounted.
      promptSuggestion: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:prompt-suggestion",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
        idleTtlMs: 0,
      }),
    },
    turnDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:turn-diff",
      tag: ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
      ...onCheckpointDiffAnswer,
    }),
    workflowScript: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:workflow-script",
      tag: ORCHESTRATION_V2_WS_METHODS.getWorkflowScript,
      staleTimeMs: 300_000,
      idleTtlMs: 300_000,
    }),
    // Mounted only while a subagent inspector is open; running children change between opens.
    nativeChildWork: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:native-child-work",
      tag: ORCHESTRATION_V2_WS_METHODS.getNativeChildWork,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    stopWorkflow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:stop-workflow",
      tag: ORCHESTRATION_V2_WS_METHODS.stopWorkflow,
    }),
    forceStopThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:force-stop-thread",
      tag: ORCHESTRATION_V2_WS_METHODS.forceStopThread,
    }),
    turnItem: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: OrchestrationV2GetTurnItemInput;
    }) =>
      target.input.revision === undefined || target.input.revision === "live"
        ? liveTurnItem(target)
        : settledTurnItem(target),
    fullThreadDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:full-thread-diff",
      tag: ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
      ...onCheckpointDiffAnswer,
    }),
    threadFind: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-find",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThread,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    threadFindProgressive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-find-progressive",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
      completeWhen: (result) => result.complete !== false,
      idleTtlMs: 0,
    }),
    threadSearch: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-search",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThreads,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    archivedShellSnapshot: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:archived-shell-snapshot",
      tag: ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
      execute: (input) =>
        request(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, {
          compactShell: true,
          compactIds: true,
          ...input,
        }),
      // The shell reports archiving a thread, and deleting or changing an archived one, as a removal,
      // and replaces `removedAt` on each one.
      refreshTrigger: ({ environmentId }) => {
        if (shellState === undefined) return undefined;
        const state = shellState(environmentId);
        return Atom.make((get) => get(state).removedAt);
      },
    }),
    threadFamily: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-family-for-delete",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
      execute: (input) =>
        request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
          compactShell: true,
          compactIds: true,
          ...input,
        }),
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    closeFinishedChildren: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:close-finished-children",
      tag: ORCHESTRATION_V2_WS_METHODS.closeFinishedChildren,
    }),
    unhideChildTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:unhide-child-task",
      tag: ORCHESTRATION_V2_WS_METHODS.unhideChildTask,
    }),
    closableChildrenCount: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:closable-children-count",
      tag: ORCHESTRATION_V2_WS_METHODS.getClosableChildrenCount,
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshTrigger: ({ environmentId, input }) => {
        if (shellState === undefined) return undefined;
        return Atom.make((get) => {
          const { byId, byParent, sideChats } = get(shellFamilyIndex(environmentId));
          const family = new Set([input.threadId]);
          // The server's check also waits on the side chats of each thread it closes.
          for (const id of family) {
            for (const child of [...(byParent.get(id) ?? []), ...(sideChats.get(id) ?? [])])
              family.add(child);
          }
          return JSON.stringify(
            [...family].map((id) => {
              const shell = byId.get(id);
              return [
                id,
                shell?.status,
                shell?.activityRunStatus,
                shell?.pendingRuntimeRequest,
                shell?.latestRunId,
                shell?.lastVisitedAt,
                shell?.familyTaskRevision,
                shell?.pendingBackgroundTasks,
              ];
            }),
          );
        });
      },
    }),
    threadChildren: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-children",
      execute: readThreadChildren,
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshTrigger: ({ environmentId, input }, query) => {
        if (shellState === undefined) return undefined;
        const state = shellState(environmentId);
        return Atom.make((get) => {
          const entries = AsyncResult.getOrElse(get.once(query), () => null);
          const { generation, removedAt } = get(state);
          if (entries === "unsupported") return generation;
          const { byId, byParent } = get(shellFamilyIndex(environmentId));
          const family = new Set([input.threadId]);
          let level = [input.threadId];
          for (let depth = 0; depth < input.depth && level.length > 0; depth += 1) {
            const next: ThreadId[] = [];
            for (const parentId of level) {
              for (const id of byParent.get(parentId) ?? []) {
                if (family.has(id)) continue;
                family.add(id);
                next.push(id);
              }
            }
            level = next;
          }
          // The last read also knows omitted shells and children behind archived ancestors.
          // Read it without subscribing: an RPC answer must not trigger another RPC.
          if (entries !== null) {
            for (const entry of entries) {
              if (entry.environmentId === undefined && entry.threadId !== null) {
                family.add(entry.threadId);
              }
            }
          }
          const changes = [];
          for (const id of [...family].sort()) {
            const shell = byId.get(id);
            const removal = removedAt.get(id);
            if (shell === undefined && removal === undefined) continue;
            changes.push([
              id,
              removal,
              shell === undefined ? null : threadDrawnParentOf(shell),
              shell?.archivedAt,
              shell?.runningSubagentCount,
              shell?.familyTaskRevision,
              shell?.pendingBackgroundTasks?.filter((task) => task.kind === "subagent"),
            ]);
          }
          return JSON.stringify([generation, changes]);
        });
      },
    }),
    // Read right before deleting a worktree, so never served from cache.
    worktreeThreadIds: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:worktree-thread-ids",
      tag: ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    // Read right before a delete is confirmed, so never served from cache.
    threadDeletionPreview: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-deletion-preview",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadDeletionPreview,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
  };
  const presence = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:thread-family-presence",
    tag: ORCHESTRATION_V2_WS_METHODS.getThreadFamilyPresence,
    staleTimeMs: 0,
    idleTtlMs: 0,
    refreshTrigger: ({ environmentId, input }, query) => {
      if (shellState === undefined) return undefined;
      const state = shellState(environmentId);
      const refresh = Atom.make((get) => {
        const { generation, removedAt } = get(state);
        const { byId, byParent } = get(shellFamilyIndex(environmentId));
        const hasChildren =
          AsyncResult.getOrElse(get.once(query), () => null)?.hasChildren === true;
        return {
          generation,
          revision: byId.get(input.threadId)?.familyTaskRevision,
          directCount: byParent.get(input.threadId)?.length ?? 0,
          // A positive presence answer may represent an archived child omitted from the shell.
          removals: hasChildren && removedAt.size > 0 ? removedAt : undefined,
        };
      });
      return Atom.withEquality(
        refresh,
        (a, b) =>
          a.generation === b.generation &&
          a.revision === b.revision &&
          a.directCount === b.directCount &&
          a.removals === b.removals,
      );
    },
  });
  const { serverConfigValueAtom } = options;
  const supportsPresence = Atom.family((environmentId: EnvironmentId) => {
    const config = serverConfigValueAtom?.(environmentId);
    return config === undefined
      ? Atom.make(false)
      : Atom.map(config, (current) =>
          current === null ? null : current.environment.capabilities.threadFamilyPresence === true,
        );
  });
  const launcher = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const supported = get(supportsPresence(ref.environmentId));
      if (supported === null) return AsyncResult.initial<boolean>(true);
      if (supported) {
        return AsyncResult.map(
          get(presence({ environmentId: ref.environmentId, input: { threadId: ref.threadId } })),
          ({ hasChildren }) => hasChildren,
        );
      }
      return AsyncResult.success(false);
    });
  });
  return {
    ...atoms,
    threadFamilyLauncher: (ref: ScopedThreadRef) => launcher(threadKey(ref)),
    closeFinishedChildrenSupportedAtom: Atom.family((environmentId: EnvironmentId) => {
      const config = serverConfigValueAtom?.(environmentId);
      return config === undefined
        ? Atom.make(false)
        : Atom.map(
            config,
            (current) => current?.environment.capabilities.closeFinishedChildren === true,
          );
    }),
    threadFamilyPresenceSupportedAtom: supportsPresence,
  };
}
