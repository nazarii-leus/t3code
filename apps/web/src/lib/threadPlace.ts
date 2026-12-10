import {
  sidebarFolderContexts,
  sidebarFolderProjectSource,
  type SidebarFolderEntry,
  subSessionParentOf,
} from "@t3tools/contracts";

type PlaceThread = {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly lineage: { readonly relationshipToParent: string | null };
  readonly pendingRuntimeRequest?: { readonly kind: string } | null | undefined;
};

/** Where a session is, as its place note tells it: what the chat header's Place shows. */
export interface ThreadPlace {
  readonly folder: string | null;
  readonly project: { readonly title: string; readonly root: string | null } | null;
  /** Where the project comes from: the folder (naming which), chosen for the thread, or none. */
  readonly projectSource:
    | { readonly kind: "folder"; readonly from: string }
    | { readonly kind: "chosen"; readonly folderProject: string }
    | { readonly kind: "own" };
  readonly parent: { readonly id: string; readonly title: string } | null;
  readonly children: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly waits: boolean;
  }>;
  readonly contexts: ReadonlyArray<{
    readonly path: string;
    readonly text: string;
    readonly by: string | null;
  }>;
}

export function describeThreadPlace(input: {
  readonly thread: PlaceThread;
  /** Its folder: its own, else its parent's. */
  readonly folder: string | null;
  readonly layout: ReadonlyArray<SidebarFolderEntry>;
  readonly projects: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly workspaceRoot?: string | null | undefined;
  }>;
  /** The threads of the thread's machine. */
  readonly threads: ReadonlyArray<PlaceThread>;
}): ThreadPlace {
  const { thread, folder } = input;
  const titleOf = (projectId: string) =>
    input.projects.find((project) => project.id === projectId)?.title ?? projectId;
  const own = input.projects.find((project) => project.id === thread.projectId);
  const source = folder === null ? null : sidebarFolderProjectSource(input.layout, folder);
  const parentId = subSessionParentOf(thread);
  const parent = parentId === null ? undefined : input.threads.find((item) => item.id === parentId);
  return {
    folder,
    project: own === undefined ? null : { title: own.title, root: own.workspaceRoot ?? null },
    projectSource:
      source === null
        ? { kind: "own" }
        : source.project === thread.projectId
          ? { kind: "folder", from: source.from }
          : { kind: "chosen", folderProject: titleOf(source.project) },
    parent: parent === undefined ? null : { id: parent.id, title: parent.title },
    children: input.threads
      .filter((item) => subSessionParentOf(item) === thread.id)
      .map((item) => ({
        id: item.id,
        title: item.title,
        waits:
          item.pendingRuntimeRequest != null && item.pendingRuntimeRequest.kind !== "auth_refresh",
      })),
    contexts: folder === null ? [] : sidebarFolderContexts(input.layout, folder),
  };
}
