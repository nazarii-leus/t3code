import type { SidebarRowBranch } from "../../sidebarUserFolders";
import { branchLineInset, CHILD_STEP_REM } from "./folderInset";

// The middle of the title's first line, from the row's top: one-line rows are 28px tall, two-line
// rows centre it in their 24px first line below 6px of padding.
const LINE_MIDDLE_PX = { single: 14, multiline: 18 } as const;
// Below the middle, the title's letters have ended.
const BELOW_TITLE_PX = 7;
// From a line to 3px short of the next level's title.
const STUB_WIDTH = `calc(${CHILD_STEP_REM}rem - 6px)`;

/**
 * A row's part of the session tree: the lines of the lists above it that run on past it, its own
 * branch (├ or └) up to its title, and, when its children are drawn below, the start of their line.
 * The lines are one opacity group, so they meet without doubling up where they cross.
 */
export function SidebarBranchLines(props: {
  readonly depth: number;
  readonly childLevel: number;
  readonly branch: SidebarRowBranch | null;
  readonly opensBelow: boolean;
  readonly lines: keyof typeof LINE_MIDDLE_PX;
}) {
  const middle = LINE_MIDDLE_PX[props.lines];
  const left = (level: number) => branchLineInset(props.depth, props.childLevel, level);
  const { branch } = props;
  return (
    <span
      aria-hidden
      data-testid="sidebar-branch-lines"
      className="pointer-events-none absolute inset-0 text-sidebar-foreground opacity-20"
    >
      {(branch?.through ?? [])
        .flatMap((runs, index) => (runs ? [index + 1] : []))
        .map((level) => (
          <span
            key={level}
            data-branch="through"
            className="absolute -top-px bottom-0 w-px bg-current"
            style={{ left: left(level) }}
          />
        ))}
      {branch === null ? null : branch.last ? (
        <span
          data-branch="corner"
          className="absolute -top-px rounded-es-sm border-s border-b border-current"
          style={{ left: left(props.childLevel), height: middle + 1, width: STUB_WIDTH }}
        />
      ) : (
        <>
          <span
            data-branch="trunk"
            className="absolute -top-px bottom-0 w-px bg-current"
            style={{ left: left(props.childLevel) }}
          />
          <span
            data-branch="stub"
            className="absolute h-px bg-current"
            style={{
              left: `calc(${left(props.childLevel)} + 1px)`,
              top: middle - 1,
              width: `calc(${STUB_WIDTH} - 1px)`,
            }}
          />
        </>
      )}
      {props.opensBelow ? (
        <span
          data-branch="opens"
          className="absolute bottom-0 w-px bg-current"
          style={{ left: left(props.childLevel + 1), top: middle + BELOW_TITLE_PX }}
        />
      ) : null}
    </span>
  );
}
