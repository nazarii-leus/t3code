// A subfolder heading's start padding per depth, in spacing units: its name sits one step right
// of its parent's (a top folder's name is at 58px). Narrower past five levels, so deep folders keep
// room for titles.
const FOLDER_STEPS = [0, 14, 19, 24, 29, 32, 35, 38, 41] as const;
const FOLDER_INSETS = [
  "",
  "ps-14",
  "ps-19",
  "ps-24",
  "ps-29",
  "ps-32",
  "ps-35",
  "ps-38",
  "ps-41",
] as const;
/** One level of the tree: a child's title starts this far right of its parent's. */
export const CHILD_STEP_REM = 1.25;
const CHILD_LEVELS_DRAWN = 8;
// A heading's name starts past its chevron and gap.
const NAME_AFTER_CHEVRON_REM = 1.375;
// A project folder's name follows its favicon at 2.25rem; its sessions start one step further.
const PROJECT_TITLE_REM = 2.25 + CHILD_STEP_REM;

const clampStep = (depth: number) => Math.min(Math.max(depth, 0), FOLDER_STEPS.length - 1);

/** Start padding of a heading at `depth` (0 for a top folder). */
export const folderInset = (depth: number): string => FOLDER_INSETS[clampStep(depth)] ?? "";

const levels = (count: number) => Math.min(Math.max(count, 0), CHILD_LEVELS_DRAWN);

// Where a root session's title starts: where the names of its folder's subfolders start, one step
// right of its folder's name. Depth 0 is a project folder.
const rootTitle = (depth: number) =>
  depth <= 0
    ? `${PROJECT_TITLE_REM}rem`
    : `var(--spacing) * ${FOLDER_STEPS[clampStep(depth)]} + ${NAME_AFTER_CHEVRON_REM}rem`;

/**
 * Start padding of a session row, up to its title: one step right of its folder's name, then one
 * more per parent above it in that folder.
 */
export const sessionRowInset = (depth: number, childLevel: number): string =>
  `calc(${rootTitle(depth - childLevel)} + ${levels(childLevel) * CHILD_STEP_REM}rem)`;

/**
 * Where a tree line runs in a session row: under the first letter of the title of the row's
 * ancestor at `level` (1 for its folder's root session).
 */
export const branchLineInset = (depth: number, childLevel: number, level: number): string =>
  `calc(${rootTitle(depth - childLevel)} + ${levels(level - 1) * CHILD_STEP_REM}rem + 3px)`;
