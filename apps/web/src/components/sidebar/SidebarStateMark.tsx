import {
  CircleDashedIcon,
  CircleDotDashedIcon,
  CircleIcon,
  DiamondIcon,
  TriangleIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import type { SidebarAttentionClass } from "../../sidebarUserFolders";

/**
 * One mark per state, the same on rows, folded headings and the counters. Solid marks are the
 * user's move, hollow ones the agent's; shapes differ too, so no state depends on colour alone.
 */
export function SidebarStateMark(props: {
  cls: SidebarAttentionClass;
  className?: string | undefined;
}) {
  switch (props.cls) {
    case "needsYou":
      return (
        <DiamondIcon
          aria-hidden
          className={cn("size-2.5 shrink-0 fill-warning text-warning", props.className)}
        />
      );
    case "failed":
      return (
        <TriangleIcon
          aria-hidden
          className={cn("size-2.5 shrink-0 fill-error text-error", props.className)}
        />
      );
    case "done":
      return (
        <CircleIcon
          aria-hidden
          className={cn("size-2 shrink-0 fill-success text-success", props.className)}
        />
      );
    case "working":
      return (
        <CircleDashedIcon
          aria-hidden
          className={cn("size-3 shrink-0 text-info-foreground", props.className)}
        />
      );
    case "waiting":
      return (
        <CircleDotDashedIcon
          aria-hidden
          className={cn("size-3 shrink-0 text-muted-foreground", props.className)}
        />
      );
    // Nothing going on: a faint ring, so every row starts with its mark.
    case "idle":
      return (
        <CircleIcon
          aria-hidden
          className={cn("size-2 shrink-0 text-sidebar-muted-foreground/50", props.className)}
        />
      );
  }
}
