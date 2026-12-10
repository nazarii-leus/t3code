import {
  threadDrawnParentOf,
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
  const shells = (yield* threads.getShellSnapshot().pipe(Effect.mapError(unavailable))).threads;
  return { layout, shells, known: knownThreadFolders(shells, layout) };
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
 * Renames `from` to `to` (merging into an existing folder) or removes a folder, for every thread
 * of this machine under it, settled ones too, then saves the layout. Removing a folder moves its
 * threads up to the folder that holds it, or out of folders for a top folder. Returns the layout
 * saved and, for a removal, the entries it dropped, so a caller can put them back.
 */
export const editThreadFolder = Effect.fn("ThreadFolders.edit")(function* (
  threads: Threads,
  edit:
    | { readonly action: "rename"; readonly from: string; readonly to: string }
    | { readonly action: "remove"; readonly path: string },
) {
  const { layout, shells, known } = yield* readThreadFolders(threads);
  const target = edit.action === "rename" ? edit.from : edit.path;
  if (edit.action === "rename") {
    const refuse = (message: string) =>
      Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));
    if (edit.to === edit.from || edit.to.startsWith(`${edit.from}/`)) {
      return yield* refuse("A folder moves to a different folder outside itself.");
    }
    // Checked before any thread moves, so a rename is all or nothing.
    if (
      known.some((path) => {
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
  yield* Effect.forEach(
    shells.filter((shell) => {
      const folder = threadFolderOf(shell.tags)?.path;
      return folder !== undefined && renameThreadFolderPath(folder, target, target) !== null;
    }),
    (shell) => setThreadFolder(threads, shell, destination(threadFolderOf(shell.tags)!.path)),
    { discard: true },
  );
  const next =
    edit.action === "rename"
      ? renameSidebarFolder(upsertSidebarFolder(layout, edit.from), edit.from, edit.to)
      : removeSidebarFolder(layout, edit.path);
  const settings = yield* ServerSettings.ServerSettingsService;
  const saved = (yield* settings
    .updateSettings({ sidebarFolders: next })
    .pipe(Effect.mapError(unavailable))).sidebarFolders;
  const removed =
    edit.action === "remove"
      ? layout.filter((entry) => renameThreadFolderPath(entry.path, target, target) !== null)
      : [];
  return { layout: saved, removed };
});

/** The threads drawn under `rootId` in its folder, at any depth: they move when it moves. */
export function drawnDescendantsInFolder<
  Shell extends Pick<OrchestrationV2ThreadShell, "id" | "tags" | "lineage">,
>(shells: ReadonlyArray<Shell>, rootId: string, folder: string | null): Shell[] {
  const ids = new Set<string>([rootId]);
  const found: Shell[] = [];
  for (let grew = true; grew;) {
    grew = false;
    for (const shell of shells) {
      const parent = threadDrawnParentOf(shell);
      if (ids.has(shell.id) || parent === null || !ids.has(parent)) continue;
      if ((threadFolderOf(shell.tags)?.path ?? null) !== folder) continue;
      ids.add(shell.id);
      found.push(shell);
      grew = true;
    }
  }
  return found;
}
