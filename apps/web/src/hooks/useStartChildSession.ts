import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  childSessionDepth,
  isDelegatedAppThread,
  ThreadId,
  threadFolderTag,
  threadParentTag,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { resolveFolderProjectRef } from "~/lib/chatThreadActions";
import { listedThreadFolder } from "~/lib/threadFolderState";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell, useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import type { NewThreadHandler } from "./useHandleNewThread";
import { usePrimarySettings } from "./useSettings";

/**
 * Starts a child session under a thread, from the sidebar, the chat header or the palette: in the
 * parent's folder and that folder's project, else the parent's, on the parent's branch and
 * checkout where the project is the same. Refused for delegated tasks and subagents, and past the depth setting.
 */
export function useStartChildSession(
  handleNewThread: NewThreadHandler,
): (thread: EnvironmentThreadShell) => void {
  const gt = useGT();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const layout = usePrimarySettings((settings) => settings.sidebarFolders) ?? [];
  return (thread) => {
    if (
      isDelegatedAppThread({
        lineage: thread.lineage,
        delegatedFrom: thread.delegatedFrom ?? undefined,
      })
    ) {
      toastManager.add({
        type: "warning",
        title: gt`A delegated task or a subagent cannot have child sessions`,
        description: gt`Start an ordinary thread instead, without a parent.`,
      });
      return;
    }
    const asFiled = (shell: EnvironmentThreadShell) => ({
      id: shell.id,
      tags: shell.source.tags,
      lineage: shell.lineage,
    });
    // The limit of the thread's own machine, read when asked as its shells are; while it is not
    // known, that machine's server decides.
    const maxDepth = appAtomRegistry.get(
      serverEnvironment.settingsValueAtom(thread.environmentId),
    )?.childSessionMaxDepth;
    const depth =
      childSessionDepth(asFiled(thread), (id) => {
        // Read when asked, so the chat header does not redraw with every thread.
        const parent = readThreadShell(scopeThreadRef(thread.environmentId, ThreadId.make(id)));
        return parent === null ? null : asFiled(parent);
      }) + 1;
    if (maxDepth !== undefined && depth > maxDepth) {
      toastManager.add({
        type: "warning",
        title: gt`Child sessions go ${{ max: maxDepth }} levels deep`,
        description: gt`Forks and delegated tasks count as levels too. Change it in Settings, Labs, Child session depth.`,
      });
      return;
    }
    const folder = listedThreadFolder(thread);
    const tags = [
      threadParentTag(thread.id),
      ...(folder === null ? [] : [threadFolderTag(folder)]),
    ];
    const parentRef = scopeProjectRef(thread.environmentId, thread.projectId);
    const projectRef =
      // A folder names projects of the primary machine; a child stays on its parent's.
      (folder === null || thread.environmentId !== primaryEnvironmentId
        ? null
        : resolveFolderProjectRef({ layout, primaryEnvironmentId, projects }, folder)) ?? parentRef;
    void handleNewThread(
      projectRef,
      projectRef.projectId === parentRef.projectId
        ? {
            branch: thread.branch,
            worktreePath: thread.worktreePath,
            envMode: thread.worktreePath ? "worktree" : "local",
            startFromOrigin: false,
            tags,
          }
        : { tags },
    );
  };
}
