import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FolderIcon } from "lucide-react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { describeThreadPlace, type ThreadPlace } from "~/lib/threadPlace";
import { listedThreadFolder } from "~/lib/threadFolderState";
import { useProjects, useQuietThreadShell, useThreadShells } from "~/state/entities";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

const label = (path: string) => path.replaceAll("/", " / ");

/** What the Place popover shows: what the session is told about where it is. */
export function ThreadPlaceDetails(props: {
  readonly place: ThreadPlace;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const { place } = props;
  const link = (thread: { readonly id: string; readonly title: string }) => (
    <button
      type="button"
      className="cursor-pointer underline-offset-2 hover:underline"
      onClick={() => props.onOpenThread(thread.id as ThreadId)}
    >
      {thread.title}
    </button>
  );
  return (
    <div className="flex max-w-sm flex-col gap-2 text-sm">
      <p className="text-muted-foreground text-xs">
        <T>What this session is told about its place, and told again when it changes.</T>
      </p>
      <p>
        <span className="font-medium">{gt`Folder`}: </span>
        {place.folder === null ? gt`none` : label(place.folder)}
      </p>
      <p>
        <span className="font-medium">{gt`Project`}: </span>
        {place.project?.title ?? gt`unknown`}
        {place.projectSource.kind === "folder"
          ? ` · ${gt`from ${{ folder: label(place.projectSource.from) }}`}`
          : place.projectSource.kind === "chosen"
            ? ` · ${gt`chosen for this session; the folder's is ${{ project: place.projectSource.folderProject }}`}`
            : ""}
      </p>
      {place.parent === null ? null : (
        <p>
          <span className="font-medium">{gt`Child session of`}: </span>
          {link(place.parent)}
        </p>
      )}
      {place.children.length === 0 ? null : (
        <div>
          <span className="font-medium">{gt`Child sessions`}: </span>
          {place.children.map((child, index) => (
            <span key={child.id}>
              {index === 0 ? "" : ", "}
              {link(child)}
              {child.waits ? ` (${gt`waits for you`})` : ""}
            </span>
          ))}
        </div>
      )}
      {place.contexts.length === 0 ? null : (
        <div className="flex flex-col gap-1">
          <span className="font-medium">{gt`Folder context, outer first`}</span>
          {place.contexts.map((context) => (
            <p key={context.path} className="text-muted-foreground">
              <span className="text-foreground">
                {label(context.path)}
                {context.by === null ? "" : ` (${gt`written by an agent`})`}:{" "}
              </span>
              {context.text}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

/** The session's folder in the chat header; it opens what the session knows of its place. */
export function ThreadPlaceCrumb(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const thread = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const layout = usePrimarySettings((settings) => settings.sidebarFolders) ?? [];
  const projects = useProjects();
  const shells = useThreadShells();
  if (thread === null) return null;
  const folder = listedThreadFolder(thread);
  // Without folders, a session's place is its project, which the header already shows.
  if (folder === null && layout.length === 0) return null;
  const place = describeThreadPlace({
    thread: { ...thread.source, title: thread.title, projectId: thread.projectId },
    folder,
    layout,
    projects: projects.filter((project) => project.environmentId === props.environmentId),
    threads: shells.flatMap((shell) =>
      shell.environmentId === props.environmentId && shell.archivedAt === null
        ? [{ ...shell.source, title: shell.title, projectId: shell.projectId }]
        : [],
    ),
  });
  return (
    <Popover>
      <PopoverTrigger
        aria-label={gt`Where this session is`}
        render={
          <button
            type="button"
            className="inline-flex min-w-0 max-w-48 cursor-pointer items-center gap-1 rounded-sm text-muted-foreground text-sm transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <FolderIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{folder === null ? gt`No folder` : label(folder)}</span>
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="start">
        <ThreadPlaceDetails place={place} onOpenThread={props.onOpenThread} />
      </PopoverPopup>
    </Popover>
  );
}
