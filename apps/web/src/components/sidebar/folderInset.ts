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
const CHILD_STEP_REM = 0.75;
const CHILD_LEVELS_DRAWN = 8;

const clampStep = (depth: number) => Math.min(Math.max(depth, 0), FOLDER_STEPS.length - 1);

/** Start padding of a heading or row in a folder tree: it lines up with the folder name above. */
export const folderInset = (depth: number): string => FOLDER_INSETS[clampStep(depth)] ?? "";

/**
 * Start padding of a session row: its folder's step, then one short step per parent above it in
 * that folder, as Claude Desktop nests its sessions.
 */
export const sessionRowInset = (depth: number, childLevel: number): string =>
  `calc(var(--spacing) * ${FOLDER_STEPS[clampStep(depth - childLevel)]} + ${
    Math.min(Math.max(childLevel, 0), CHILD_LEVELS_DRAWN) * CHILD_STEP_REM
  }rem)`;

/**
 * Where a tree line runs in a session row: under the state mark of the row's ancestor at `level`
 * (1 for its folder's root session), the mark's centre as near as a 1px line can be.
 */
export const branchLineInset = (depth: number, childLevel: number, level: number): string =>
  `calc(var(--spacing) * ${FOLDER_STEPS[clampStep(depth - childLevel)]} + ${
    Math.min(Math.max(level - 1, 0), CHILD_LEVELS_DRAWN) * CHILD_STEP_REM
  }rem + 5px)`;
