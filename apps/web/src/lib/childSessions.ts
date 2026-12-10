import {
  type EnvironmentThreadShell,
  threadRuntimeCanArchive,
} from "@t3tools/client-runtime/state/models";
import { subSessionParentOf } from "@t3tools/contracts";

/** A thread's child sessions; those still at work would not reach it with their answers once it is archived. */
export function childSessionsOf(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  shells: ReadonlyArray<EnvironmentThreadShell>,
): { readonly all: number; readonly working: number } {
  const children = shells.filter(
    (candidate) =>
      candidate.environmentId === thread.environmentId &&
      subSessionParentOf({ tags: candidate.source.tags, lineage: candidate.lineage }) === thread.id,
  );
  return {
    all: children.length,
    working: children.filter((child) => !threadRuntimeCanArchive(child.runtime)).length,
  };
}
