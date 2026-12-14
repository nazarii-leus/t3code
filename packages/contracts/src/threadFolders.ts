import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

/**
 * Sidebar folders are thread tags, so they need no server state of their own:
 * `in:<Top>` or `in:<Top>/<Sub>` files a thread, `parent:<threadId>` lists a fresh
 * sub-session under the thread that started it.
 */
const THREAD_FOLDER_TAG_PREFIX = "in:";
const THREAD_PARENT_TAG_PREFIX = "parent:";
const THREAD_FOLDER_SEGMENT_MAX = 60;

/** How deep folders go: a customer's folder inside a top folder can have folders of its own. */
export const THREAD_FOLDER_MAX_DEPTH = 4;
/** A thread tag holds at most 128 characters, and the folder tag starts with `in:`. */
const THREAD_FOLDER_PATH_MAX = 125;

export interface ThreadFolderPath {
  readonly path: string;
  readonly top: string;
  /** Everything below the top folder, `B` or `B/C`; null for a top folder. */
  readonly sub: string | null;
}

const isValidSegment = (segment: string) =>
  segment.length > 0 && segment.length <= THREAD_FOLDER_SEGMENT_MAX && !/\p{Cc}/u.test(segment);

/** Null when empty, deeper than four levels, over a length limit, or with a control character. */
export function parseThreadFolderPath(input: string): ThreadFolderPath | null {
  const segments = input.split("/").map((segment) => segment.trim());
  if (segments.length > THREAD_FOLDER_MAX_DEPTH || !segments.every(isValidSegment)) return null;
  const path = segments.join("/");
  if (path.length > THREAD_FOLDER_PATH_MAX) return null;
  const [top, ...rest] = segments as [string, ...string[]];
  return { path, top, sub: rest.length === 0 ? null : rest.join("/") };
}

export const threadFolderTag = (path: string) => `${THREAD_FOLDER_TAG_PREFIX}${path}`;
export const threadParentTag = (threadId: string) => `${THREAD_PARENT_TAG_PREFIX}${threadId}`;

/** A move adds the new tag before removing the old one, so the last valid tag is the folder. */
export function threadFolderOf(tags: ReadonlyArray<string> | undefined): ThreadFolderPath | null {
  for (let index = (tags?.length ?? 0) - 1; index >= 0; index -= 1) {
    const tag = tags![index]!;
    if (!tag.startsWith(THREAD_FOLDER_TAG_PREFIX)) continue;
    const folder = parseThreadFolderPath(tag.slice(THREAD_FOLDER_TAG_PREFIX.length));
    if (folder !== null) return folder;
  }
  return null;
}

/** Marks a fork made independent: it is no longer drawn under the thread it came from. */
const THREAD_INDEPENDENT_TAG = `${THREAD_PARENT_TAG_PREFIX}none`;

/** The tags a fork inherits: all of its source's, except the mark that made the source independent. */
export function threadForkTags(tags: ReadonlyArray<string>): Array<string> {
  return tags.filter((tag) => tag !== THREAD_INDEPENDENT_TAG);
}

export function threadParentTagOf(tags: ReadonlyArray<string> | undefined): string | null {
  for (let index = (tags?.length ?? 0) - 1; index >= 0; index -= 1) {
    const tag = tags![index]!;
    if (tag === THREAD_INDEPENDENT_TAG) return null;
    if (tag.startsWith(THREAD_PARENT_TAG_PREFIX) && tag.length > THREAD_PARENT_TAG_PREFIX.length) {
      return tag.slice(THREAD_PARENT_TAG_PREFIX.length);
    }
  }
  return null;
}

/**
 * The thread a thread is drawn under: a fork's or delegated child's parent in its lineage, else a
 * sub-session's `parent:` tag; none for a fork made independent.
 */
export function threadDrawnParentOf(thread: {
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly lineage: {
    readonly relationshipToParent: string | null;
    readonly parentThreadId: string | null;
  };
}): string | null {
  if (thread.lineage.relationshipToParent === "subagent") return thread.lineage.parentThreadId;
  if (thread.tags?.includes(THREAD_INDEPENDENT_TAG)) return null;
  return thread.lineage.relationshipToParent === "fork"
    ? thread.lineage.parentThreadId
    : threadParentTagOf(thread.tags);
}

