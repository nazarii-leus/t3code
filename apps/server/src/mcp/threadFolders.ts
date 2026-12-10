import {
  childSessionDepth,
  effectiveThreadFolder,
  removeSidebarFolder,
  renameSidebarFolder,
  renameThreadFolderPath,
  threadFolderOf,
  upsertSidebarFolder,
  knownThreadFolders,
  matchKnownThreadFolder,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  parseThreadFolderPath,
  planThreadFolderTagChanges,
  type SidebarFolderEntry,
  type ThreadId,
  threadFolderTag,
  threadParentTag,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { dispatchFailure, newCommandId, unavailable } from "./threadAccess.ts";

type Threads = Pick<
  ThreadManagement.ThreadManagementService["Service"],
  "dispatch" | "getShellSnapshot"
>;

export const readThreadFolders = Effect.fn("ThreadFolders.read")(function* (threads: Threads) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const layout = (yield* settings.getSettings.pipe(Effect.mapError(unavailable))).sidebarFolders;
  const snapshot = yield* threads.getShellSnapshot().pipe(Effect.mapError(unavailable));
  const shells = snapshot.threads;
  return {
    layout,
    shells,
    archived: snapshot.archivedThreads,
    known: knownThreadFolders(shells, layout),
    /** The folder a thread is in: its own, else its parent's. */
    folderOf: (thread: Parameters<typeof effectiveThreadFolder>[0]) =>
      effectiveThreadFolder(thread, (id) => shells.find((shell) => shell.id === id)),
  };
});

/** An agent's folder name, in an existing folder's spelling when one matches ignoring case. */
export const resolveThreadFolder = (
  input: string,
  known: ReadonlyArray<string>,
): Effect.Effect<string, OrchestratorMcpFailure> => {
  const parsed = parseThreadFolderPath(input);
  return parsed === null
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "A folder is `Top`, `Top/Sub` and so on, up to four levels, with at most 60 characters in each part.",
        }),
      )
    : Effect.succeed(matchKnownThreadFolder(parsed.path, known));
};

/** Refuses a child session below `caller` that would be deeper than the user allows. */
export const assertChildSessionDepth = Effect.fn("ThreadFolders.assertChildSessionDepth")(
  function* (
    caller: Parameters<typeof childSessionDepth>[0],
    shells: ReadonlyArray<Parameters<typeof childSessionDepth>[0]>,
  ) {
    const settings = yield* ServerSettings.ServerSettingsService;
    const max = (yield* settings.getSettings.pipe(Effect.mapError(unavailable)))
      .childSessionMaxDepth;
    const depth = childSessionDepth(caller, (id) => shells.find((shell) => shell.id === id)) + 1;
    if (depth > max) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `A child session here would be ${depth} levels deep; the user allows ${max} (Settings, Labs). Ask the user, or start an ordinary thread.`,
      });
    }
  },
);

/** The tags a launched thread is born with: its folder, and its parent when it asked for one. */
export const threadCreationTags = Effect.fn("ThreadFolders.creationTags")(function* (input: {
  readonly folder: string | null;
  readonly parent?: "self" | undefined;
  readonly caller: Pick<OrchestrationV2ThreadShell, "id"> | undefined;
}) {
  if (input.parent === "self" && input.caller === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: '`parent: "self"` needs a calling thread.',
    });
  }
  return [
    ...(input.parent === "self" && input.caller ? [threadParentTag(input.caller.id)] : []),
    ...(input.folder === null ? [] : [threadFolderTag(input.folder)]),
  ];
});

/** Adds the new folder tag before removing the old ones, so the thread is never shown unfiled. */
export const setThreadFolder = Effect.fn("ThreadFolders.setFolder")(function* (
  threads: Pick<Threads, "dispatch">,
  thread: { readonly id: ThreadId; readonly tags?: ReadonlyArray<string> | undefined },
  folder: string | null,
) {
  let sequence = 0;
  for (const change of planThreadFolderTagChanges(thread.tags ?? [], folder)) {
    const result = yield* threads
      .dispatch({
        type: "thread.tag.set",
        commandId: yield* newCommandId(),
        threadId: thread.id,
        ...change,
      })
      .pipe(Effect.mapError(dispatchFailure));
    sequence = result.sequence;
  }
  return { sequence };
});

