import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  sidebarFolderProject,
  threadFolderOf,
  threadFolderTag,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ScopedProjectRef,
  type SidebarFolderEntry,
} from "@t3tools/contracts";
import type { ComposerThreadDraftState, DraftThreadEnvMode } from "../composerDraftStore";

type ComposerModelSelectionState = Pick<
  ComposerThreadDraftState,
  "activeProvider" | "modelSelectionByProvider" | "modelSelectionExplicit"
>;

interface ThreadContextLike {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}

export interface ActiveThreadLike extends ThreadContextLike {
  source?: {
    readonly id?: string;
    readonly tags?: ReadonlyArray<string> | undefined;
    readonly lineage?: {
      readonly relationshipToParent: string | null;
      readonly parentThreadId: string | null;
    };
  };
}

interface DraftThreadLike extends ThreadContextLike {
  readonly tags?: ReadonlyArray<string> | undefined;
}

interface NewThreadHandler {
  (
    projectRef: ScopedProjectRef,
    options?: {
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
      tags?: ReadonlyArray<string>;
    },
  ): Promise<unknown>;
}

export interface ChatThreadActionContext {
  readonly activeDraftThread: DraftThreadLike | null;
  readonly activeThread: ActiveThreadLike | undefined;
  readonly defaultProjectRef: ScopedProjectRef | null;
  readonly handleNewThread: NewThreadHandler;
  /** The folder a chat is in: its own, else that of the chat it is drawn under. */
  readonly threadFolder: (thread: ActiveThreadLike) => string | null;
  /** The project a sidebar folder names for new chats, or null. */
  readonly folderProjectRef: (path: string) => ScopedProjectRef | null;
  /** Opens the project picker for a chat born with these tags. */
  readonly pickProject: (tags: ReadonlyArray<string>) => void;
}

export function resolveNewDraftStartFromOrigin(input: {
  envMode: DraftThreadEnvMode;
  newWorktreesStartFromOrigin: boolean;
}): boolean {
  return input.envMode === "worktree" && input.newWorktreesStartFromOrigin;
}

export function resolveNewThreadModelSelectionOverride(input: {
  readonly projectDefaultSelection: ModelSelection | null;
  readonly carrySelection: ModelSelection | null;
  readonly carrySourceDraftId: string | null;
  readonly destinationDraftId: string;
}): ModelSelection | null {
  return (
    input.projectDefaultSelection ??
    (input.carrySourceDraftId === input.destinationDraftId ? null : input.carrySelection)
  );
}

export function hasExplicitComposerModelSelection(
  draft: ComposerModelSelectionState | null | undefined,
): boolean {
  const activeProvider = draft?.activeProvider;
  return (
    draft?.modelSelectionExplicit === true &&
    activeProvider !== null &&
    activeProvider !== undefined &&
    draft.modelSelectionByProvider[activeProvider] !== undefined
  );
}

export function threadHasStarted(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "itemCount" | "runtime"> | null | undefined,
): boolean {
  return Boolean(thread && (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime));
}

/**
 * A draft is seeded from sticky state, project defaults, prompt links, or a carried selection.
 * That seed is what an unstarted thread sends; once the thread has started, its own selection
 * wins unless the user picked a model or traits for it.
 */
export function draftModelSelectionApplies(
  draft: Pick<ComposerThreadDraftState, "modelSelectionExplicit"> | null | undefined,
  threadStarted: boolean,
): boolean {
  return !threadStarted || draft?.modelSelectionExplicit === true;
}

export function resolveThreadActionProjectRef(
  context: Omit<ChatThreadActionContext, "folderProjectRef" | "pickProject" | "threadFolder">,
): ScopedProjectRef | null {
  if (context.activeThread) {
    return scopeProjectRef(context.activeThread.environmentId, context.activeThread.projectId);
  }
  if (context.activeDraftThread) {
    return scopeProjectRef(
      context.activeDraftThread.environmentId,
      context.activeDraftThread.projectId,
    );
  }
  return context.defaultProjectRef;
}

/** The project a new chat in sidebar folder `path` starts in: the folder's, else the nearest above. */
export function resolveFolderProjectRef(
  input: {
    readonly layout: ReadonlyArray<SidebarFolderEntry>;
    readonly primaryEnvironmentId: EnvironmentId | null;
    readonly projects: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: ProjectId;
      readonly archivedAt?: string | null | undefined;
    }>;
  },
  path: string,
): ScopedProjectRef | null {
  // Folder projects are saved with the layout on the primary, so they name its projects.
  const projectId = sidebarFolderProject(input.layout, path);
  const project = input.projects.find(
    (candidate) =>
      candidate.environmentId === input.primaryEnvironmentId &&
      candidate.id === projectId &&
      candidate.archivedAt == null,
  );
  return project ? scopeProjectRef(project.environmentId, project.id) : null;
}

/** Starts a chat in a folder, in the folder's project; a folder that names none asks for one. */
export function startNewThreadInFolder(
  path: string,
  context: Pick<ChatThreadActionContext, "folderProjectRef" | "handleNewThread" | "pickProject">,
): Promise<unknown> {
  const tags = [threadFolderTag(path)];
  const projectRef = context.folderProjectRef(path);
  if (projectRef !== null) return context.handleNewThread(projectRef, { tags });
  context.pickProject(tags);
  return Promise.resolve();
}

/** The folder of the chat on screen, where a chat started from it goes. */
export const contextThreadFolder = (
  context: Pick<ChatThreadActionContext, "activeThread" | "activeDraftThread" | "threadFolder">,
): string | null =>
  context.activeThread
    ? context.threadFolder(context.activeThread)
    : (threadFolderOf(context.activeDraftThread?.tags)?.path ?? null);

/**
 * Starts a chat "from here": in the open chat's folder, in that folder's project, else the open
 * chat's own; the same rule `resolveThreadPlacement` gives agents. Someone picks only with neither.
 */
export async function startNewThreadFromContext(
  context: ChatThreadActionContext,
): Promise<boolean> {
  const folder = contextThreadFolder(context);
  const projectRef =
    (folder === null ? null : context.folderProjectRef(folder)) ??
    resolveThreadActionProjectRef(context);
  if (folder === null) {
    if (projectRef === null) return false;
    await context.handleNewThread(projectRef);
    return true;
  }
  const tags = [threadFolderTag(folder)];
  if (projectRef === null) context.pickProject(tags);
  else await context.handleNewThread(projectRef, { tags });
  return true;
}
