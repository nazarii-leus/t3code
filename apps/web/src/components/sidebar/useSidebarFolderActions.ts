import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  THREAD_FOLDER_MAX_DEPTH,
  clearSidebarSubfolderOrder,
  drawnDescendantsInFolder,
  effectiveThreadFolder,
  threadDrawnParentOf,
  type ContextMenuItem,
  type EnvironmentId,
  type ContextMenuSource,
  matchKnownThreadFolder,
  otherThreadFolders,
  parseThreadFolderPath,
  renameThreadFolderPath,
  setSidebarFolderAgentContextEdits,
  setSidebarFolderContext,
  setSidebarFolderHideSettled,
  setSidebarFolderIcon,
  setSidebarFolderProject,
  setSidebarFolderSort,
  upsertSidebarFolder,
  type ScopedThreadRef,
  type ThreadId,
  type SidebarFolderEntry,
  type SidebarFolderSort,
  threadFolderOf,
} from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { readLocalApi } from "../../localApi";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { retagDraftFolders } from "../../lib/moveDraftToProject";
import {
  planSidebarFolderDrop,
  sidebarFolderSettledKey,
  sidebarUserFolderExpansionKey,
  type SidebarUserFolder,
} from "../../sidebarUserFolders";
import { useUiStateStore } from "../../uiStateStore";
import { buildMoveToFolderMenuItem, type MoveToFolderMenuId } from "../threadActionMenu.logic";
import { SIDEBAR_FOLDER_ICONS, type SidebarFolderNameEdit } from "./SidebarUserFolderHeader";

/** A folder name being typed: a new folder (top level or under `parent`), or a rename. */
export type SidebarFolderEditTarget =
  | {
      readonly kind: "new";
      readonly parent: string | null;
      readonly threads: ReadonlyArray<ScopedThreadRef>;
    }
  | { readonly kind: "rename"; readonly path: string };

type FolderMenuId =
  | "new-thread"
  | "new-subfolder"
  | "rename"
  | "move-up"
  | "move-down"
  | "move-to-top"
  | "move-to"
  | "sort-subfolders"
  | "remove"
  | `sort:${SidebarFolderSort}`
  | `icon:${string}`
  | `project:${string}`
  | `move-into:${string}`
  | "context"
  | "agent-context-off"
  | "show-settled";

/** What the primary did: the layout it saved, the settings it dropped, the threads it moved. */
export interface SidebarFolderEdited {
  readonly layout: ReadonlyArray<SidebarFolderEntry>;
  readonly removed: ReadonlyArray<SidebarFolderEntry>;
  readonly moved: ReadonlyArray<{ readonly threadId: ThreadId; readonly from: string }>;
}

export type SidebarFolderEdit =
  | { readonly action: "rename"; readonly from: string; readonly to: string }
  | { readonly action: "remove"; readonly path: string };

/** Folds follow a folder to its new name; a removed folder's are forgotten. */
const moveFolderFolds = (map: (path: string) => string | null | undefined) => {
  const { projectExpandedById, setProjectExpanded } = useUiStateStore.getState();
  for (const keyOf of [sidebarUserFolderExpansionKey, sidebarFolderSettledKey]) {
    const prefix = keyOf("");
    for (const [key, expanded] of Object.entries(projectExpandedById)) {
      const next = key.startsWith(prefix) ? map(key.slice(prefix.length)) : undefined;
      if (next === undefined) continue;
      // What a folder is without a fold: open, with its settled list shut.
      setProjectExpanded([key], keyOf === sidebarUserFolderExpansionKey);
      if (next !== null) setProjectExpanded([keyOf(next)], expanded);
    }
  }
};

