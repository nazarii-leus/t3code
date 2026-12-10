import { msg, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import type { SidebarFolderCounts as Counts } from "../../sidebarUserFolders";
import { SidebarStateMark } from "./SidebarStateMark";

const URGENT_MARKS = [
  { key: "needsYou", label: (count: number) => msg`${{ count }} need you` },
  { key: "failed", label: (count: number) => msg`${{ count }} failed` },
] as const;

/** A folded folder shows one mark when something inside needs the user, the most urgent. */
export function SidebarFolderCounts(props: { counts: Counts; className?: string }) {
  const m = useMessages();
  const urgent = URGENT_MARKS.find((mark) => props.counts[mark.key] > 0);
  if (urgent === undefined) return null;
  return (
    <span
      data-testid="sidebar-folder-mark"
      className={cn("flex size-3 shrink-0 items-center justify-center", props.className)}
    >
      <SidebarStateMark cls={urgent.key} />
      <span className="sr-only">{m(urgent.label(props.counts[urgent.key]))}</span>
    </span>
  );
}
