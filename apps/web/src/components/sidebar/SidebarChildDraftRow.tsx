import { useGT } from "gt-react";
import type { MouseEvent as ReactMouseEvent } from "react";

import type { DraftId } from "~/composerDraftStore";
import type { ContextMenuSource } from "@t3tools/contracts";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { cn } from "~/lib/utils";
import type { SidebarRowBranch } from "../../sidebarUserFolders";
import { SidebarBranchLines } from "./SidebarBranchLines";
import { sessionRowInset } from "./folderInset";
import { SidebarStateMark } from "./SidebarStateMark";

/**
 * A child session not sent yet, drawn under its parent like the child it becomes, so starting
 * one shows where it goes at once.
 */
export function SidebarChildDraftRow(props: {
  readonly draftId: DraftId;
  readonly depth: number;
  readonly childLevel: number;
  readonly parentRowId: string;
  readonly branch: SidebarRowBranch;
  readonly active: boolean;
  readonly onNavigate: (draftId: DraftId) => void;
  readonly onContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const openMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    props.onContextMenu(
      props.draftId,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  };
  return (
    <li className="relative list-none" data-testid="sidebar-child-draft-row">
      <SidebarBranchLines
        depth={props.depth}
        childLevel={props.childLevel}
        branch={props.branch}
        opensBelow={false}
        lines="single"
      />
      <div
        role="button"
        tabIndex={0}
        data-sidebar-parent={props.parentRowId}
        aria-current={props.active ? "page" : undefined}
        onClick={() => props.onNavigate(props.draftId)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          props.onNavigate(props.draftId);
        }}
        onContextMenu={openMenu}
        className={cn(
          "flex h-7 cursor-pointer items-center gap-2 rounded-(--control-radius) px-2.5 text-sm outline-none select-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.active && "bg-sidebar-row-active",
        )}
        style={{ paddingInlineStart: sessionRowInset(props.depth, props.childLevel) }}
      >
        <span className="flex size-3 shrink-0 items-center justify-center">
          <SidebarStateMark cls="idle" />
        </span>
        <span className="min-w-0 flex-1 truncate text-sidebar-muted-foreground italic">
          {gt`New child session`}
        </span>
      </div>
    </li>
  );
}
