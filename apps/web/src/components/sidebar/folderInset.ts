// Narrower steps past five levels, so a long chain of child sessions keeps some room for titles.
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

/** Start padding of a row in a folder tree: a title lines up with the name of the folder above. */
export const folderInset = (depth: number): string =>
  FOLDER_INSETS[Math.min(Math.max(depth, 0), FOLDER_INSETS.length - 1)] ?? "";