/**
 * Renames (merging into an existing folder) or removes a folder for every thread of this machine,
 * archived ones too, then saves the layout; a removed folder's threads go up one level. Returns
 * the layout, the settings it dropped and the threads it moved from where, so it can be undone.
 */
export const editThreadFolder = Effect.fn("ThreadFolders.edit")(function* (
  threads: Threads,
  edit:
    | { readonly action: "rename"; readonly from: string; readonly to: string }
    | { readonly action: "remove"; readonly path: string },
) {
  const { shells, archived, known } = yield* readThreadFolders(threads);
  const target = edit.action === "rename" ? edit.from : edit.path;
  if (edit.action === "rename") {
    const refuse = (message: string) =>
      Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));
    if (edit.to === edit.from || edit.to.startsWith(`${edit.from}/`)) {
      return yield* refuse("A folder moves to a different folder outside itself.");
    }
    // Checked before any thread moves, so a refused rename changes nothing.
    if (
      knownThreadFolders(
        archived,
        known.map((path) => ({ path })),
      ).some((path) => {
        const moved = renameThreadFolderPath(path, edit.from, edit.to);
        return moved !== null && parseThreadFolderPath(moved) === null;
      })
    ) {
      return yield* refuse(
        "That would put a folder deeper than four levels or over the length limit.",
      );
    }
  }
  // A removed folder's threads go up to the folder that holds it, or out of folders.
  const up = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : null;
  const destination = (folder: string): string | null =>
    edit.action === "rename" ? renameThreadFolderPath(folder, edit.from, edit.to) : up;
  const moved: Array<{ readonly threadId: ThreadId; readonly from: string }> = [];
  const moveThreads = (candidates: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    Effect.forEach(
      candidates.filter((shell) => {
        const folder = threadFolderOf(shell.tags)?.path;
        return folder !== undefined && renameThreadFolderPath(folder, target, target) !== null;
      }),
      (shell) => {
        const from = threadFolderOf(shell.tags)!.path;
        return setThreadFolder(threads, shell, destination(from)).pipe(
          Effect.tap(() => Effect.sync(() => moved.push({ threadId: shell.id, from }))),
        );
      },
      { discard: true },
    );
  yield* moveThreads([...shells, ...archived]);
  const settings = yield* ServerSettings.ServerSettingsService;
  let removed: ReadonlyArray<SidebarFolderEntry> = [];
  // Moving the threads takes a while: the edit applies to the layout as it is by then.
  const saved = (yield* settings
    .updateSidebarFolders((layout) => {
      if (edit.action === "rename") {
        const paths = new Set(layout.map((entry) => entry.path));
        const merged = layout.filter((entry) => {
          const renamed = renameThreadFolderPath(entry.path, edit.from, edit.to);
          return renamed !== null && paths.has(renamed);
        });
        // A merge returns the moved folders and those merged into as they were, for an undo.
        const into = new Set(
          merged.map((entry) => renameThreadFolderPath(entry.path, edit.from, edit.to)),
        );
        removed =
          merged.length === 0
            ? []
            : [
                ...layout.filter(
                  (entry) => renameThreadFolderPath(entry.path, edit.from, edit.from) !== null,
                ),
                ...layout.filter((entry) => into.has(entry.path)),
              ];
        return renameSidebarFolder(upsertSidebarFolder(layout, edit.from), edit.from, edit.to);
      }
      removed = layout.filter(
        (entry) => renameThreadFolderPath(entry.path, target, target) !== null,
      );
      return removeSidebarFolder(layout, edit.path);
    })
    .pipe(Effect.mapError(unavailable))).sidebarFolders;
  // A thread filed here meanwhile would bring the old folder back, without its settings.
  const before = new Map([...shells, ...archived].map((shell) => [shell.id, shell.tags]));
  const late = yield* threads.getShellSnapshot().pipe(Effect.mapError(unavailable));
  yield* moveThreads(
    [...late.threads, ...late.archivedThreads].filter(
      (shell) => threadFolderOf(shell.tags)?.path !== threadFolderOf(before.get(shell.id))?.path,
    ),
  );
  return { layout: saved, removed, moved };
});
