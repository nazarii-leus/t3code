import {
  effectiveThreadFolder,
  folderNameKey,
  moveSidebarTopFolder,
  parseThreadFolderPath,
  placeSidebarFolderUnit,
  type SidebarFolderEntry,
  type SidebarFolderSort,
  subSessionParentOf,
  THREAD_FOLDER_MAX_DEPTH,
  threadFolderOf,
  threadDrawnParentOf,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { keepOrder } from "./hooks/useOrderWhileOpen";

export type SidebarAttentionClass = "needsYou" | "failed" | "done" | "working" | "waiting" | "idle";

export interface SidebarFolderCounts {
  readonly needsYou: number;
  readonly failed: number;
  readonly done: number;
  readonly working: number;
  readonly total: number;
}

export interface SidebarSessionNode<T> {
  readonly thread: T;
  readonly children: ReadonlyArray<T>;
}

export type SidebarFolderUnit<T> =
  | { readonly kind: "session"; readonly key: string; readonly session: SidebarSessionNode<T> }
  | {
      readonly kind: "subfolder";
      readonly key: string;
      readonly path: string;
      readonly name: string;
      readonly sessions: ReadonlyArray<SidebarSessionNode<T>>;
      readonly settled: ReadonlyArray<SidebarSessionNode<T>>;
      /** The server may have left older settled sessions of this folder out. */
      readonly settledCut: boolean;
      readonly counts: SidebarFolderCounts;
    };

export interface SidebarUserFolder<T> {
  readonly path: string;
  readonly name: string;
  readonly icon: string | null;
  readonly sort: SidebarFolderSort;
  readonly units: ReadonlyArray<SidebarFolderUnit<T>>;
  /** Settled sessions filed directly here, newest activity first; drawn under a folded row. */
  readonly settled: ReadonlyArray<SidebarSessionNode<T>>;
  /** The server may have left older settled sessions of this folder out. */
  readonly settledCut: boolean;
  readonly counts: SidebarFolderCounts;
}

/** Settled sessions the server sends per folder; a folder with this many may have more. */
const SIDEBAR_FOLDER_SETTLED_KEPT = 25;

export type SidebarFolderThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "title" | "createdAt" | "lineage"
> & { readonly source: { readonly tags?: ReadonlyArray<string> | undefined } };

const MAX_PARENT_HOPS = 10;
const EMPTY_COUNTS: SidebarFolderCounts = { needsYou: 0, failed: 0, done: 0, working: 0, total: 0 };
const plusCounts = (
  left: SidebarFolderCounts,
  right: SidebarFolderCounts,
): SidebarFolderCounts => ({
  needsYou: left.needsYou + right.needsYou,
  failed: left.failed + right.failed,
  done: left.done + right.done,
  working: left.working + right.working,
  total: left.total + right.total,
});

const threadKeyOf = (thread: Pick<SidebarFolderThread, "environmentId" | "id">) =>
  `${thread.environmentId}:${thread.id}`;

const compareNames = (left: string, right: string) =>
  left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" });

/** A fork or delegated child names its parent in its lineage; a fresh sub-session in a tag. */
function effectiveParentKey(thread: SidebarFolderThread): string | null {
  const parentId = threadDrawnParentOf({ tags: thread.source.tags, lineage: thread.lineage });
  return parentId === null ? null : `${thread.environmentId}:${parentId}`;
}

const filedThread = (thread: SidebarFolderThread) => ({
  id: thread.id,
  tags: thread.source.tags,
  lineage: thread.lineage,
});

type ChildRequest = "approval" | "user_input";

/**
 * What sub-sessions ask the user, by the key of each thread above them, so the question shows on
 * the parent's row too. Only the row: the sub-session itself is counted and announced.
 */
export function sidebarSubSessionRequests<
  T extends SidebarFolderThread & {
    readonly archivedAt: string | null;
    readonly hasPendingApprovals: boolean;
    readonly hasPendingUserInput: boolean;
    readonly pendingSubagentRequest?: ChildRequest | null | undefined;
  },
>(threads: ReadonlyArray<T>): ReadonlyMap<string, ChildRequest> {
  const requests = new Map<string, ChildRequest>();
  let byKey: ReadonlyMap<string, T> | undefined;
  for (const thread of threads) {
    const asks: ChildRequest | null =
      thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval"
        ? "approval"
        : thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input"
          ? "user_input"
          : null;
    if (asks === null || thread.archivedAt !== null) continue;
    byKey ??= new Map(threads.map((entry) => [threadKeyOf(entry), entry] as const));
    const seen = new Set<string>();
    for (let current: T | undefined = thread; current !== undefined;) {
      const parentId = subSessionParentOf(filedThread(current));
      const key = `${current.environmentId}:${parentId}`;
      if (parentId === null || seen.has(key)) break;
      seen.add(key);
      if (requests.get(key) !== "approval") requests.set(key, asks);
      current = byKey.get(key);
    }
  }
  return requests;
}

function addCounts<T>(
  counts: SidebarFolderCounts,
  threads: ReadonlyArray<T>,
  classOf: (thread: T) => SidebarAttentionClass,
): SidebarFolderCounts {
  const next = { ...counts };
  for (const thread of threads) {
    const cls = classOf(thread);
    if (cls === "needsYou" || cls === "failed" || cls === "done" || cls === "working") {
      next[cls] += 1;
    }
    next.total += 1;
  }
  return next;
}

const STATE_RANK: Record<SidebarAttentionClass, number> = {
  needsYou: 0,
  failed: 1,
  done: 2,
  working: 3,
  waiting: 4,
  idle: 4,
};

const timeOf = (value: string | null) => {
  const parsed = value === null ? Number.NaN : Date.parse(value);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
};

/** Sessions of a folder, and of its subfolders, in the folder's order. */
function sortSessionNodes<T extends SidebarFolderThread>(
  nodes: ReadonlyArray<SidebarSessionNode<T>>,
  sort: SidebarFolderSort,
  order: ReadonlyArray<string> | undefined,
  classOf: (thread: T) => SidebarAttentionClass,
  activityOf: (thread: T) => string | null,
): SidebarSessionNode<T>[] {
  const threadsOf = (node: SidebarSessionNode<T>) => [node.thread, ...node.children];
  const byId = (left: SidebarSessionNode<T>, right: SidebarSessionNode<T>) =>
    left.thread.id < right.thread.id ? -1 : left.thread.id > right.thread.id ? 1 : 0;
  const oldestFirst = (left: SidebarSessionNode<T>, right: SidebarSessionNode<T>) =>
    left.thread.createdAt < right.thread.createdAt
      ? -1
      : left.thread.createdAt > right.thread.createdAt
        ? 1
        : byId(left, right);
  const byTitle = (left: SidebarSessionNode<T>, right: SidebarSessionNode<T>) =>
    compareNames(left.thread.title, right.thread.title) || oldestFirst(right, left);
  switch (sort) {
    case "state": {
      // A parent takes the most urgent state of itself and its children.
      const rank = new Map(
        nodes.map((node) => [
          node,
          Math.min(...threadsOf(node).map((thread) => STATE_RANK[classOf(thread)])),
        ]),
      );
      return nodes.toSorted(
        (left, right) => rank.get(left)! - rank.get(right)! || byTitle(left, right),
      );
    }
    case "activity": {
      const latest = new Map(
        nodes.map((node) => [
          node,
          Math.max(...threadsOf(node).map((thread) => timeOf(activityOf(thread)))),
        ]),
      );
      return nodes.toSorted((left, right) => {
        const leftLatest = latest.get(left)!;
        const rightLatest = latest.get(right)!;
        return leftLatest !== rightLatest
          ? leftLatest > rightLatest
            ? -1
            : 1
          : byTitle(left, right);
      });
    }
    case "title":
      return nodes.toSorted(byTitle);
    case "manual": {
      const index = new Map((order ?? []).map((key, position) => [key, position] as const));
      return nodes.toSorted((left, right) => {
        const leftIndex = index.get(left.thread.id) ?? Number.POSITIVE_INFINITY;
        const rightIndex = index.get(right.thread.id) ?? Number.POSITIVE_INFINITY;
        return leftIndex !== rightIndex ? leftIndex - rightIndex : oldestFirst(left, right);
      });
    }
    case "created":
      return nodes.toSorted((left, right) => oldestFirst(right, left));
  }
}

/**
 * Subfolders as a tree read top down, each after its parent: those right under the top folder in
 * the order dragged, then by name; deeper ones by name.
 */
function orderSubfolderNames(
  names: ReadonlySet<string>,
  order: ReadonlyArray<string> | undefined,
): string[] {
  const placed = [
    ...new Set(
      (order ?? [])
        .filter((key) => key.startsWith("/") && names.has(key.slice(1)))
        .map((key) => key.slice(1)),
    ),
  ];
  const parentOf = (name: string) =>
    name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "";
  const below = (parent: string): string[] => {
    const siblings = [...names].filter((name) => parentOf(name) === parent);
    // Only subfolders right under the top folder keep a dragged order; deeper ones go A to Z.
    const saved = parent === "" ? placed.filter((name) => siblings.includes(name)) : [];
    return [
      ...saved,
      ...siblings.filter((name) => !saved.includes(name)).toSorted(compareNames),
    ].flatMap((name) => [name, ...below(name)]);
  };
  return below("");
}

/**
 * The user's folders above the project folders. Children (forks and sub-sessions)
 * sit under their top parent in its folder; one filed elsewhere heads its own row
 * there. Roots go to their folder or, when unfiled, back to their project. A settled root stays in its folder's settled
 * list, or with its family when one of them is active; unfiled, it is left out.
 */
export function buildSidebarUserFolders<T extends SidebarFolderThread>(input: {
  readonly threads: ReadonlyArray<T>;
  /** Settled threads, drawn in their folder or under an active parent. */
  readonly settled?: ReadonlyArray<T>;
  /** Threads listed outside the folders (pinned, snoozed): a child can still be where they are. */
  readonly elsewhere?: ReadonlyArray<T>;
  readonly layout: ReadonlyArray<SidebarFolderEntry>;
  readonly classOf: (thread: T) => SidebarAttentionClass;
  readonly activityOf: (thread: T) => string | null;
  /** While set, sessions keep these thread keys' order; sessions not in it follow. */
  readonly heldOrder?: ReadonlyArray<string> | null;
}): {
  readonly folders: ReadonlyArray<SidebarUserFolder<T>>;
  readonly unfiledRoots: ReadonlyArray<T>;
  readonly childrenByParentKey: ReadonlyMap<string, ReadonlyArray<T>>;
  /** Keys of the settled threads drawn here, which the Settled list leaves out. */
  readonly shownSettledKeys: ReadonlySet<string>;
} {
  const settledKeys = new Set((input.settled ?? []).map(threadKeyOf));
  const everyThread = [...input.threads, ...(input.settled ?? [])];
  const byKey = new Map(everyThread.map((thread) => [threadKeyOf(thread), thread] as const));
  const listed = new Map([
    ...(input.elsewhere ?? []).map((thread) => [threadKeyOf(thread), thread] as const),
    ...byKey,
  ]);
  const folderOf = (thread: T) =>
    effectiveThreadFolder(filedThread(thread), (id) => {
      const parent = listed.get(`${thread.environmentId}:${id}`);
      return parent === undefined ? null : filedThread(parent);
    });
  const topParentKey = (thread: T): string | null => {
    let top: string | null = null;
    const seen = new Set([threadKeyOf(thread)]);
    let current: T | undefined = thread;
    for (let hop = 0; current !== undefined; hop += 1) {
      const parentKey = effectiveParentKey(current);
      if (parentKey === null || !byKey.has(parentKey)) return top;
      // A child filed in another folder heads its own row there; one with no folder follows its
      // parent, and a delegated task always stays under the thread it works for.
      const ownFolder = threadFolderOf(current.source.tags)?.path;
      if (
        ownFolder !== undefined &&
        current.lineage.relationshipToParent !== "subagent" &&
        ownFolder !== folderOf(byKey.get(parentKey)!)
      ) {
        return top;
      }
      // A cycle, or a chain too deep to draw, has no top; its threads stay roots.
      if (seen.has(parentKey) || hop === MAX_PARENT_HOPS) return null;
      seen.add(parentKey);
      top = parentKey;
      current = byKey.get(parentKey);
    }
    return top;
  };

  const byCreation = (left: T, right: T) =>
    left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0;
  const roots: T[] = [];
  const children = new Map<string, T[]>();
  for (const thread of everyThread) {
    const top = topParentKey(thread);
    // A delegated child is drawn only under its parent; a pinned or snoozed parent's row counts
    // its running children, and its Agents panel lists them all.
    if (top === null && thread.lineage.relationshipToParent === "subagent") continue;
    if (top === null) roots.push(thread);
    else if (children.has(top)) children.get(top)!.push(thread);
    else children.set(top, [thread]);
  }
  const childrenByParentKey = new Map(
    [...children].map(([key, list]) => [key, list.toSorted(byCreation)] as const),
  );
  const entryByPath = new Map<string, SidebarFolderEntry>();
  const layoutTops: string[] = [];
  const subfolderNamesByTop = new Map<string, Set<string>>();
  // A deep folder brings the folders above it, so the tree has no gaps.
  const addSubfolder = (top: string, sub: string) => {
    const names = subfolderNamesByTop.get(top) ?? new Set();
    const segments = sub.split("/");
    for (let end = 1; end <= segments.length; end += 1) names.add(segments.slice(0, end).join("/"));
    subfolderNamesByTop.set(top, names);
  };
  for (const entry of input.layout) {
    const parsed = parseThreadFolderPath(entry.path);
    if (parsed === null || entryByPath.has(parsed.path)) continue;
    entryByPath.set(parsed.path, entry);
    if (!layoutTops.includes(parsed.top)) layoutTops.push(parsed.top);
    if (parsed.sub !== null) addSubfolder(parsed.top, parsed.sub);
  }

  // A settled child leaves its parent's tree once nothing below it is live: it heads its own row
  // where its parent is filed, with its settled children under it, and so lists with the settled.
  // A delegated task stays where that folder draws no Settled list, which does not list tasks.
  const drawnIn = new Map<string, T>();
  // Only the roots found so far: those this loop adds keep their settled families whole.
  for (const root of roots.slice()) {
    const rootKey = threadKeyOf(root);
    const members = childrenByParentKey.get(rootKey) ?? [];
    if (!members.some((member) => settledKeys.has(threadKeyOf(member)))) continue;
    const memberKeys = new Set([rootKey, ...members.map(threadKeyOf)]);
    const ownParent = (member: T) => {
      const parent = effectiveParentKey(member);
      return parent !== null && memberKeys.has(parent) && parent !== threadKeyOf(member)
        ? parent
        : rootKey;
    };
    const kids = new Map<string, T[]>();
    for (const member of members) {
      const parent = ownParent(member);
      kids.set(parent, [...(kids.get(parent) ?? []), member]);
    }
    const below = (key: string, seen = new Set([key])): T[] =>
      (kids.get(key) ?? []).flatMap((kid) => {
        const kidKey = threadKeyOf(kid);
        if (seen.has(kidKey)) return [];
        seen.add(kidKey);
        return [kid, ...below(kidKey, seen)];
      });
    const leaves = (key: string) =>
      settledKeys.has(key) && below(key).every((kid) => settledKeys.has(threadKeyOf(kid)));
    const rootPath = folderOf(root);
    const folder = rootPath === null ? null : parseThreadFolderPath(rootPath);
    const settledListDrawn = folder !== null && entryByPath.get(folder.path)?.hideSettled !== true;
    // Its parent leaving too keeps the family whole.
    const detached = members.filter(
      (member) =>
        (settledListDrawn || member.lineage.relationshipToParent !== "subagent") &&
        leaves(threadKeyOf(member)) &&
        !leaves(ownParent(member)),
    );
    if (detached.length === 0) continue;
    const gone = new Set<string>();
    for (const member of detached) {
      const subtree = below(threadKeyOf(member));
      roots.push(member);
      drawnIn.set(threadKeyOf(member), root);
      childrenByParentKey.set(threadKeyOf(member), subtree);
      for (const thread of [member, ...subtree]) gone.add(threadKeyOf(thread));
    }
    childrenByParentKey.set(
      rootKey,
      members.filter((member) => !gone.has(threadKeyOf(member))),
    );
  }
  const nodeOf = (thread: T): SidebarSessionNode<T> => ({
    thread,
    children: childrenByParentKey.get(threadKeyOf(thread)) ?? [],
  });
  // Counts are of what is not settled, as before settled children were drawn.
  const countNodes = (nodes: ReadonlyArray<SidebarSessionNode<T>>) =>
    addCounts(
      EMPTY_COUNTS,
      nodes
        .flatMap((node) => [node.thread, ...node.children])
        .filter((thread) => !settledKeys.has(threadKeyOf(thread))),
      input.classOf,
    );

  const unfiledRoots: T[] = [];
  const rootsByPath = new Map<string, T[]>();
  const settledRootsByPath = new Map<string, T[]>();
  const shownSettledKeys = new Set<string>();
  for (const thread of roots) {
    const family = [thread, ...(childrenByParentKey.get(threadKeyOf(thread)) ?? [])];
    const allSettled = family.every((member) => settledKeys.has(threadKeyOf(member)));
    const path = folderOf(drawnIn.get(threadKeyOf(thread)) ?? thread);
    const folder = path === null ? null : parseThreadFolderPath(path);
    if (folder === null) {
      if (allSettled) continue;
      unfiledRoots.push(thread);
    } else {
      // A folder can leave its settled threads to the Settled section alone.
      if (allSettled && entryByPath.get(folder.path)?.hideSettled === true) continue;
      const byPath = allSettled ? settledRootsByPath : rootsByPath;
      if (byPath.has(folder.path)) byPath.get(folder.path)!.push(thread);
      else byPath.set(folder.path, [thread]);
      if (folder.sub !== null) addSubfolder(folder.top, folder.sub);
    }
    for (const member of family) {
      if (settledKeys.has(threadKeyOf(member))) shownSettledKeys.add(threadKeyOf(member));
    }
  }
  // As the server cuts: settled threads tagged with the folder, forks too, delegated children not.
  const settledCountByPath = new Map<string, number>();
  for (const thread of input.settled ?? []) {
    const path = threadFolderOf(thread.source.tags)?.path;
    if (path === undefined || thread.lineage.relationshipToParent === "subagent") continue;
    settledCountByPath.set(path, (settledCountByPath.get(path) ?? 0) + 1);
  }
  const settledCut = (path: string) =>
    (settledCountByPath.get(path) ?? 0) >= SIDEBAR_FOLDER_SETTLED_KEPT;
  const settledNodes = (path: string) =>
    (settledRootsByPath.get(path) ?? [])
      .map(nodeOf)
      .toSorted(
        (left, right) =>
          timeOf(input.activityOf(right.thread)) - timeOf(input.activityOf(left.thread)) ||
          (left.thread.id < right.thread.id ? -1 : 1),
      );
  const taggedTops = [...rootsByPath.keys(), ...settledRootsByPath.keys()].map(
    (path) => path.split("/")[0]!,
  );
  const tops = [
    ...layoutTops,
    ...[...new Set(taggedTops)].filter((top) => !layoutTops.includes(top)).toSorted(compareNames),
  ];

  const heldOrder = input.heldOrder ?? null;
  const folders = tops.map((top): SidebarUserFolder<T> => {
    const topEntry = entryByPath.get(top);
    const sort = topEntry?.sort ?? "state";
    const ordered = (nodes: ReadonlyArray<SidebarSessionNode<T>>, order?: ReadonlyArray<string>) =>
      keepOrder(
        sortSessionNodes(nodes, sort, order, input.classOf, input.activityOf),
        heldOrder,
        (node) => threadKeyOf(node.thread),
      );
    const subfolderUnits = orderSubfolderNames(
      subfolderNamesByTop.get(top) ?? new Set(),
      topEntry?.order,
    ).map((name): SidebarFolderUnit<T> => {
      const path = `${top}/${name}`;
      const sessions = ordered(
        (rootsByPath.get(path) ?? []).map(nodeOf),
        entryByPath.get(path)?.order,
      );
      return {
        kind: "subfolder",
        key: `/${name}`,
        path,
        name,
        sessions,
        settled: settledNodes(path),
        settledCut: settledCut(path),
        counts: countNodes(sessions),
      };
    });
    const sessionUnits = ordered((rootsByPath.get(top) ?? []).map(nodeOf), topEntry?.order).map(
      (session): SidebarFolderUnit<T> => ({ kind: "session", key: session.thread.id, session }),
    );
    const units = [...subfolderUnits, ...sessionUnits];
    return {
      path: top,
      name: top,
      icon: topEntry?.icon ?? null,
      sort,
      units,
      settled: settledNodes(top),
      settledCut: settledCut(top),
      counts: countNodes(
        units.flatMap((unit) => (unit.kind === "session" ? [unit.session] : unit.sessions)),
      ),
    };
  });

  return {
    folders,
    unfiledRoots: unfiledRoots.toSorted(byCreation),
    childrenByParentKey,
    shownSettledKeys,
  };
}

export function countSidebarThreadsByClass<T>(
  threads: ReadonlyArray<T>,
  classOf: (thread: T) => SidebarAttentionClass,
): SidebarFolderCounts {
  return addCounts(EMPTY_COUNTS, threads, classOf);
}

/** Fold state lives beside the project folders' in the UI state store, per device. */
export const sidebarUserFolderExpansionKey = (path: string) => `ufolder:${path}`;
export const sidebarFolderSettledKey = (path: string) => `ufolder-settled:${path}`;

const ATTENTION_TIERS = ["needsYou", "failed", "done"] as const;

/** F8: the next thread in the most urgent tier that has one besides the current thread. */
export function resolveAdjacentAttentionKey(input: {
  readonly orderedKeys: ReadonlyArray<string>;
  readonly classByKey: ReadonlyMap<string, SidebarAttentionClass>;
  readonly currentKey: string | null;
  readonly direction: "next" | "previous";
}): string | null {
  const position = input.currentKey === null ? -1 : input.orderedKeys.indexOf(input.currentKey);
  for (const tier of ATTENTION_TIERS) {
    const candidates = input.orderedKeys.filter(
      (key) => key !== input.currentKey && input.classByKey.get(key) === tier,
    );
    if (candidates.length === 0) continue;
    const indexOf = (key: string) => input.orderedKeys.indexOf(key);
    if (input.direction === "next") {
      return candidates.find((key) => indexOf(key) > position) ?? candidates[0]!;
    }
    const before = candidates.filter((key) => position < 0 || indexOf(key) < position);
    return before.at(-1) ?? candidates.at(-1)!;
  }
  return null;
}

type Layout = ReadonlyArray<SidebarFolderEntry>;

/**
 * A folder heading dropped on another heading: into it, beside it among its siblings, or beside
 * a top folder as a top folder. It takes its subfolders along, to four levels at most. Null when
 * the drop would go deeper, into itself, clash with an existing folder or change nothing.
 */
export function planSidebarFolderDrop(input: {
  readonly knownPaths: ReadonlyArray<string>;
  readonly displayedTops: ReadonlyArray<string>;
  readonly from: string;
  readonly to: string;
  readonly zone: "before" | "after" | "into";
  readonly unitKeysOf?: (folderPath: string) => ReadonlyArray<string>;
}): {
  readonly rename: { from: string; to: string } | null;
  /** Puts the folder in its new place, in the layout after `rename`. */
  readonly arrange: (layout: Layout) => Layout;
} | null {
  const from = parseThreadFolderPath(input.from);
  const to = parseThreadFolderPath(input.to);
  if (from === null || to === null || from.path === to.path) return null;
  const parentOf = (path: string) =>
    path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
  const levels = (path: string) => path.split("/").length;
  const name = from.path.slice(from.path.lastIndexOf("/") + 1);
  const below = Math.max(
    0,
    ...input.knownPaths
      .filter((path) => path.startsWith(`${from.path}/`))
      .map((path) => levels(path) - levels(from.path)),
  );
  // Where the folder lands under `parent`, or null when it cannot go there.
  const landing = (parent: string | null) => {
    if (parent !== null && (parent === from.path || parent.startsWith(`${from.path}/`))) {
      return null;
    }
    const target = parent === null ? name : `${parent}/${name}`;
    if (levels(target) + below > THREAD_FOLDER_MAX_DEPTH) return null;
    // Every folder that moves must keep a valid path, within the length limit too.
    const moved = input.knownPaths.flatMap((path) =>
      path === from.path || path.startsWith(`${from.path}/`)
        ? [`${target}${path.slice(from.path.length)}`]
        : [],
    );
    if (moved.some((path) => parseThreadFolderPath(path) === null)) return null;
    // Names match regardless of case and accents, as when typed: such a folder is a clash.
    const key = (path: string) => path.split("/").map(folderNameKey).join("/");
    return input.knownPaths.some((path) => path !== from.path && key(path) === key(target))
      ? null
      : target;
  };

  if (input.zone === "into") {
    if (parentOf(from.path) === to.path) return null;
    const target = landing(to.path);
    return target === null
      ? null
      : { rename: { from: from.path, to: target }, arrange: (layout) => layout };
  }

  const { zone } = input;
  if (to.sub !== null) {
    const toParent = parentOf(to.path)!;
    // Only subfolders right under a top folder keep a dragged order; deeper ones go A to Z.
    const unitKeys = levels(to.path) === 2 ? input.unitKeysOf?.(to.top) : undefined;
    if (parentOf(from.path) === toParent) {
      if (unitKeys === undefined) return null;
      return {
        rename: null,
        arrange: (layout) =>
          placeSidebarFolderUnit(layout, to.top, unitKeys, `/${from.sub}`, `/${to.sub}`, zone),
      };
    }
    const target = landing(toParent);
    if (target === null) return null;
    return {
      rename: { from: from.path, to: target },
      arrange: (layout) =>
        unitKeys === undefined
          ? layout
          : placeSidebarFolderUnit(
              layout,
              to.top,
              unitKeys,
              target.slice(to.top.length),
              `/${to.sub}`,
              zone,
            ),
    };
  }

  const lifted = from.sub === null ? null : landing(null);
  if (from.sub !== null && lifted === null) return null;
  const movedPath = lifted ?? from.path;
  const tops = input.displayedTops;
  const targetIndex = tops.indexOf(to.top);
  const beforePath =
    input.zone === "before"
      ? to.top
      : (tops.slice(targetIndex + 1).find((top) => top !== movedPath) ?? null);
  return {
    rename: lifted === null ? null : { from: from.path, to: lifted },
    arrange: (layout) => moveSidebarTopFolder(layout, tops, movedPath, beforePath),
  };
}

export type SidebarSessionDrop =
  | { readonly kind: "file"; readonly path: string }
  | {
      readonly kind: "place";
      readonly path: string;
      readonly anchorId: string;
      readonly side: "before" | "after";
    }
  | { readonly kind: "unfile" }
  | {
      readonly kind: "refuse";
      readonly reason: "same-folder" | "sorted" | "child" | "task";
      readonly path: string | null;
    };

/**
 * What dropping sessions on a sidebar target does. `target` is the `data-sidebar-drop` under the
 * pointer ("project" for no folder, `folder:<path>`), `anchorId` the row there, if any. A single
 * session dropped on a row of a folder in My order goes beside it; anything else is filed.
 */
export function resolveSidebarSessionDrop(input: {
  readonly target: string;
  readonly anchorId: string | null;
  readonly side: "before" | "after";
  readonly dragged: ReadonlyArray<{
    readonly id: string;
    readonly folder: string | null;
    /** A child whose parent is not dragged along: it can go to another folder, not out of all. */
    readonly strayChild: boolean;
    /** A delegated task, which stays with the thread it works for. */
    readonly task: boolean;
    /** Its parent is in a folder and not dragged along: without a folder it would go there. */
    readonly heldByParent: boolean;
  }>;
  readonly sortOf: (path: string) => SidebarFolderSort;
  readonly placesOf: (path: string) => ReadonlyArray<string>;
}): SidebarSessionDrop | null {
  if (input.dragged.length === 0) return null;
  const folder = input.target.startsWith("folder:") ? input.target.slice("folder:".length) : null;
  const held = input.dragged.find(
    (session) =>
      (folder === null && session.heldByParent) ||
      (session.strayChild && (session.task || folder === null || folder === session.folder)),
  );
  if (held !== undefined) {
    return { kind: "refuse", reason: held.task ? "task" : "child", path: null };
  }
  if (input.target === "project") {
    return input.dragged.every((session) => session.folder === null) ? null : { kind: "unfile" };
  }
  if (folder === null) return null;
  const path = folder;
  const sameFolder = input.dragged.every((session) => session.folder === path);
  const only = input.dragged.length === 1 ? input.dragged[0]! : null;
  if (input.anchorId !== null && input.anchorId !== only?.id) {
    if (input.sortOf(path) !== "manual") {
      if (sameFolder) return { kind: "refuse", reason: "sorted", path };
    } else if (only !== null && input.placesOf(path).includes(input.anchorId)) {
      return { kind: "place", path, anchorId: input.anchorId, side: input.side };
    }
  }
  return sameFolder ? { kind: "refuse", reason: "same-folder", path } : { kind: "file", path };
}

const sidebarUserFolderRowId = (path: string) => `ufolder:${path}`;

export type SidebarFolderListRow<T> =
  | {
      readonly kind: "heading";
      readonly path: string;
      readonly name: string;
      /** 0 for a top folder, then one more per level. */
      readonly depth: number;
      readonly icon: string | null;
      readonly collapsed: boolean;
      readonly counts: SidebarFolderCounts;
      /** Nothing inside, not even a subfolder. */
      readonly empty: boolean;
      readonly rowId: string;
      readonly parentRowId: string | null;
    }
  | {
      readonly kind: "thread";
      readonly thread: T;
      /** One more than the folder heading it is under, two for a child. */
      readonly depth: number;
      /** How many parents above it are drawn in the same folder. */
      readonly childLevel: number;
      /** For a child: where it sits in its parent's list, for the tree's lines; null for a root. */
      readonly branch: SidebarRowBranch | null;
      readonly parentRowId: string;
      readonly relation: "fork" | "sub" | "task" | null;
      /** The folder the row is drawn in: its own for a root, its parent's for a child. */
      readonly folderPath: string | null;
      /** Its own children are drawn right below it, so its tree line starts under its title. */
      readonly childrenBelow: boolean;
    }
  | {
      /** The folded list of a folder's settled sessions, after its other rows. */
      readonly kind: "settled";
      readonly path: string;
      readonly depth: number;
      readonly expanded: boolean;
      readonly parentRowId: string;
    }
  | {
      /** Ends an open Settled list that the server may have cut. */
      readonly kind: "settled-more";
      readonly path: string;
      readonly depth: number;
      readonly parentRowId: string;
    };

/**
 * Where a child row sits in its parent's list: `last` ends the list's line at this row; `through`
 * says, for each list above it, whether that list's line runs on past this row.
 */
export interface SidebarRowBranch {
  readonly last: boolean;
  readonly through: ReadonlyArray<boolean>;
}

type ThreadRow<T> = Extract<SidebarFolderListRow<T>, { kind: "thread" }>;
type SubfolderUnit<T> = Extract<SidebarFolderUnit<T>, { kind: "subfolder" }>;

/**
 * A session row with its family below it, each child under its own parent, one level deeper.
 */
export function sidebarSessionRows<T extends SidebarFolderThread>(
  node: SidebarSessionNode<T>,
  depth: number,
  parentRowId: string,
  folderPath: string | null,
): ThreadRow<T>[] {
  // A fork or a task keeps its mark also where it heads its own row.
  const markOf = (thread: T) =>
    thread.lineage.relationshipToParent === "fork"
      ? "fork"
      : thread.lineage.relationshipToParent === "subagent"
        ? "task"
        : null;
  if (node.children.length === 0) {
    return [
      {
        kind: "thread",
        thread: node.thread,
        depth,
        childLevel: 0,
        parentRowId,
        relation: markOf(node.thread),
        folderPath,
        branch: null,
        childrenBelow: false,
      },
    ];
  }
  const rootKey = threadKeyOf(node.thread);
  const family = new Set([rootKey, ...node.children.map(threadKeyOf)]);
  // A child whose own parent is not in the family hangs under the root.
  const parentIn = (child: T) => {
    const parent = effectiveParentKey(child);
    return parent !== null && family.has(parent) && parent !== threadKeyOf(child)
      ? parent
      : rootKey;
  };
  const below = new Map<string, T[]>();
  for (const child of node.children) {
    const parent = parentIn(child);
    below.set(parent, [...(below.get(parent) ?? []), child]);
  }
  const drawn = new Set<string>();
  const rowsOf = (
    thread: T,
    rowDepth: number,
    parentRow: string,
    relation: ThreadRow<T>["relation"],
    branch: SidebarRowBranch | null,
  ): ThreadRow<T>[] => {
    const key = threadKeyOf(thread);
    drawn.add(key);
    const kids = (below.get(key) ?? []).filter((kid) => !drawn.has(threadKeyOf(kid)));
    const through = branch === null ? [] : [...branch.through, !branch.last];
    const childRows = kids.flatMap((kid, index) =>
      rowsOf(kid, rowDepth + 1, key, markOf(kid) ?? "sub", {
        last: index === kids.length - 1,
        through,
      }),
    );
    return [
      {
        kind: "thread",
        thread,
        depth: rowDepth,
        childLevel: rowDepth - depth,
        parentRowId: parentRow,
        relation,
        folderPath,
        branch,
        childrenBelow: childRows.length > 0,
      },
      ...childRows,
    ];
  };
  return rowsOf(node.thread, depth, parentRowId, markOf(node.thread), null);
}

/**
 * The same folders with only the sessions `keep` accepts. A session stays when it or one of its
 * children matches, with only the matching children; folders left empty go; counts are the matches'.
 */
export function filterSidebarUserFolders<T extends SidebarFolderThread>(
  folders: ReadonlyArray<SidebarUserFolder<T>>,
  keep: (threadKey: string) => boolean,
  classOf: (thread: T) => SidebarAttentionClass,
): SidebarUserFolder<T>[] {
  const keepNode = (node: SidebarSessionNode<T>): SidebarSessionNode<T>[] => {
    const children = node.children.filter((child) => keep(threadKeyOf(child)));
    return keep(threadKeyOf(node.thread)) || children.length > 0
      ? [{ thread: node.thread, children }]
      : [];
  };
  const countMatches = (nodes: ReadonlyArray<SidebarSessionNode<T>>) =>
    addCounts(
      EMPTY_COUNTS,
      nodes
        .flatMap((node) => [node.thread, ...node.children])
        .filter((thread) => keep(threadKeyOf(thread))),
      classOf,
    );
  return folders.flatMap((folder) => {
    const matched = folder.units.map((unit): SidebarFolderUnit<T> | null => {
      if (unit.kind === "session") {
        const session = keepNode(unit.session)[0];
        return session === undefined ? null : { ...unit, session };
      }
      const sessions = unit.sessions.flatMap(keepNode);
      return { ...unit, sessions, settled: [], counts: countMatches(sessions) };
    });
    // A subfolder stays for its own matches or for a match deeper down.
    const units = matched.filter(
      (unit): unit is SidebarFolderUnit<T> =>
        unit !== null &&
        (unit.kind === "session" ||
          matched.some(
            (inner) =>
              inner?.kind === "subfolder" &&
              inner.sessions.length > 0 &&
              (inner.path === unit.path || inner.path.startsWith(`${unit.path}/`)),
          )),
    );
    if (units.length === 0) return [];
    const nodes = units.flatMap((unit) =>
      unit.kind === "session" ? [unit.session] : unit.sessions,
    );
    return [{ ...folder, units, settled: [], counts: countMatches(nodes) }];
  });
}

/** Thread keys of every filed session, in drawing order: what a held order starts from. */
export function sidebarUserFolderSessionKeys(
  folders: ReadonlyArray<SidebarUserFolder<SidebarFolderThread>>,
): string[] {
  return folders.flatMap((folder) =>
    folder.units.flatMap((unit) =>
      (unit.kind === "session" ? [unit.session] : unit.sessions).map((node) =>
        threadKeyOf(node.thread),
      ),
    ),
  );
}

/** A row drawn apart from its tree, so without the lines that would join what is not drawn. */
export const withoutTreeLines = <R extends object>(row: R): R => ({
  ...row,
  branch: null,
  childrenBelow: false,
});

/** The open thread's row alone, as a folded list keeps it. */
export function keepRouteRow<R extends { readonly thread: SidebarFolderThread }>(
  rows: ReadonlyArray<R>,
  routeKey: string | null,
): R[] {
  return rows.filter((row) => threadKeyOf(row.thread) === routeKey).map(withoutTreeLines);
}

/** Rows in drawing order. A folded folder keeps only the open thread's row under its heading. */
export function flattenSidebarUserFolders<T extends SidebarFolderThread>(input: {
  readonly folders: ReadonlyArray<SidebarUserFolder<T>>;
  readonly isCollapsed: (path: string) => boolean;
  /** Settled lists are folded unless opened. */
  readonly isSettledOpen?: (path: string) => boolean;
  readonly routeKey: string | null;
}): SidebarFolderListRow<T>[] {
  const keepRoute = (rows: ThreadRow<T>[], collapsed: boolean) =>
    collapsed ? keepRouteRow(rows, input.routeKey) : rows;
  // Under a folded folder only the open thread stays, without the Settled row.
  const settledRows = (
    nodes: ReadonlyArray<SidebarSessionNode<T>>,
    more: boolean,
    path: string,
    depth: number,
    rowId: string,
    collapsed: boolean,
  ): SidebarFolderListRow<T>[] => {
    if (nodes.length === 0) return [];
    const expanded = input.isSettledOpen?.(path) ?? false;
    const rows = keepRoute(
      nodes.flatMap((node) => sidebarSessionRows(node, depth, rowId, path)),
      collapsed || !expanded,
    );
    if (collapsed) return rows;
    const toggle: SidebarFolderListRow<T> = {
      kind: "settled",
      path,
      depth,
      expanded,
      parentRowId: rowId,
    };
    const end: SidebarFolderListRow<T>[] =
      expanded && more ? [{ kind: "settled-more", path, depth, parentRowId: rowId }] : [];
    return [toggle, ...rows, ...end];
  };
  return input.folders.flatMap((folder) => {
    const collapsed = input.isCollapsed(folder.path);
    const rowId = sidebarUserFolderRowId(folder.path);
    const heading: SidebarFolderListRow<T> = {
      kind: "heading",
      path: folder.path,
      name: folder.name,
      depth: 0,
      icon: folder.icon,
      collapsed,
      counts: folder.counts,
      empty: folder.units.length === 0 && folder.settled.length === 0,
      rowId,
      parentRowId: null,
    };
    const subfolders = folder.units.flatMap((unit) => (unit.kind === "subfolder" ? [unit] : []));
    // A subfolder is folded away when its top folder or a folder between them is folded.
    const foldedAbove = (path: string) => {
      const segments = path.split("/");
      return (
        collapsed ||
        segments
          .slice(2)
          .some((_, index) => input.isCollapsed(segments.slice(0, index + 2).join("/")))
      );
    };
    const rowsByPath = new Map(
      subfolders.map((unit) => {
        const depth = unit.path.split("/").length - 1;
        const hidden = foldedAbove(unit.path) || input.isCollapsed(unit.path);
        const subRowId = sidebarUserFolderRowId(unit.path);
        return [
          unit.path,
          [
            ...keepRoute(
              unit.sessions.flatMap((node) =>
                sidebarSessionRows(node, depth + 1, subRowId, unit.path),
              ),
              hidden,
            ),
            ...settledRows(unit.settled, unit.settledCut, unit.path, depth + 1, subRowId, hidden),
          ],
        ] as const;
      }),
    );
    const subtree = (path: string) =>
      subfolders.filter((unit) => unit.path === path || unit.path.startsWith(`${path}/`));
    const parentPathOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
    // A subfolder's own subfolders come before its threads, as a top folder's do.
    const subfolderRows = (unit: SubfolderUnit<T>): SidebarFolderListRow<T>[] => {
      // Folded away, a heading stays only above the open thread.
      if (
        foldedAbove(unit.path) &&
        subtree(unit.path).every((inner) => (rowsByPath.get(inner.path) ?? []).length === 0)
      ) {
        return [];
      }
      const depth = unit.path.split("/").length - 1;
      return [
        {
          kind: "heading",
          path: unit.path,
          name: unit.path.slice(unit.path.lastIndexOf("/") + 1),
          depth,
          icon: null,
          collapsed: input.isCollapsed(unit.path),
          counts: subtree(unit.path).reduce(
            (sum, inner) => plusCounts(sum, inner.counts),
            EMPTY_COUNTS,
          ),
          empty:
            unit.sessions.length === 0 &&
            unit.settled.length === 0 &&
            subtree(unit.path).length === 1,
          rowId: sidebarUserFolderRowId(unit.path),
          parentRowId: sidebarUserFolderRowId(parentPathOf(unit.path)),
        },
        ...subfolders
          .filter((inner) => parentPathOf(inner.path) === unit.path)
          .flatMap(subfolderRows),
        ...(rowsByPath.get(unit.path) ?? []),
      ];
    };
    const body = [
      ...subfolders
        .filter((unit) => parentPathOf(unit.path) === folder.path)
        .flatMap(subfolderRows),
      ...folder.units.flatMap((unit) =>
        unit.kind === "session"
          ? keepRoute(sidebarSessionRows(unit.session, 1, rowId, folder.path), collapsed)
          : [],
      ),
    ];
    return [
      heading,
      ...body,
      ...settledRows(folder.settled, folder.settledCut, folder.path, 1, rowId, collapsed),
    ];
  });
}
