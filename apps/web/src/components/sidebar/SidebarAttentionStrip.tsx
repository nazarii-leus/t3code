import { msg, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import type { SidebarAttentionClass, SidebarFolderCounts } from "../../sidebarUserFolders";
import { SidebarStateMark } from "./SidebarStateMark";

export type SidebarAttentionFilterClass = Extract<
  SidebarAttentionClass,
  "needsYou" | "failed" | "done" | "working"
>;

const COUNTERS = [
  { cls: "needsYou", name: msg("Needs you") },
  { cls: "failed", name: msg("Failed") },
  { cls: "done", name: msg("Unread") },
  { cls: "working", name: msg("Running") },
] as const;

/** The name a counter's filter is shown with. */
export const SIDEBAR_ATTENTION_FILTER_NAMES = Object.fromEntries(
  COUNTERS.map((counter) => [counter.cls, counter.name]),
) as Record<SidebarAttentionFilterClass, (typeof COUNTERS)[number]["name"]>;

/**
 * Four counters under the search field, each a filter: a click shows the same tree with only
 * that class, and a thread the user just answered stays until the filter ends.
 */
export function SidebarAttentionStrip(props: {
  counts: SidebarFolderCounts;
  active: SidebarAttentionFilterClass | null;
  onSelect: (cls: SidebarAttentionFilterClass) => void;
}) {
  const m = useMessages();
  // A counter at zero says nothing, so only those with threads show, and the one filtering.
  const shown = COUNTERS.filter(
    (counter) => props.counts[counter.cls] > 0 || props.active === counter.cls,
  );
  if (shown.length === 0) return null;
  return (
    <div
      data-testid="sidebar-attention-strip"
      data-sidebar-attention-strip
      className="@container flex items-center gap-1 px-(--sidebar-row-content-inset) pt-1"
    >
      {shown.map((counter) => {
        const count = props.counts[counter.cls];
        return (
          <button
            key={counter.cls}
            type="button"
            aria-pressed={props.active === counter.cls}
            disabled={count === 0 && props.active !== counter.cls}
            onClick={() => props.onSelect(counter.cls)}
            className={cn(
              "flex h-6 items-center gap-1.5 rounded-(--control-radius) px-1.5 text-xs tabular-nums text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40 disabled:hover:bg-transparent",
              counter.cls === "needsYou" && count > 0 && "bg-warning/12 text-sidebar-foreground",
              props.active === counter.cls && "bg-sidebar-row-hover text-sidebar-foreground",
            )}
          >
            <SidebarStateMark cls={counter.cls} />
            <span className="sr-only @[22rem]:not-sr-only">{m(counter.name)}</span>
            <span>{count}</span>
          </button>
        );
      })}
    </div>
  );
}