/**
 * The thread a sub-session belongs to, whose messages it answers; null for any other thread. A
 * fork or delegated task of a sub-session copies its tags, and is no sub-session itself.
 */
export function subSessionParentOf(thread: {
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly lineage: { readonly relationshipToParent: string | null };
}): string | null {
  return thread.lineage.relationshipToParent === "fork" ||
    thread.lineage.relationshipToParent === "subagent"
    ? null
    : threadParentTagOf(thread.tags);
}

/** The thread whose messages are part of this thread's task: a sub-session's or a delegated task's parent. */
export function taskParentOf(thread: Parameters<typeof threadDrawnParentOf>[0]): string | null {
  return thread.lineage.relationshipToParent === "subagent"
    ? thread.lineage.parentThreadId
    : subSessionParentOf(thread);
}

type FiledThread = Parameters<typeof threadDrawnParentOf>[0] & { readonly id: string };

/**
 * The folder a thread is in: its own, else that of the thread it is drawn under, so a child with
 * no folder of its own is where its parent is. A delegated task is always where its parent is,
 * whatever tags it copied. `find` gives the listed threads (not archived).
 */
export function effectiveThreadFolder(
  thread: FiledThread,
  find: (id: string) => FiledThread | null | undefined,
): string | null {
  const seen = new Set<string>();
  let current: FiledThread | null | undefined = thread;
  while (current != null && !seen.has(current.id)) {
    seen.add(current.id);
    const own = threadFolderOf(current.tags);
    const parentId = threadDrawnParentOf(current);
    const parent: FiledThread | null | undefined = parentId === null ? null : find(parentId);
    const follows = own === null || current.lineage.relationshipToParent === "subagent";
    if (!follows || parent == null) return own?.path ?? null;
    current = parent;
  }
  return null;
}

/**
 * The threads drawn under `rootId`, which is in `folder`, at any depth: they move when it moves.
 * One filed elsewhere stays with what is under it; one with no folder of its own just follows,
 * so it is named only when there is no folder to follow.
 */
export function drawnDescendantsInFolder<Thread extends FiledThread>(
  threads: ReadonlyArray<Thread>,
  rootId: string,
  folder: string | null,
): Thread[] {
  const ids = new Set<string>([rootId]);
  const found: Thread[] = [];
  for (let grew = true; grew;) {
    grew = false;
    for (const thread of threads) {
      const parent = threadDrawnParentOf(thread);
      if (ids.has(thread.id) || parent === null || !ids.has(parent)) continue;
      const own = threadFolderOf(thread.tags)?.path ?? null;
      const task = thread.lineage.relationshipToParent === "subagent";
      if (own !== null && own !== folder && !task) continue;
      ids.add(thread.id);
      if (own !== null || folder === null) found.push(thread);
      grew = true;
    }
  }
  return found;
}

/**
 * How many levels of parents a thread has: 0 for a top thread, 1 for its child, and so on, by
 * the threads it is drawn under. `find` gives the listed threads.
 */
export function childSessionDepth(
  thread: Parameters<typeof threadDrawnParentOf>[0] & { readonly id: string },
  find: (
    id: string,
  ) => (Parameters<typeof threadDrawnParentOf>[0] & { readonly id: string }) | null | undefined,
): number {
  const seen = new Set<string>([thread.id]);
  let depth = 0;
  for (let parentId = threadDrawnParentOf(thread); parentId !== null && !seen.has(parentId);) {
    seen.add(parentId);
    depth += 1;
    const parent = find(parentId);
    parentId = parent == null ? null : threadDrawnParentOf(parent);
  }
  return depth;
}

