// Folder levels in spacing units; narrower past five levels, so deep folders keep room for titles.
const FOLDER_STEPS = [0, 9, 14, 19, 24, 29, 32, 35, 38, 41] as const;
const FOLDER_INSETS = [
  "",
  "ps-9",
  "ps-14",
  "ps-19",
  "ps-24",
  "ps-29",
  "ps-32",
  "ps-35",
  "ps-38",
  "ps-41",
] as const;
const CHILD_STEP_REM = 0.875;
const CHILD_LEVELS_DRAWN = 8;
// A heading's name starts past its chevron and gap; a top folder's also past its icon and gap.
const NAME_AFTER_CHEVRON_REM = 1.375;
const TOP_FOLDER_NAME_REM = 3.625;

const clampStep = (depth: number) => Math.min(Math.max(depth, 0), FOLDER_STEPS.length - 1);

/** Start padding of a heading or row in a folder tree: it lines up with the folder name above. */
export const folderInset = (depth: number): string => FOLDER_INSETS[clampStep(depth)] ?? "";

const levels = (count: number) => Math.min(Math.max(count, 0), CHILD_LEVELS_DRAWN);

// Where a root session's title starts: under the name of the folder it is in.
const rootTitle = (depth: number) =>
  depth <= 1
    ? `${TOP_FOLDER_NAME_REM}rem`
    : `var(--spacing) * ${FOLDER_STEPS[clampStep(depth - 1)]} + ${NAME_AFTER_CHEVRON_REM}rem`;

/**
 * Start padding of a session row, up to its title: under its folder's name, then one short step
 * per parent above it in that folder, as Claude Desktop nests its sessions.
 */
export const sessionRowInset = (depth: number, childLevel: number): string =>
  `calc(${rootTitle(depth - childLevel)} + ${levels(childLevel) * CHILD_STEP_REM}rem)`;

/**
 * Where a tree line runs in a session row: under the first letter of the title of the row's
 * ancestor at `level` (1 for its folder's root session).
 */
export const branchLineInset = (depth: number, childLevel: number, level: number): string =>
  `calc(${rootTitle(depth - childLevel)} + ${levels(level - 1) * CHILD_STEP_REM}rem + 3px)`;
