import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  effectiveThreadFolder,
  knownThreadFolders,
  threadFolderOf,
  ThreadId,
  withThreadFolderTag,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { primaryServerConfigAtom } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import type { ActiveThreadLike } from "./chatThreadActions";
import { draftFolderNow } from "./moveDraftToProject";

/** The folder a listed thread is in, read now: its own, else that of the thread it is drawn under. */
export function listedThreadFolder(
  thread: Pick<ActiveThreadLike, "environmentId" | "source">,
): string | null {
  const { id, tags, lineage } = thread.source ?? {};
  if (id === undefined || lineage === undefined) return threadFolderOf(tags)?.path ?? null;
  return effectiveThreadFolder({ id, tags, lineage }, (parentId) => {
    const parent = readThreadShell(scopeThreadRef(thread.environmentId, ThreadId.make(parentId)));
    return parent === null || parent.archivedAt !== null ? null : parent.source;
  });
}

// The sidebar's folders as one string, so a view redraws when they change and not with every
// thread; null until the settings that hold them are there.
const folderPathsAtom = Atom.make((get) => {
  const config = get(primaryServerConfigAtom);
  if (config === null) return null;
  const listed = get(environmentThreadShells.threadShellsAtom).flatMap((shell) =>
    shell.archivedAt === null ? [shell.source] : [],
  );
  return knownThreadFolders(listed, config.settings.sidebarFolders).join("\n");
}).pipe(Atom.withLabel("web-sidebar-folder-paths"));

const draftFolderAmong = (tags: ReadonlyArray<string> | undefined, paths: string | null) =>
  // Until the folders are known, the draft's own one stands.
  paths === null ? (threadFolderOf(tags)?.path ?? null) : draftFolderNow(tags, paths.split("\n"));

/** The folder a draft with these tags will be filed in, for the views that show it. */
export function useDraftFolder(tags: ReadonlyArray<string> | undefined): string | null {
  return draftFolderAmong(tags, useAtomValue(folderPathsAtom));
}

/** The tags a draft is sent with: its folder as `useDraftFolder` shows it. */
export function draftTagsToSend(tags: ReadonlyArray<string>): ReadonlyArray<string> {
  const now = draftFolderAmong(tags, appAtomRegistry.get(folderPathsAtom));
  return now === (threadFolderOf(tags)?.path ?? null) ? tags : withThreadFolderTag(tags, now);
}
