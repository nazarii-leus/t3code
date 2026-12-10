import type {
  ContextMenuSource,
  SidebarFolderIconName,
  SidebarFolderSort,
} from "@t3tools/contracts";
import {
  ArrowDownUpIcon,
  BookOpenIcon,
  BriefcaseIcon,
  BugIcon,
  Building2Icon,
  ChevronDownIcon,
  EllipsisIcon,
  FlagIcon,
  FolderIcon,
  InboxIcon,
  ListChecksIcon,
  type LucideIcon,
  RocketIcon,
  SquarePenIcon,
  StarIcon,
  UsersIcon,
  WrenchIcon,
} from "lucide-react";
import { T, useGT, Var } from "gt-react";
import {
  memo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarFolderCounts as Counts } from "../../sidebarUserFolders";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SidebarFolderCounts } from "./SidebarFolderCounts";
import { folderInset } from "./folderInset";

/** Icons a top folder can carry, by the name saved in the folder layout. */
export const SIDEBAR_FOLDER_ICONS: Readonly<Record<SidebarFolderIconName, LucideIcon>> = {
  folder: FolderIcon,
  users: UsersIcon,
  briefcase: BriefcaseIcon,
  building: Building2Icon,
  "list-checks": ListChecksIcon,
  inbox: InboxIcon,
  star: StarIcon,
  flag: FlagIcon,
  bug: BugIcon,
  wrench: WrenchIcon,
  rocket: RocketIcon,
  book: BookOpenIcon,
};

type FolderDropZone = "before" | "after" | "into";

const FOLDER_DRAG_DISTANCE = 4;

const swallowClick = (event: MouseEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

const dropRatio = (target: HTMLElement, clientY: number) => {
  const bounds = target.getBoundingClientRect();
  return (clientY - bounds.top) / bounds.height;
};

/** Top quarter places before, bottom quarter after, the middle nests; with no nesting, halves. */
function folderDropZone(target: HTMLElement, clientY: number, canNest: boolean): FolderDropZone {
  const ratio = dropRatio(target, clientY);
  if (!canNest) return ratio < 0.5 ? "before" : "after";
  if (ratio < 0.25) return "before";
  if (ratio > 0.75) return "after";
  return "into";
}

/** The label at the pointer during a folder drag: what the drop will do, or why it cannot. */
function createDragLabel(name: string) {
  const label = document.createElement("div");
  label.className =
    "pointer-events-none fixed z-50 flex max-w-64 flex-col rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md";
  const title = document.createElement("span");
  title.className = "truncate font-medium";
  title.textContent = name;
  const action = document.createElement("span");
  const note = document.createElement("span");
  note.className = "truncate text-muted-foreground";
  label.append(title, action, note);
  document.body.append(label);
  return {
    /** `why` says why the middle of the heading does not nest. */
    update(x: number, y: number, text: string, refused: boolean, why = "") {
      label.style.left = `${x + 14}px`;
      label.style.top = `${y + 14}px`;
      action.textContent = text;
      note.textContent = why;
      note.hidden = why === "";
      action.className = refused
        ? "truncate text-destructive-foreground"
        : "truncate text-muted-foreground";
      document.body.style.cursor = refused ? "not-allowed" : "grabbing";
    },
    remove() {
      label.remove();
      document.body.style.cursor = "";
    },
  };
}

export interface SidebarFolderNameEdit {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onCommit: () => void;
  readonly onCancel: () => void;
}

function FolderNameInput(props: SidebarFolderNameEdit & { label: string }) {
  // Enter and Escape blur the input as it unmounts; that blur must not commit again.
  const settledRef = useRef(false);
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      aria-label={props.label}
      value={props.value}
      dir="auto"
      maxLength={60}
      className="min-w-0 flex-1 rounded-sm bg-transparent text-sm font-medium text-sidebar-foreground outline-none ring-1 ring-ring"
      onChange={(event) => props.onChange(event.target.value)}
      onKeyDown={handleKeyDown}
      // As for a thread title, leaving the field keeps what was typed.
      onBlur={() => {
        if (!settledRef.current) props.onCommit();
      }}
    />
  );
}

/**
 * A folder or subfolder of the user's own. It reads like a project folder heading;
 * folded, it counts what its hidden threads need.
 */