/** What makes a listed child an ordinary thread: no `parent:` tag, and a fork marked independent. */
export function planThreadDetachTagChanges(thread: {
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly lineage: { readonly relationshipToParent: string | null };
}): Array<{ readonly tag: string; readonly tagged: boolean }> {
  return [
    ...(thread.tags ?? [])
      .filter((tag) => tag.startsWith(THREAD_PARENT_TAG_PREFIX) && tag !== THREAD_INDEPENDENT_TAG)
      .map((tag) => ({ tag, tagged: false })),
    ...(thread.lineage.relationshipToParent === "fork" &&
    !thread.tags?.includes(THREAD_INDEPENDENT_TAG)
      ? [{ tag: THREAD_INDEPENDENT_TAG, tagged: true }]
      : []),
  ];
}

/** Adds the new folder tag first, then removes every other folder tag. Empty when nothing changes. */
export function planThreadFolderTagChanges(
  tags: ReadonlyArray<string>,
  path: string | null,
): ReadonlyArray<{ readonly tag: string; readonly tagged: boolean }> {
  const target = path === null ? null : threadFolderTag(path);
  const folderTags = tags.filter((tag) => tag.startsWith(THREAD_FOLDER_TAG_PREFIX));
  if (target !== null && folderTags.length === 1 && folderTags[0] === target) return [];
  return [
    ...(target !== null && !folderTags.includes(target) ? [{ tag: target, tagged: true }] : []),
    ...folderTags.filter((tag) => tag !== target).map((tag) => ({ tag, tagged: false })),
  ];
}

/** The tags after a move: the same as applying `planThreadFolderTagChanges` in order. */
export function withThreadFolderTag(tags: ReadonlyArray<string>, path: string | null): string[] {
  return [
    ...tags.filter((tag) => !tag.startsWith(THREAD_FOLDER_TAG_PREFIX)),
    ...(path === null ? [] : [threadFolderTag(path)]),
  ];
}

/** `from` itself or anything under it, moved to `to`; null when `path` is not under `from`. */
export function renameThreadFolderPath(path: string, from: string, to: string): string | null {
  if (path === from) return to;
  return path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : null;
}

/** A folder name as one customer: case, accents, hyphens and spaces ignored. */
export const folderNameKey = (name: string) =>
  name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[-\s]+/g, "")
    .toLowerCase();

/** The spelling of an existing folder that names the same as `path`, segment by segment. */
export function matchKnownThreadFolder(path: string, known: ReadonlyArray<string>): string {
  const same = (left: string, right: string) => folderNameKey(left) === folderNameKey(right);
  const exact = known.includes(path) ? path : known.find((candidate) => same(candidate, path));
  if (exact !== undefined) return exact;
  const [top, ...rest] = path.split("/");
  const knownTop = known
    .map((candidate) => candidate.split("/")[0]!)
    .find((candidate) => same(candidate, top!));
  return knownTop === undefined ? path : [knownTop, ...rest].join("/");
}

/** The known folders outside `path`: what a rename of `path` may match, so a respelling sticks. */
export const otherThreadFolders = (known: ReadonlyArray<string>, path: string) =>
  known.filter((candidate) => renameThreadFolderPath(candidate, path, path) === null);

/** Icons a top folder can show; the sidebar draws one per name. */
export const SIDEBAR_FOLDER_ICON_NAMES = [
  "folder",
  "users",
  "briefcase",
  "building",
  "list-checks",
  "inbox",
  "star",
  "flag",
  "bug",
  "wrench",
  "rocket",
  "book",
] as const;
export type SidebarFolderIconName = (typeof SIDEBAR_FOLDER_ICON_NAMES)[number];

export const SidebarFolderSort = Schema.Literals([
  "created",
  "title",
  "manual",
  "state",
  "activity",
]);
export type SidebarFolderSort = typeof SidebarFolderSort.Type;

export const SidebarFolderEntry = Schema.Struct({
  path: Schema.String,
  icon: Schema.optionalKey(Schema.String),
  sort: Schema.optionalKey(SidebarFolderSort),
  /** The project new chats in the folder start in; one without it uses the nearest above. */
  project: Schema.optionalKey(Schema.String),
  /** Thread ids, or `/<name>` for a subfolder; read only with sort `manual`. */
  order: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What every thread in the folder and its subfolders is told about it. */
  context: Schema.optionalKey(Schema.String),
  /** The thread of the agent that wrote `context`; absent when the user wrote it. */
  contextBy: Schema.optionalKey(Schema.String),
  /** Agents may change the context here and below without asking the user each time. */
  agentContextEdits: Schema.optionalKey(Schema.Literal("allowed")),
  /** Written by older versions; every folder now leaves its settled threads to the Settled section. */
  hideSettled: Schema.optionalKey(Schema.Literal(true)),
});
export type SidebarFolderEntry = typeof SidebarFolderEntry.Type;

