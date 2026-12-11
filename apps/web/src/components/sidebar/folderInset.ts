/** One level of the tree: a child's title starts this far right of its parent's. */
export const CHILD_STEP_REM = 0.75;
const CHILD_LEVELS_DRAWN = 8;
// A top folder's name: past the row inset, chevron, icon and their gaps.
const TOP_FOLDER_NAME_REM = 3.125;
// A subfolder heading has no icon: its name follows its chevron and gap.
const CHEVRON_STEP_REM = 1.125;
// A project folder's name follows its favicon.
const PROJECT_NAME_REM = 2.25;

// Where the name of a folder at `level` starts (1 for a top folder).
const folderName = (level: number) => `${TOP_FOLDER_NAME_REM + CHEVRON_STEP_REM * (level - 1)}rem`;

/**
 * Start padding of a heading at `depth` (0 for a top folder, which keeps the row inset): its
 * chevron sits where its parent's name, and so its parent's sessions, start.
 */
export const folderInset = (depth: number): string | undefined =>
  depth >= 1 ? folderName(depth) : undefined;

const levels = (count: number) => Math.min(Math.max(count, 0), CHILD_LEVELS_DRAWN);

// Where a root session's title starts: under its folder's name. Depth 0 is a project folder.
const rootTitle = (depth: number) => (depth <= 0 ? `${PROJECT_NAME_REM}rem` : folderName(depth));

/** Start padding of a session row, up to its title: its folder's name, one step per parent. */
export const sessionRowInset = (depth: number, childLevel: number): string =>
  `calc(${rootTitle(depth - childLevel)} + ${levels(childLevel) * CHILD_STEP_REM}rem)`;

/**
 * Where a tree line runs in a session row: under the first letter of the title of the row's
 * ancestor at `level` (1 for its folder's root session).
 */
export const branchLineInset = (depth: number, childLevel: number, level: number): string =>
  `calc(${rootTitle(depth - childLevel)} + ${levels(level - 1) * CHILD_STEP_REM}rem + 3px)`;