export const SidebarUserFolderHeader = memo(function SidebarUserFolderHeader(props: {
  path: string;
  name: string;
  depth: number;
  icon: string | null;
  collapsed: boolean;
  counts: Counts;
  rowId: string;
  parentRowId: string | null;
  edit: SidebarFolderNameEdit | null;
  onToggle: (path: string) => void;
  onNewThread: ((path: string) => void) | null;
  onFolderDrop?: (from: string, to: string, zone: FolderDropZone) => boolean;
  onFolderDropPreview?: (
    from: string,
    to: string,
    zone: FolderDropZone,
  ) => { readonly ok: boolean; readonly label: string };
  /** The session order of a top folder, shown and changed on its open heading. */
  sort?: SidebarFolderSort;
  onSortMenu?: (
    path: string,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onContextMenu?: (
    path: string,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  /** `F2` renames, `Alt+Up` and `Alt+Down` move the folder among its siblings. */
  onFolderKey?: (path: string, action: "rename" | "move-up" | "move-down") => void;
  /** Where a dragged thread lands; a user folder files it there. */
  dropTarget?: string;
}) {
  const gt = useGT();
  const { path, name, collapsed } = props;
  // Pointer events, not native HTML drag: Electron on Wayland does not deliver a native drag reliably.
  const startFolderDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const onFolderDrop = props.onFolderDrop;
    if (!onFolderDrop || event.button !== 0 || event.pointerType === "touch") return;
    const source = event.currentTarget.closest<HTMLElement>("[data-user-folder]");
    const list = source?.parentElement ?? null;
    const start = { x: event.clientX, y: event.clientY };
    let dragging = false;
    let target: HTMLElement | null = null;
    let zone: FolderDropZone | null = null;
    let dragLabel: ReturnType<typeof createDragLabel> | null = null;
    const preview = (to: string, at: FolderDropZone) =>
      props.onFolderDropPreview?.(path, to, at) ?? { ok: true, label: "" };
    const setTarget = (next: HTMLElement | null, x: number, y: number) => {
      if (target !== null && target !== next) delete target.dataset.folderDropZone;
      target = next;
      zone = null;
      const to = next?.dataset.userFolder;
      if (next === null || to === undefined) {
        dragLabel?.update(x, y, "", false);
        return;
      }
      const into = preview(to, "into");
      const at = folderDropZone(next, y, into.ok);
      const result = preview(to, at);
      const ratio = dropRatio(next, y);
      const inMiddle = ratio >= 0.25 && ratio <= 0.75;
      dragLabel?.update(x, y, result.label, !result.ok, !into.ok && inMiddle ? into.label : "");
      if (result.ok) {
        zone = at;
        next.dataset.folderDropZone = at;
      } else {
        delete next.dataset.folderDropZone;
      }
    };
    const stop = () => {
      setTarget(null, 0, 0);
      dragLabel?.remove();
      dragLabel = null;
      if (source) delete source.dataset.folderDragging;
      if (list) delete list.dataset.folderDrag;
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", end, true);
      document.removeEventListener("pointercancel", stop, true);
      document.removeEventListener("keydown", escape, true);
    };
    const move = (moveEvent: PointerEvent) => {
      if (!dragging) {
        const distance = Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y);
        if (distance < FOLDER_DRAG_DISTANCE) return;
        dragging = true;
        if (source) source.dataset.folderDragging = "";
        // Thread rows hide, so every gap between headings is a place.
        if (list) list.dataset.folderDrag = "";
        dragLabel = createDragLabel(name);
      }
      const hit =
        document
          .elementFromPoint(moveEvent.clientX, moveEvent.clientY)
          ?.closest<HTMLElement>("[data-user-folder]") ?? null;
      setTarget(hit === source ? null : hit, moveEvent.clientX, moveEvent.clientY);
    };
    const end = () => {
      const dropTarget = target;
      const dropZone = zone;
      const wasDragging = dragging;
      stop();
      if (!wasDragging) return;
      // The release ends the drag; it must not also fold the heading under it.
      document.addEventListener("click", swallowClick, { capture: true, once: true });
      setTimeout(() => document.removeEventListener("click", swallowClick, { capture: true }), 0);
      const to = dropTarget?.dataset.userFolder;
      if (to !== undefined && dropZone !== null) onFolderDrop(path, to, dropZone);
    };
    const escape = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape") stop();
    };
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", end, true);
    document.addEventListener("pointercancel", stop, true);
    document.addEventListener("keydown", escape, true);
  };
  const Icon =
    props.depth === 0
      ? (SIDEBAR_FOLDER_ICONS[(props.icon ?? "folder") as SidebarFolderIconName] ?? FolderIcon)
      : null;
  const sortLabel =
    props.sort === undefined
      ? null
      : {
          state: gt`State`,
          activity: gt`Last activity`,
          created: gt`Created`,
          title: gt`Title`,
          manual: gt`My order`,
        }[props.sort];
  const showSort =
    props.depth === 0 && !collapsed && !props.edit && props.onSortMenu && sortLabel !== null;
  const content = (
    <>
      <ChevronDownIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
          collapsed && "-rotate-90",
        )}
      />
      {Icon ? <Icon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" /> : null}
      {props.edit ? (
        <FolderNameInput {...props.edit} label={gt`Folder name`} />
      ) : (
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm text-sidebar-foreground/90",
            props.depth === 0 && "font-medium",
          )}
        >
          {name}
        </span>
      )}
      <SidebarFolderCounts counts={props.counts} showClasses={collapsed} />
    </>
  );
  return (
    <li
      data-testid="sidebar-user-folder"
      data-sidebar-drop={props.edit ? undefined : (props.dropTarget ?? `folder:${path}`)}
      data-user-folder={props.edit || !props.onFolderDrop ? undefined : path}
      data-folder-path={props.edit ? undefined : path}
      className={cn(
        "group/user-folder relative flex list-none items-center gap-0.5 rounded-(--control-radius) select-none data-folder-dragging:opacity-50 data-sidebar-drop-over:bg-sidebar-row-hover data-[folder-drop-zone=before]:border-t-2 data-[folder-drop-zone=before]:border-ring data-[folder-drop-zone=after]:border-b-2 data-[folder-drop-zone=after]:border-ring data-[folder-drop-zone=into]:bg-sidebar-row-hover",
        props.depth === 0 && "mt-2 first:mt-0",
      )}
    >
      {props.edit ? (
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2.5 px-(--sidebar-row-content-inset)">
          {content}
        </div>
      ) : (
        <button
          type="button"
          onPointerDown={startFolderDrag}
          data-sidebar-row={props.rowId}
          data-sidebar-parent={props.parentRowId ?? undefined}
          aria-expanded={!collapsed}
          onClick={() => props.onToggle(path)}
          onKeyDown={(event) => {
            const action =
              event.key === "F2"
                ? "rename"
                : event.altKey && event.key === "ArrowUp"
                  ? "move-up"
                  : event.altKey && event.key === "ArrowDown"
                    ? "move-down"
                    : null;
            if (action === null || !props.onFolderKey) return;
            event.preventDefault();
            event.stopPropagation();
            props.onFolderKey(path, action);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            props.onContextMenu?.(
              path,
              { x: event.clientX, y: event.clientY },
              contextMenuSourceOf(event),
            );
          }}
          className={cn(
            "flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            folderInset(props.depth),
          )}
        >
          {content}
        </button>
      )}
      {showSort ? (
        <button
          type="button"
          data-sidebar-action-for={props.rowId}
          aria-label={gt`Order: ${{ order: sortLabel }}`}
          className="flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-sm px-1.5 text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={(event) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            props.onSortMenu?.(
              path,
              { x: bounds.left, y: bounds.bottom },
              contextMenuSourceOf(event),
            );
          }}
        >
          <ArrowDownUpIcon aria-hidden className="size-3" />
          {sortLabel}
        </button>
      ) : null}
      {props.onNewThread && !props.edit ? (
        <span
          className={cn(
            "flex shrink-0 items-center pe-1",
            !showSort &&
              "opacity-0 focus-within:opacity-100 group-hover/user-folder:opacity-100 pointer-coarse:opacity-100",
          )}
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  data-sidebar-action-for={props.rowId}
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`New thread in ${{ folder: path.replaceAll("/", " / ") }}`}
                  onClick={() => props.onNewThread?.(path)}
                />
              }
            >
              <SquarePenIcon aria-hidden />
            </TooltipTrigger>
            <TooltipPopup>
              <T>
                New thread in <Var>{path.replaceAll("/", " / ")}</Var>
              </T>
            </TooltipPopup>
          </Tooltip>
          {props.onContextMenu ? (
            <Button
              data-sidebar-action-for={props.rowId}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Actions for ${{ folder: name }}`}
              onClick={(event) => {
                const bounds = event.currentTarget.getBoundingClientRect();
                props.onContextMenu?.(
                  path,
                  { x: bounds.left, y: bounds.bottom },
                  contextMenuSourceOf(event),
                );
              }}
            >
              <EllipsisIcon aria-hidden />
            </Button>
          ) : null}
        </span>
      ) : null}
    </li>
  );
});
