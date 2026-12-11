import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import type { SidebarRowBranch } from "../../sidebarUserFolders";
import { SidebarBranchLines } from "./SidebarBranchLines";
import { sessionRowInset } from "./folderInset";

/** A parent's finished tasks as one muted row, last in its list, that unfolds them below it. */
export function SidebarFinishedRow(props: {
  readonly rowId: string;
  readonly parentRowId: string;
  readonly count: number;
  readonly unfolded: boolean;
  readonly depth: number;
  readonly childLevel: number;
  readonly branch: SidebarRowBranch;
  /** Where a thread dropped on it is filed, as on the rows around it. */
  readonly dropTarget: string;
  readonly onToggle: (rowId: string) => void;
}) {
  const gt = useGT();
  return (
    <li
      data-sidebar-drop={props.dropTarget}
      className="relative list-none rounded-(--control-radius) in-data-folder-drag:hidden data-sidebar-drop-over:bg-sidebar-row-hover"
    >
      <SidebarBranchLines
        depth={props.depth}
        childLevel={props.childLevel}
        branch={props.branch}
        opensBelow={props.unfolded}
        lines="single"
      />
      <button
        type="button"
        data-sidebar-row={props.rowId}
        data-sidebar-parent={props.parentRowId}
        aria-expanded={props.unfolded}
        onClick={() => props.onToggle(props.rowId)}
        className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-2.5 text-left text-sm text-sidebar-muted-foreground outline-none select-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        style={{ paddingInlineStart: sessionRowInset(props.depth, props.childLevel) }}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", !props.unfolded && "-rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate">
          {gt`${plural(
            { count: props.count },
            {
              one: part`${{ count: props.count }} finished`,
              other: part`${{ count: props.count }} finished`,
            },
          )}`}
        </span>
      </button>
    </li>
  );
}