const isSidebarFolderEntry = Schema.is(SidebarFolderEntry);

/** Folder order, icons and sort. Bad entries drop alone, so a hand edit cannot reset settings. */
export const SidebarFolderLayout = Schema.Array(Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Array(SidebarFolderEntry),
    SchemaTransformation.transform<ReadonlyArray<SidebarFolderEntry>, ReadonlyArray<unknown>>({
      decode: (values) => values.filter(isSidebarFolderEntry),
      encode: (values) => values,
    }),
  ),
  Schema.withDecodingDefault(Effect.succeed([])),
);

// Folder layout edits, shared by the sidebar and the agents' `t3_folder` tool.
type Layout = ReadonlyArray<SidebarFolderEntry>;

/** Every folder the sidebar shows: saved in the layout, or named by a thread's tag. */
export function knownThreadFolders(
  shells: ReadonlyArray<{ readonly tags?: ReadonlyArray<string> | undefined }>,
  layout: Layout,
): string[] {
  const paths = new Set<string>();
  for (const entry of layout) {
    const parsed = parseThreadFolderPath(entry.path);
    if (parsed !== null) paths.add(parsed.path);
  }
  for (const shell of shells) {
    const folder = threadFolderOf(shell.tags);
    if (folder !== null) paths.add(folder.path);
  }
  return [...paths];
}

const updateEntry = (
  layout: Layout,
  path: string,
  update: (entry: SidebarFolderEntry) => SidebarFolderEntry,
): Layout =>
  upsertSidebarFolder(layout, path).map((entry) => (entry.path === path ? update(entry) : entry));

/** Adds the folder, and the folders above it, when missing. */
export function upsertSidebarFolder(layout: Layout, path: string): Layout {
  const parsed = parseThreadFolderPath(path);
  if (parsed === null) return layout;
  const next = [...layout];
  const segments = parsed.path.split("/");
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const at = segments.slice(0, depth).join("/");
    if (!next.some((entry) => entry.path === at)) next.push({ path: at });
  }
  return next;
}

/** A top folder's saved order after its subfolder `sub` was renamed to `to`, or left it (null). */
const withRenamedOrderKey = (
  entry: SidebarFolderEntry,
  sub: string,
  to: string | null,
): SidebarFolderEntry =>
  entry.order === undefined
    ? entry
    : {
        ...entry,
        order: entry.order.flatMap((key) => {
          const renamed = key.startsWith("/")
            ? renameThreadFolderPath(key.slice(1), sub, to ?? sub)
            : null;
          return renamed === null ? [key] : to === null ? [] : [`/${renamed}`];
        }),
      };

/** Removes the folder, its subfolders, and its place in its parent's saved order. */
export function removeSidebarFolder(layout: Layout, path: string): Layout {
  const parsed = parseThreadFolderPath(path);
  return layout
    .filter((entry) => renameThreadFolderPath(entry.path, path, path) === null)
    .map((entry) =>
      parsed?.sub != null && entry.path === parsed.top
        ? withRenamedOrderKey(entry, parsed.sub, null)
        : entry,
    );
}

/** A merged folder keeps its own settings and takes the other's where it has none. */
const mergeFolderSettings = (
  target: SidebarFolderEntry,
  source: SidebarFolderEntry,
): SidebarFolderEntry => ({
  ...target,
  ...(target.project === undefined && source.project !== undefined
    ? { project: source.project }
    : {}),
  ...(target.context === undefined && source.context !== undefined
    ? {
        context: source.context,
        ...(source.contextBy === undefined ? {} : { contextBy: source.contextBy }),
      }
    : {}),
  ...(target.icon === undefined && source.icon !== undefined ? { icon: source.icon } : {}),
  ...(target.sort === undefined && source.sort !== undefined ? { sort: source.sort } : {}),
});

