import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { threadFolderOf, withThreadFolderTag } from "@t3tools/contracts";

import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content or active dictation to `project`. For an empty draft with
 * no active dictation, the caller should open the project's own draft to avoid replacing it
 * and stranding browser tabs on it.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (!composerDraftHasUserContent(store.getComposerDraft(draftId)) &&
      !hasActiveVoiceInput(composerTargetKey(draftId)))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  carryFanoutSelections(session, project.environmentId);
  store.setLogicalProjectDraftThreadId(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
    projectRef,
    draftId,
  );
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}

/** What the new draft opened for another project keeps from an empty one: its group and folder. */
export function keptOnProjectChange(
  session: Pick<DraftSessionState, "group" | "tags"> | null | undefined,
): Pick<DraftSessionState, "group" | "tags"> | undefined {
  if (!session?.group && !session?.tags?.length) return undefined;
  return {
    ...(session.group ? { group: session.group } : {}),
    ...(session.tags?.length ? { tags: session.tags } : {}),
  };
}

/** Files the draft in sidebar folder `path` (null: none), keeping its project and parent tag. */
export function setDraftFolder(draftId: DraftId, path: string | null): void {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (session === null || session.promotedTo != null) return;
  store.setLogicalProjectDraftThreadId(
    session.logicalProjectKey,
    scopeProjectRef(session.environmentId, session.projectId),
    draftId,
    { tags: withThreadFolderTag(session.tags ?? [], path) },
  );
}

/** Moves the unsent drafts along when a folder is renamed or removed; undefined leaves one alone. */
export function retagDraftFolders(map: (path: string) => string | null | undefined): void {
  const drafts = useComposerDraftStore.getState().draftThreadsByThreadKey;
  for (const [draftId, session] of Object.entries(drafts)) {
    const folder = threadFolderOf(session.tags)?.path;
    const next = folder === undefined ? undefined : map(folder);
    if (next !== undefined && next !== folder) setDraftFolder(draftId as DraftId, next);
  }
}

/**
 * The folder a draft will be filed in: its own while the sidebar has it, else the nearest folder
 * above it that is left, as an agent or another device can rename or remove it under a draft.
 */
export function draftFolderNow(
  tags: ReadonlyArray<string> | undefined,
  known: ReadonlyArray<string>,
): string | null {
  let path = threadFolderOf(tags)?.path ?? null;
  const exists = (folder: string) =>
    known.some((candidate) => candidate === folder || candidate.startsWith(`${folder}/`));
  while (path !== null && !exists(path)) {
    path = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
  }
  return path;
}
