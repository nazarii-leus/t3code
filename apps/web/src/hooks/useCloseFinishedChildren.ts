import { useAtomValue } from "@effect/atom-react";
import type { NodeId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useState } from "react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { orchestrationEnvironment } from "../state/orchestration";
import { useEnvironmentQuery } from "../state/query";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export function useCloseFinishedChildrenActions() {
  const closeChildren = useAtomCommand(orchestrationEnvironment.closeFinishedChildren);
  // A menu opens on a fresh count: a mounted panel's count misses replies other threads read.
  const loadCount = useAtomQueryRunner(orchestrationEnvironment.closableChildrenCount, {
    reportFailure: false,
    refresh: true,
  });
  /**
   * The count a thread menu shows, or null when the user clicked, typed or left the window while it
   * loaded: a menu opened then would cover what they did next. A held key's repeats do not count.
   */
  const countForMenu = async ({
    environmentId,
    threadId,
  }: ScopedThreadRef): Promise<number | null> => {
    if (
      !appAtomRegistry.get(
        orchestrationEnvironment.closeFinishedChildrenSupportedAtom(environmentId),
      ) ||
      appAtomRegistry.get(
        orchestrationEnvironment.closeFinishedChildren.permissionAtom(environmentId),
      ) !== true
    )
      return 0;
    const loaded = new AbortController();
    let movedOn = false;
    const moveOn = (event: Event) => {
      if ((event as Partial<KeyboardEvent>).repeat !== true) movedOn = true;
    };
    for (const type of ["pointerdown", "keydown", "blur"])
      window.addEventListener(type, moveOn, { capture: true, signal: loaded.signal });
    const result = await loadCount({ environmentId, input: { threadId } }).finally(() =>
      loaded.abort(),
    );
    if (movedOn) return null;
    return result._tag === "Success" ? result.value.count : 0;
  };
  const close = async ({ environmentId, threadId }: ScopedThreadRef) => {
    const result = await closeChildren({ environmentId, input: { threadId } });
    if (
      result._tag === "Failure" ||
      result.value.children.every((child) => child.status === "skipped")
    ) {
      toastManager.add({ type: "error", title: m(msg("Could not close finished children.")) });
    }
  };
  return { countForMenu, close };
}

export function useCloseFinishedChildren(ref: ScopedThreadRef, refreshChildren: () => void) {
  const { close } = useCloseFinishedChildrenActions();
  const { environmentId, threadId } = ref;
  const supported = useAtomValue(
    orchestrationEnvironment.closeFinishedChildrenSupportedAtom(environmentId),
  );
  const canClose = useAtomValue(
    orchestrationEnvironment.closeFinishedChildren.permissionAtom(environmentId),
  );
  const canUnhide = useAtomValue(
    orchestrationEnvironment.unhideChildTask.permissionAtom(environmentId),
  );
  const unhideTask = useAtomCommand(orchestrationEnvironment.unhideChildTask);
  const count = useEnvironmentQuery(
    supported && canClose
      ? orchestrationEnvironment.closableChildrenCount({ environmentId, input: { threadId } })
      : null,
  );
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    await action().finally(() => {
      count.refresh();
      refreshChildren();
      setBusy(false);
    });
  };
  return {
    count: count.data?.count ?? 0,
    busy,
    close: () => void run(() => close(ref)),
    unhide:
      supported && canUnhide
        ? (parentThreadId: ThreadId, taskId: NodeId) =>
            void run(async () => {
              const result = await unhideTask({
                environmentId,
                input: { threadId: parentThreadId, taskId },
              });
              if (result._tag === "Failure") {
                toastManager.add({ type: "error", title: m(msg("Could not unhide task.")) });
              }
            })
        : null,
  };
}