/** Renames the folder and its subfolders; one that meets an existing folder merges into it. */
export function renameSidebarFolder(layout: Layout, from: string, to: string): Layout {
  const source = parseThreadFolderPath(from);
  const target = parseThreadFolderPath(to);
  const existing = new Set(layout.map((entry) => entry.path));
  const merging = new Map<string, SidebarFolderEntry>();
  const moved = layout
    .flatMap((entry) => {
      const renamed = renameThreadFolderPath(entry.path, from, to);
      if (renamed === null) return [entry];
      if (!existing.has(renamed)) return [{ ...entry, path: renamed }];
      merging.set(renamed, entry);
      return [];
    })
    .map((entry) => {
      const merged = merging.get(entry.path);
      return merged === undefined ? entry : mergeFolderSettings(entry, merged);
    });
  if (source?.sub == null) return moved;
  const { top, sub } = source;
  const renamedSub = target !== null && target.top === top ? target.sub : null;
  return moved.map((entry) =>
    entry.path === top ? withRenamedOrderKey(entry, sub, renamedSub) : entry,
  );
}

/** Saves every drawn top folder in order, with `path` moved before `beforePath` or last. */
export function moveSidebarTopFolder(
  layout: Layout,
  displayedTops: ReadonlyArray<string>,
  path: string,
  beforePath: string | null,
): Layout {
  const order = displayedTops.filter((top) => top !== path);
  const index = beforePath === null ? -1 : order.indexOf(beforePath);
  order.splice(index < 0 ? order.length : index, 0, path);
  const entryOf = (top: string) => layout.find((entry) => entry.path === top) ?? { path: top };
  return [...order.map(entryOf), ...layout.filter((entry) => !order.includes(entry.path))];
}

/** Saves the drawn units of a folder in order, with `unitKey` placed next to `anchorKey`. */
export function placeSidebarFolderUnit(
  layout: Layout,
  folderPath: string,
  displayedUnitKeys: ReadonlyArray<string>,
  unitKey: string,
  anchorKey: string,
  side: "before" | "after",
): Layout {
  const order = displayedUnitKeys.filter((key) => key !== unitKey);
  const anchor = order.indexOf(anchorKey);
  order.splice(anchor < 0 ? order.length : anchor + (side === "after" ? 1 : 0), 0, unitKey);
  // Placing a session switches the folder to the user's order; placing a subfolder does not.
  return updateEntry(layout, folderPath, (entry) =>
    unitKey.startsWith("/") ? { ...entry, order } : { ...entry, sort: "manual", order },
  );
}

/** Forgets the dragged order of a folder's subfolders, so they go back to A to Z. */
export function clearSidebarSubfolderOrder(layout: Layout, path: string): Layout {
  return updateEntry(layout, path, (entry) =>
    entry.order === undefined
      ? entry
      : { ...entry, order: entry.order.filter((key) => !key.startsWith("/")) },
  );
}

export function setSidebarFolderIcon(layout: Layout, path: string, icon: string | null): Layout {
  return updateEntry(layout, path, ({ icon: _icon, ...entry }) =>
    icon === null ? entry : { ...entry, icon },
  );
}

export function setSidebarFolderProject(
  layout: Layout,
  path: string,
  project: string | null,
): Layout {
  return updateEntry(layout, path, ({ project: _project, ...entry }) =>
    project === null ? entry : { ...entry, project },
  );
}

/** The project new chats in `path` start in, and the folder that names it: the nearest one up. */
export function sidebarFolderProjectSource(
  layout: Layout,
  path: string,
): { readonly project: string; readonly from: string } | null {
  const parsed = parseThreadFolderPath(path);
  if (parsed === null) return null;
  const segments = parsed.path.split("/");
  for (let depth = segments.length; depth > 0; depth -= 1) {
    const from = segments.slice(0, depth).join("/");
    const project = layout.find((entry) => entry.path === from)?.project;
    if (project !== undefined) return { project, from };
  }
  return null;
}

export const SIDEBAR_FOLDER_CONTEXT_MAX_CHARS = 1_500;

