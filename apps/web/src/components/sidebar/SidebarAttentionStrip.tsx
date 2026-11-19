import { msg, useGT, useMessages } from "gt-react";
import { ChevronsDownUpIcon, ChevronsUpDownIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import type { SidebarAttentionClass, SidebarFolderCounts } from "../../sidebarUserFolders";
import { Button } from "../ui/button";

export type SidebarAttentionFilterClass = Extract<
  SidebarAttentionClass,
  "needsYou" | "failed" | "done" | "working"
>;

const COUNTERS = [
  { cls: "needsYou", dot: "bg-warning", name: msg("Needs you") },
  { cls: "failed", dot: "bg-error", name: msg("Failed") },
  { cls: "done", dot: "bg-success", name: msg("Unread") },
  { cls: "working", dot: "bg-info", name: msg("Running") },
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
  allFolded: boolean;
  onSelect: (cls: SidebarAttentionFilterClass) => void;
  onToggleFoldAll: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div
      data-testid="sidebar-attention-strip"
      data-sidebar-attention-strip
      className="@container flex items-center gap-1 px-(--sidebar-row-content-inset) pt-1"
    >
      {COUNTERS.map((counter) => {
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
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", counter.dot)} />
            <span className="sr-only @[22rem]:not-sr-only">{m(counter.name)}</span>
            <span>{count}</span>
          </button>
        );
      })}
      <span className="ml-auto">
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={props.allFolded ? gt("Unfold all folders") : gt("Fold all folders")}
          onClick={props.onToggleFoldAll}
        >
          {props.allFolded ? (
            <ChevronsUpDownIcon aria-hidden />
          ) : (
            <ChevronsDownUpIcon aria-hidden />
          )}
        </Button>
      </span>
    </div>
  );
}