export function useSidebarFolderActions(input: {
  readonly folders: ReadonlyArray<SidebarUserFolder<EnvironmentThreadShell>>;
  /** Every listed thread, settled ones too, so a rename reaches all the app has loaded. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly layout: ReadonlyArray<SidebarFolderEntry>;
  readonly layoutWritable: boolean;
  readonly saveLayout: (next: ReadonlyArray<SidebarFolderEntry>) => void;
  /** Applies an edit to the layout as it is when it runs. */
  readonly editLayout: (
    change: (layout: ReadonlyArray<SidebarFolderEntry>) => ReadonlyArray<SidebarFolderEntry>,
  ) => void;
  readonly moveThreadToFolder: (
    target: ScopedThreadRef,
    folder: string | null,
    options?: { readonly undoable?: boolean },
  ) => Promise<AtomCommandResult<unknown, unknown> | null>;
  readonly onNewThreadInFolder: ((path: string) => void) | null;
  /**
   * Renames or removes a folder on the primary machine, for all its threads, settled and archived
   * ones too, and saves the layout; says why when the machine refused or could not, or null when
   * the app itself gave the request up.
   */
  readonly editFolderOnPrimary: (
    edit: SidebarFolderEdit,
  ) => Promise<SidebarFolderEdited | { readonly refused: string | null }>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  /** The projects a folder can name for its new threads. */
  readonly projects: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}) {
  const gt = useGT();
  const sortChoices = (sort: SidebarFolderSort): ContextMenuItem<`sort:${SidebarFolderSort}`>[] =>
    (
      [
        ["state", gt`State`, gt`needs you first`],
        ["activity", gt`Last activity`, gt`latest first`],
        ["created", gt`Created`, gt`newest first`],
        ["title", gt`Title`, gt`A to Z`],
        ["manual", gt`My order`, gt`drag to arrange`],
      ] as const
    ).map(([value, label, detail]) => ({
      id: `sort:${value}` as const,
      label,
      detail,
      checked: sort === value,
    }));
  const [editTarget, setEditTarget] = useState<SidebarFolderEditTarget | null>(null);
  // The folder whose context the dialog edits.
  const [contextPath, setContextPath] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");

  const topPaths = input.folders.map((folder) => folder.path);
  const knownPaths = input.folders.flatMap((folder) => [
    folder.path,
    ...folder.units.flatMap((unit) => (unit.kind === "subfolder" ? [unit.path] : [])),
  ]);

  // Runs the moves together and says in one toast how many failed; the rest stand.
  const runMoves = async (
    moves: ReadonlyArray<{ readonly ref: ScopedThreadRef; readonly folder: string | null }>,
    undoable: boolean,
  ) => {
    const results = await Promise.all(
      moves.map(({ ref, folder }) =>
        undoable
          ? input.moveThreadToFolder(ref, folder)
          : input.moveThreadToFolder(ref, folder, { undoable: false }),
      ),
    );
    const failed = results.filter(
      (result) => result?._tag === "Failure" && !isAtomCommandInterrupted(result),
    ).length;
    if (failed > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move ${{ failed }} of ${{ total: moves.length }} threads`,
          description: gt`The others moved. Try again when the connection is back.`,
        }),
      );
    }
  };

  const moveThreads = (refs: ReadonlyArray<ScopedThreadRef>, path: string | null) => {
    const moves = new Map<string, { ref: ScopedThreadRef; folder: string | null }>();
    const moving = new Set(refs.map(scopedThreadKey));
    let staying: "task" | "child" | null = null;
    for (const ref of refs) {
      const shells = input.threads.flatMap((thread) =>
        thread.environmentId === ref.environmentId && thread.archivedAt === null
          ? [{ id: thread.id, tags: thread.source.tags, lineage: thread.lineage }]
          : [],
      );
      const find = (id: string) => shells.find((shell) => shell.id === id);
      const shell = find(ref.threadId);
      const parentId = shell === undefined ? null : threadDrawnParentOf(shell);
      const parent = parentId === null ? undefined : find(parentId);
      // Without a folder of its own a child is in its parent's, so it cannot leave it alone.
      if (
        shell !== undefined &&
        parent !== undefined &&
        !moving.has(`${ref.environmentId}:${parent.id}`) &&
        (shell.lineage.relationshipToParent === "subagent" ||
          (path === null && effectiveThreadFolder(parent, find) !== null))
      ) {
        staying = shell.lineage.relationshipToParent === "subagent" ? "task" : "child";
        continue;
      }
      moves.set(scopedThreadKey(ref), { ref, folder: path });
      // A parent takes the children drawn under it along.
      const folder = shell === undefined ? null : effectiveThreadFolder(shell, find);
      for (const child of drawnDescendantsInFolder(shells, ref.threadId, folder)) {
        const target = scopeThreadRef(ref.environmentId, child.id);
        moves.set(scopedThreadKey(target), { ref: target, folder: path });
      }
    }
    if (staying === "task") {
      toastManager.add({
        type: "warning",
        title: gt`A delegated task stays with the thread it works for`,
        description: gt`Move that thread; its tasks go along.`,
      });
    } else if (staying !== null) {
      toastManager.add({
        type: "warning",
        title: gt`A child session stays with its parent`,
        description: gt`Move it to another folder, or choose Make independent first.`,
      });
    }
    return runMoves([...moves.values()], true);
  };

  // The primary moved its own threads already: this moves those the app holds of other machines.
  const retagOthers = (map: (path: string) => string | null | undefined) =>
    runMoves(
      input.threads.flatMap((thread) => {
        if (thread.environmentId === input.primaryEnvironmentId) return [];
        const current = threadFolderOf(thread.source.tags)?.path;
        const next = current === undefined ? undefined : map(current);
        return next === undefined
          ? []
          : [{ ref: scopeThreadRef(thread.environmentId, thread.id), folder: next }];
      }),
      false,
    );

  /**
   * Renames or removes a folder everywhere: on the primary machine with the layout, then in this
   * device's drafts and folds, then on other machines. Null when the primary did not do it; then
   * nothing else changes either, and a toast says why.
   */
  const editFolder = async (edit: SidebarFolderEdit) => {
    const result = await input.editFolderOnPrimary(edit);
    if ("refused" in result) {
      if (result.refused !== null) {
        toastManager.add({
          type: "error",
          title: gt`Folder not changed`,
          description: result.refused,
        });
      }
      return null;
    }
    const from = edit.action === "rename" ? edit.from : edit.path;
    const isIn = (path: string) => renameThreadFolderPath(path, from, from) !== null;
    const up = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : null;
    // A removed folder's threads go up to the folder that holds it; its folds go with it.
    const moved = (path: string, removed: string | null) =>
      !isIn(path)
        ? undefined
        : edit.action === "rename"
          ? renameThreadFolderPath(path, edit.from, edit.to)
          : removed;
    retagDraftFolders((path) => moved(path, up));
    moveFolderFolds((path) => moved(path, null));
    await retagOthers((path) => moved(path, up));
    return result;
  };

  // A removal or merge can be taken back: the dropped settings return, the threads go home.
  /** `created`: folders the edit made, which the undo takes away again. */
  const offerUndo = (
    title: string,
    edited: SidebarFolderEdited,
    created: ReadonlyArray<string> = [],
  ) => {
    if (input.primaryEnvironmentId === null) return;
    if (edited.removed.length === 0 && edited.moved.length === 0) return;
    const environmentId = input.primaryEnvironmentId;
    const undo = async () => {
      if (edited.removed.length > 0 || created.length > 0) {
        input.editLayout((layout) => [
          ...layout.flatMap((entry) =>
            created.includes(entry.path)
              ? []
              : [edited.removed.find((dropped) => dropped.path === entry.path) ?? entry],
          ),
          ...edited.removed.filter(
            (dropped) => !layout.some((entry) => entry.path === dropped.path),
          ),
        ]);
      }
      await runMoves(
        edited.moved.map(({ threadId, from }) => ({
          ref: scopeThreadRef(environmentId, threadId),
          folder: from,
        })),
        false,
      );
    };
    toastManager.add({
      type: "success",
      title,
      actionProps: { children: gt`Undo`, onClick: () => void undo() },
    });
  };

  // A rename onto an existing folder merges them, where only one project and context can stay.
  const renameFolder = async (from: string, to: string) => {
    const merges = knownPaths.includes(to);
    // The folder merged into keeps its own settings and takes the others only where it has none.
    const pairs = input.layout.flatMap((entry) => {
      const target = renameThreadFolderPath(entry.path, from, to);
      const kept = input.layout.find((other) => other.path === target);
      return kept === undefined ? [] : [{ entry, kept }];
    });
    const loses = pairs.some(
      ({ entry, kept }) =>
        (entry.context !== undefined && kept.context !== undefined) ||
        (entry.project !== undefined && kept.project !== undefined),
    );
    const takes = pairs.some(
      ({ entry, kept }) =>
        (entry.context !== undefined && kept.context === undefined) ||
        (entry.project !== undefined && kept.project === undefined),
    );
    const question = gt`Merge folder "${{ folder: from }}" into "${{ target: to }}"?`;
    const settings = [
      ...(loses
        ? [
            gt`Where both have a project or context, "${{ target: to }}" keeps its own and that of "${{ folder: from }}" goes.`,
          ]
        : []),
      ...(takes
        ? [
            gt`Where only "${{ folder: from }}" has a project or context, "${{ target: to }}" takes it.`,
          ]
        : []),
    ];
    if (merges && !(await readLocalApi()?.dialogs.confirm([question, ...settings].join(" ")))) {
      return;
    }
    const edited = await editFolder({ action: "rename", from, to });
    if (merges && edited !== null) {
      // Folders of the merged one that the target did not have are new, and go on undo.
      const before = new Set(edited.removed.map((entry) => entry.path));
      const created = edited.removed.flatMap((entry) => {
        const moved = renameThreadFolderPath(entry.path, from, to);
        return moved === null || before.has(moved) ? [] : [moved];
      });
      offerUndo(gt`Merged "${{ folder: from }}" into "${{ target: to }}"`, edited, created);
    }
  };

  const refuseName = () =>
    toastManager.add({
      type: "warning",
      title: gt`Folder name not used`,
      description: gt`A name has 1 to 60 characters and no "/", and folders go four levels deep.`,
    });

  const startEdit = (target: SidebarFolderEditTarget, value: string) => {
    setEditTarget(target);
    setEditValue(value);
  };
  const cancelEdit = () => setEditTarget(null);
  const commitEdit = () => {
    const target = editTarget;
    setEditTarget(null);
    if (target === null) return;
    const name = editValue.trim();
    if (name === "") return;
    if (target.kind === "rename") {
      const parsed = parseThreadFolderPath(target.path);
      const next =
        parsed === null || name.includes("/")
          ? null
          : parseThreadFolderPath(
              parsed.sub === null
                ? name
                : `${parsed.path.slice(0, parsed.path.lastIndexOf("/"))}/${name}`,
            );
      if (next === null) {
        refuseName();
        return;
      }
      const path = matchKnownThreadFolder(next.path, otherThreadFolders(knownPaths, target.path));
      if (path !== target.path) void renameFolder(target.path, path);
      return;
    }
    const parsed =
      target.parent !== null && name.includes("/")
        ? null
        : parseThreadFolderPath(target.parent === null ? name : `${target.parent}/${name}`);
    if (parsed === null) {
      refuseName();
      return;
    }
    const path = matchKnownThreadFolder(parsed.path, knownPaths);
    if (input.layoutWritable && !input.layout.some((entry) => entry.path === path)) {
      input.editLayout((layout) => upsertSidebarFolder(layout, path));
    }
    if (target.threads.length > 0) void moveThreads(target.threads, path);
  };
  const editFor = (target: "new-top" | `new-sub:${string}` | `rename:${string}`) => {
    if (editTarget === null) return null;
    const key =
      editTarget.kind === "rename"
        ? `rename:${editTarget.path}`
        : editTarget.parent === null
          ? "new-top"
          : `new-sub:${editTarget.parent}`;
    if (key !== target) return null;
    const edit: SidebarFolderNameEdit = {
      value: editValue,
      onChange: setEditValue,
      onCommit: commitEdit,
      onCancel: cancelEdit,
    };
    return edit;
  };

  /** The menu items behind "Move to folder" for these threads, and what to do with the pick. */
  const moveMenu = (current: string | null) =>
    buildMoveToFolderMenuItem({ paths: knownPaths, current });
  const applyMoveMenuPick = (refs: ReadonlyArray<ScopedThreadRef>, picked: MoveToFolderMenuId) => {
    if (picked === "move-to-folder:new") {
      startEdit({ kind: "new", parent: null, threads: refs }, "");
    } else if (picked === "move-to-folder:none") {
      void moveThreads(refs, null);
    } else if (picked.startsWith("move-to-folder:path:")) {
      void moveThreads(refs, picked.slice("move-to-folder:path:".length));
    }
  };
  const showMoveMenu = async (
    refs: ReadonlyArray<ScopedThreadRef>,
    current: string | null,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    if (!api || refs.length === 0) return;
    const clicked = await settlePromise(() =>
      api.contextMenu.show(moveMenu(current).children ?? [], position, source),
    );
    if (clicked._tag === "Failure" || clicked.value === null) return;
    applyMoveMenuPick(refs, clicked.value);
  };

  const sessionCount = (path: string) =>
    input.threads.filter((thread) => {
      const folder = threadFolderOf(thread.source.tags)?.path;
      return folder !== undefined && renameThreadFolderPath(folder, path, path) !== null;
    }).length;

  const applyDrop = (from: string, to: string, zone: "before" | "after" | "into") => {
    const plan = planSidebarFolderDrop({
      knownPaths,
      displayedTops: topPaths,
      from,
      to,
      zone,
      unitKeysOf: (path) =>
        input.folders.find((folder) => folder.path === path)?.units.map((unit) => unit.key) ?? [],
    });
    if (plan === null) return false;
    const rename = plan.rename;
    void (async () => {
      if (rename === null) {
        input.editLayout(plan.arrange);
        return;
      }
      // The saved layout comes back with the rename; the app's copy may still be the old one.
      const renamed = await editFolder({ action: "rename", ...rename });
      if (renamed === null) return;
      const arranged = plan.arrange(renamed.layout);
      if (arranged !== renamed.layout && input.layoutWritable) input.saveLayout(arranged);
      // The move retagged every thread inside; Undo moves the folder back the same way.
      const name = rename.from.slice(rename.from.lastIndexOf("/") + 1);
      toastManager.add({
        type: "success",
        title: rename.to.includes("/")
          ? gt`Moved "${{ folder: name }}" into "${{ parent: rename.to.slice(0, rename.to.lastIndexOf("/")).replaceAll("/", " / ") }}"`
          : gt`Moved "${{ folder: name }}" to the top level`,
        actionProps: {
          children: gt`Undo`,
          onClick: () => void editFolder({ action: "rename", from: rename.to, to: rename.from }),
        },
      });
    })();
    return true;
  };

  // What a folder drop would do, or why it cannot, for the label at the pointer.
  const previewDrop = (
    from: string,
    to: string,
    zone: "before" | "after" | "into",
  ): { readonly ok: boolean; readonly label: string } => {
    const plan = planSidebarFolderDrop({
      knownPaths,
      displayedTops: topPaths,
      from,
      to,
      zone,
      unitKeysOf: (path) =>
        input.folders.find((folder) => folder.path === path)?.units.map((unit) => unit.key) ?? [],
    });
    const name = to.replaceAll("/", " / ");
    if (plan !== null) {
      // Dropped beside a folder of another parent, it moves to that parent.
      const joins =
        zone !== "into" && plan.rename?.to.includes("/")
          ? plan.rename.to.slice(0, plan.rename.to.lastIndexOf("/")).replaceAll("/", " / ")
          : null;
      return {
        ok: true,
        label:
          zone === "into"
            ? gt`Move into ${{ folder: name }}`
            : joins !== null
              ? gt`Move into ${{ folder: joins }}`
              : plan.rename !== null
                ? gt`Move to the top level`
                : zone === "before"
                  ? gt`Place before ${{ folder: name }}`
                  : gt`Place after ${{ folder: name }}`,
      };
    }
    const fromName = from.split("/").at(-1) ?? from;
    const parentOf = (path: string) =>
      path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
    if (zone === "into" && parentOf(from) === to) {
      return { ok: false, label: gt`Already in ${{ folder: name }}` };
    }
    if (zone !== "into" && to.split("/").length > 2 && parentOf(from) === parentOf(to)) {
      return { ok: false, label: gt`Folders here go A to Z` };
    }
    if (zone === "into" && knownPaths.includes(`${to}/${fromName}`)) {
      return {
        ok: false,
        label: gt`${{ folder: name }} already has a folder ${{ name: fromName }}`,
      };
    }
    const deepest = Math.max(
      ...knownPaths
        .filter((path) => path === from || path.startsWith(`${from}/`))
        .map((path) => path.split("/").length - from.split("/").length),
    );
    if (zone === "into" && to.split("/").length + 1 + deepest > THREAD_FOLDER_MAX_DEPTH) {
      return { ok: false, label: gt`Folders go four levels deep at most` };
    }
    return { ok: false, label: gt`Cannot go here` };
  };

  // Where a folder sits among its siblings: the top folders, or its parent's subfolders.
  const siblingsOf = (path: string) => {
    const parsed = parseThreadFolderPath(path);
    if (parsed === null || parsed.sub === null) return topPaths;
    // A folder below a subfolder keeps its place by name.
    if (parsed.sub.includes("/")) return [];
    return (
      input.folders
        .find((folder) => folder.path === parsed.top)
        ?.units.flatMap((unit) =>
          unit.kind === "subfolder" && unit.path.split("/").length === 2 ? [unit.path] : [],
        ) ?? []
    );
  };

  /** What the menu, `F2` and `Alt+Up`/`Alt+Down` do to a folder. */
  const runFolderAction = useStableCallback(
    (path: string, action: "rename" | "move-up" | "move-down") => {
      const parsed = parseThreadFolderPath(path);
      if (parsed === null) return;
      if (action === "rename") {
        startEdit({ kind: "rename", path }, path.split("/").at(-1) ?? path);
        return;
      }
      if (!input.layoutWritable) return;
      const siblings = siblingsOf(path);
      const index = siblings.indexOf(path);
      const neighbour = siblings[action === "move-up" ? index - 1 : index + 1];
      if (index < 0 || neighbour === undefined) return;
      applyDrop(path, neighbour, action === "move-up" ? "before" : "after");
    },
  );

  const openFolderMenu = useStableCallback(
    (path: string, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const parsed = parseThreadFolderPath(path);
        if (!api || parsed === null) return;
        const isTop = parsed.sub === null;
        const entry = input.layout.find((candidate) => candidate.path === path);
        const sort = entry?.sort ?? "state";
        const siblings = siblingsOf(path);
        const index = siblings.indexOf(path);
        const writable = input.layoutWritable;
        // Every folder a drop "into" would accept, as the drag offers them.
        const moveTargets = knownPaths.filter(
          (target) =>
            planSidebarFolderDrop({
              knownPaths,
              displayedTops: topPaths,
              from: path,
              to: target,
              zone: "into",
            }) !== null,
        );
        const items: ContextMenuItem<FolderMenuId>[] = [
          ...(input.onNewThreadInFolder
            ? [{ id: "new-thread" as const, label: gt`New thread here` }]
            : []),
          ...(path.split("/").length < THREAD_FOLDER_MAX_DEPTH
            ? [{ id: "new-subfolder" as const, label: gt`New subfolder…`, disabled: !writable }]
            : []),
          ...(isTop
            ? [
                {
                  id: `sort:${sort}` as const,
                  label: gt`Sort threads by`,
                  disabled: !writable,
                  separatorBefore: true,
                  children: sortChoices(sort),
                },
                ...(entry?.order?.some((key) => key.startsWith("/"))
                  ? [
                      {
                        id: "sort-subfolders" as const,
                        label: gt`Sort subfolders A to Z`,
                        disabled: !writable,
                      },
                    ]
                  : []),
              ]
            : []),
          {
            id: "project:" as const,
            label: gt`Project for new threads`,
            disabled: !writable,
            separatorBefore: true,
            children: [
              {
                id: "project:" as const,
                label: isTop
                  ? gt`Ask each time`
                  : gt`Same as ${{ folder: path.slice(0, path.lastIndexOf("/")).replaceAll("/", " / ") }}`,
                checked: entry?.project === undefined,
              },
              ...input.projects.map((project) => ({
                id: `project:${project.id}` as const,
                label: project.title,
                checked: entry?.project === project.id,
              })),
            ],
          },
          { id: "context" as const, label: gt`Context…`, disabled: !writable },
          {
            id: "show-settled" as const,
            label: gt`Show settled threads here`,
            checked: entry?.hideSettled !== true,
            disabled: !writable,
          },
          ...(entry?.agentContextEdits === "allowed"
            ? [
                {
                  id: "agent-context-off" as const,
                  label: gt`Agents may change the context`,
                  checked: true,
                  disabled: !writable,
                },
              ]
            : []),
          { id: "rename", label: gt`Rename…`, detail: "F2", separatorBefore: true },
          ...(isTop
            ? [
                {
                  id: "icon:" as const,
                  label: gt`Icon`,
                  disabled: !writable,
                  children: [
                    { id: "icon:" as const, label: gt`None`, checked: entry?.icon === undefined },
                    ...Object.keys(SIDEBAR_FOLDER_ICONS).map((name) => ({
                      id: `icon:${name}` as const,
                      label: name.charAt(0).toUpperCase() + name.slice(1).replaceAll("-", " "),
                      checked: entry?.icon === name,
                    })),
                  ],
                },
              ]
            : []),
          {
            id: "move-up",
            label: gt`Move up`,
            detail: "Alt+↑",
            disabled: !writable || index <= 0,
          },
          {
            id: "move-down",
            label: gt`Move down`,
            detail: "Alt+↓",
            disabled: !writable || index < 0 || index >= siblings.length - 1,
          },
          {
            id: "move-to" as const,
            label: gt({ context: "move a subfolder to another folder" })`Move to`,
            disabled: !writable,
            children: [
              ...moveTargets.map((target) => ({
                id: `move-into:${target}` as const,
                label: target.replaceAll("/", " / "),
              })),
              ...(isTop ||
              planSidebarFolderDrop({
                knownPaths,
                displayedTops: topPaths,
                from: path,
                to: topPaths.at(-1) ?? path,
                zone: "after",
              }) === null
                ? []
                : [
                    {
                      id: "move-to-top" as const,
                      label: gt`Top level`,
                      separatorBefore: moveTargets.length > 0,
                    },
                  ]),
            ],
          },
          { id: "remove", label: gt`Remove folder…`, destructive: true, separatorBefore: true },
        ];
        const clicked = await settlePromise(() => api.contextMenu.show(items, position, source));
        if (clicked._tag === "Failure" || clicked.value === null) return;
        const picked = clicked.value;
        if (picked.startsWith("sort:")) {
          const next = picked.slice(5) as SidebarFolderSort;
          input.editLayout((layout) => setSidebarFolderSort(layout, path, next));
          return;
        }
        if (picked.startsWith("icon:")) {
          const icon = picked.slice(5);
          input.editLayout((layout) =>
            setSidebarFolderIcon(layout, path, icon === "" ? null : icon),
          );
          return;
        }
        if (picked.startsWith("project:")) {
          const project = picked.slice("project:".length);
          input.editLayout((layout) => setSidebarFolderProject(layout, path, project || null));
          return;
        }
        if (picked === "context") {
          setContextPath(path);
          return;
        }
        if (picked === "show-settled") {
          const hide = entry?.hideSettled !== true;
          input.editLayout((layout) => setSidebarFolderHideSettled(layout, path, hide));
          return;
        }
        if (picked === "agent-context-off") {
          input.editLayout((layout) => setSidebarFolderAgentContextEdits(layout, path, false));
          return;
        }
        if (picked.startsWith("move-into:")) {
          applyDrop(path, picked.slice("move-into:".length), "into");
          return;
        }
        switch (picked) {
          case "new-thread":
            input.onNewThreadInFolder?.(path);
            return;
          case "new-subfolder":
            startEdit({ kind: "new", parent: path, threads: [] }, "");
            return;
          case "sort-subfolders":
            input.editLayout((layout) => clearSidebarSubfolderOrder(layout, path));
            return;
          case "rename":
          case "move-up":
          case "move-down":
            runFolderAction(path, picked);
            return;
          case "move-to-top": {
            const last = topPaths.at(-1);
            if (last !== undefined) applyDrop(path, last, "after");
            return;
          }
          case "remove": {
            const count = sessionCount(path);
            // A removed folder's threads go up to the folder that holds it.
            const up = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
            const settings = input.layout.some(
              (entry) =>
                renameThreadFolderPath(entry.path, path, path) !== null &&
                (entry.context !== undefined || entry.project !== undefined),
            );
            const subfolders = knownPaths.filter((known) => known.startsWith(`${path}/`)).length;
            const where =
              subfolders === 0
                ? up === null
                  ? gt`Its threads stay, without a folder.`
                  : gt`Its threads move up to "${{ folder: up }}".`
                : up === null
                  ? gt`${plural(
                      { count: subfolders },
                      {
                        one: part`Its subfolder goes too; all their threads stay, without a folder.`,
                        other: part`Its ${{ count: subfolders }} subfolders go too; all their threads stay, without a folder.`,
                      },
                    )}`
                  : gt`${plural(
                      { count: subfolders },
                      {
                        one: part`Its subfolder goes too; all their threads move up to "${{ folder: up }}".`,
                        other: part`Its ${{ count: subfolders }} subfolders go too; all their threads move up to "${{ folder: up }}".`,
                      },
                    )}`;
            if (
              (count > 0 || settings || subfolders > 0) &&
              !(await api.dialogs.confirm(
                settings
                  ? gt`Remove folder "${{ folder: path }}"? ${{ where }} Its project and context settings go too.`
                  : gt`Remove folder "${{ folder: path }}"? ${{ where }}`,
              ))
            ) {
              return;
            }
            const edited = await editFolder({ action: "remove", path });
            if (edited !== null) offerUndo(gt`Removed folder "${{ folder: path }}"`, edited);
            return;
          }
        }
      })();
    },
  );

  const openSortMenu = useStableCallback(
    (path: string, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        if (!api || !input.layoutWritable) return;
        const sort = input.layout.find((candidate) => candidate.path === path)?.sort ?? "state";
        const clicked = await settlePromise(() =>
          api.contextMenu.show(sortChoices(sort), position, source),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        const next = clicked.value.slice(5) as SidebarFolderSort;
        input.editLayout((layout) => setSidebarFolderSort(layout, path, next));
      })();
    },
  );

  return {
    knownPaths,
    /** The folder whose context dialog is open, and how to save or close it. */
    contextEdit:
      contextPath === null
        ? null
        : {
            path: contextPath,
            /** Gone once the folder was renamed or removed under the dialog: saving would bring it back. */
            gone: !knownPaths.includes(contextPath),
            save: (text: string) =>
              input.editLayout((layout) =>
                setSidebarFolderContext(layout, contextPath, text.trim() || null, null),
              ),
            close: () => setContextPath(null),
          },
    editTarget,
    editFor,
    moveThreads,
    moveMenu,
    applyMoveMenuPick,
    showMoveMenu,
    startNewFolder: (threads: ReadonlyArray<ScopedThreadRef>) =>
      startEdit({ kind: "new", parent: null, threads }, ""),
    openFolderMenu,
    openSortMenu,
    runFolderAction,
    applyDrop,
    previewDrop,
  };
}
