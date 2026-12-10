import {
  knownThreadFolders,
  sidebarFolderProjectSource,
  threadParentTagOf,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { FolderIcon } from "lucide-react";
import { useGT } from "gt-react";

import type { DraftId } from "~/composerDraftStore";
import { useComposerDraftStore } from "~/composerDraftStore";
import { usePrimarySettings } from "~/hooks/useSettings";
import { resolveFolderProjectRef } from "~/lib/chatThreadActions";
import { setDraftFolder } from "~/lib/moveDraftToProject";
import { useDraftFolder } from "~/lib/threadFolderState";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";

/**
 * Where the draft will be filed and where its project comes from, before the first message.
 * Changing the folder takes that folder's project when it names an open one, unless the user
 * chose another project than their last folder's.
 */
export function DraftFolderLine(props: {
  readonly draftId: DraftId;
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly onFolderProject: (projectRef: ScopedProjectRef) => void;
}) {
  const gt = useGT();
  const tags = useComposerDraftStore((store) => store.getDraftSession(props.draftId)?.tags);
  const layout = usePrimarySettings((settings) => settings.sidebarFolders) ?? [];
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  const known = knownThreadFolders(
    shells.flatMap((shell) => (shell.environmentId === primaryEnvironmentId ? [shell.source] : [])),
    layout,
  ).sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }));
  const folder = useDraftFolder(tags);
  const parentId = threadParentTagOf(tags);
  // Nothing to say without folders, unless the draft is someone's child session.
  if (folder === null && known.length === 0 && parentId === null) return null;

  const source = folder === null ? null : sidebarFolderProjectSource(layout, folder);
  const folderProjectRef =
    folder === null
      ? null
      : resolveFolderProjectRef({ layout, primaryEnvironmentId, projects }, folder);
  const label = (path: string) => path.replaceAll("/", " / ");
  const isActiveProject = (ref: ScopedProjectRef) =>
    ref.projectId === props.activeProjectRef?.projectId &&
    ref.environmentId === props.activeProjectRef.environmentId;
  const chosen = folderProjectRef !== null && !isActiveProject(folderProjectRef);
  const activeTitle =
    projects.find(
      (project) =>
        project.id === props.activeProjectRef?.projectId &&
        project.environmentId === props.activeProjectRef.environmentId,
    )?.title ?? null;
  const projectNote =
    source === null
      ? null
      : folderProjectRef === null
        ? gt`the folder's project is archived`
        : chosen || activeTitle === null
          ? gt`project chosen here`
          : gt`project ${{ project: activeTitle }}, from ${{ folder: label(source.from) }}`;
  const parentTitle =
    parentId === null
      ? null
      : (shells.find(
          (shell) => shell.environmentId === primaryEnvironmentId && shell.id === parentId,
        )?.title ?? null);
  // A child session without a folder is where its parent is, so it only goes from folder to folder.
  const canLeaveFolders = folder === null || parentId === null;
  const choose = (path: string | null) => {
    setDraftFolder(props.draftId, path);
    const target =
      path === null
        ? null
        : resolveFolderProjectRef({ layout, primaryEnvironmentId, projects }, path);
    if (target !== null && !chosen && !isActiveProject(target)) props.onFolderProject(target);
  };

  return (
    <p className="mt-2 flex max-w-full items-center justify-center gap-1.5 text-muted-foreground text-sm">
      <FolderIcon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 truncate">
        {parentTitle === null ? null : `${gt`Child session of "${{ title: parentTitle }}"`} · `}
        {folder === null ? gt`No folder` : gt`In ${{ folder: label(folder) }}`}
        {projectNote === null ? null : ` · ${projectNote}`}
      </span>
      <Menu>
        <MenuTrigger
          render={<InlineButton tone="picker" />}
          aria-label={gt`Change folder`}
          className="pointer-events-auto"
        >
          {gt`Change`}
        </MenuTrigger>
        <MenuPopup align="center">
          {canLeaveFolders ? (
            <MenuItem onClick={() => choose(null)}>
              <MenuItemLabel>{gt`No folder`}</MenuItemLabel>
            </MenuItem>
          ) : null}
          {known.map((path) => (
            <MenuItem key={path} onClick={() => choose(path)}>
              <MenuItemLabel>{label(path)}</MenuItemLabel>
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </p>
  );
}