/** The folder contexts a thread in `path` reads, from the top folder down. */
export function sidebarFolderContexts(
  layout: Layout,
  path: string,
): ReadonlyArray<{ readonly path: string; readonly text: string; readonly by: string | null }> {
  const parsed = parseThreadFolderPath(path);
  if (parsed === null) return [];
  const segments = parsed.path.split("/");
  return segments.flatMap((_, index) => {
    const at = segments.slice(0, index + 1).join("/");
    const entry = layout.find((candidate) => candidate.path === at);
    return entry?.context === undefined || entry.context.trim() === ""
      ? []
      : [{ path: at, text: entry.context, by: entry.contextBy ?? null }];
  });
}

/** Sets or clears (null) a folder's context, naming the agent's thread that wrote it, if one did. */
export function setSidebarFolderContext(
  layout: Layout,
  path: string,
  context: string | null,
  by: string | null,
): Layout {
  return updateEntry(layout, path, ({ context: _context, contextBy: _by, ...entry }) =>
    context === null || context.trim() === ""
      ? entry
      : {
          ...entry,
          context: context.slice(0, SIDEBAR_FOLDER_CONTEXT_MAX_CHARS),
          ...(by === null ? {} : { contextBy: by }),
        },
  );
}

/** Whether agents may change the context of `path` without asking: set on it or a folder above. */
export function sidebarFolderAllowsAgentContext(layout: Layout, path: string): boolean {
  const parsed = parseThreadFolderPath(path);
  if (parsed === null) return false;
  const segments = parsed.path.split("/");
  return segments.some(
    (_, index) =>
      layout.find((entry) => entry.path === segments.slice(0, index + 1).join("/"))
        ?.agentContextEdits === "allowed",
  );
}

export function setSidebarFolderAgentContextEdits(
  layout: Layout,
  path: string,
  allowed: boolean,
): Layout {
  return updateEntry(layout, path, ({ agentContextEdits: _allowed, ...entry }) =>
    allowed ? { ...entry, agentContextEdits: "allowed" as const } : entry,
  );
}

/** The project new chats in `path` start in: its own, else the nearest folder's up; null for none. */
export function sidebarFolderProject(layout: Layout, path: string): string | null {
  return sidebarFolderProjectSource(layout, path)?.project ?? null;
}

/**
 * Where a new thread goes, by one rule for every way one is made. `folder` is the folder named
 * for it (null: none), else the origin's on a path that starts it "from here". Its project is
 * the one named, else the origin's when it shares the origin's checkout, else the folder's
 * nearest project while that project is open, else the origin's; with no origin, someone asks.
 */
export function resolveThreadPlacement(input: {
  readonly folder?: string | null | undefined;
  readonly project?: string | undefined;
  readonly origin?: { readonly folder: string | null; readonly project: string } | null | undefined;
  readonly fromHere: boolean;
  readonly sharesCheckout?: boolean | undefined;
  readonly layout: Layout;
  readonly isOpenProject: (project: string) => boolean;
}): {
  readonly folder: string | null;
  readonly project: string | null;
  readonly from: "named" | "origin" | "folder" | "ask";
  /** A folder project that is archived or gone, which the rule passed over. */
  readonly closedFolderProject: string | null;
} {
  const origin = input.origin ?? null;
  const folder =
    input.folder !== undefined ? input.folder : input.fromHere ? (origin?.folder ?? null) : null;
  const named = folder === null ? null : sidebarFolderProject(input.layout, folder);
  const closedFolderProject = named !== null && !input.isOpenProject(named) ? named : null;
  const place = (project: string | null, from: "named" | "origin" | "folder" | "ask") => ({
    folder,
    project,
    from,
    closedFolderProject,
  });
  if (input.project !== undefined) return place(input.project, "named");
  if (input.sharesCheckout === true && origin !== null) return place(origin.project, "origin");
  if (named !== null && closedFolderProject === null) return place(named, "folder");
  if (origin !== null) return place(origin.project, "origin");
  return place(null, "ask");
}

export function setSidebarFolderSort(
  layout: Layout,
  path: string,
  sort: SidebarFolderSort,
): Layout {
  return updateEntry(layout, path, (entry) => ({ ...entry, sort }));
}
