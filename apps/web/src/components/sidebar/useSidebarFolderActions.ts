import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type ContextMenuItem,
  type ContextMenuSource,
  matchKnownThreadFolder,
  moveSidebarTopFolder,
  parseThreadFolderPath,
  removeSidebarFolder,
  renameSidebarFolder,
  renameThreadFolderPath,
  setSidebarFolderIcon,
  setSidebarFolderSort,
  upsertSidebarFolder,
  type ScopedThreadRef,
  type SidebarFolderEntry,
  type SidebarFolderSort,
  threadFolderOf,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { readLocalApi } from "../../localApi";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { planSidebarFolderDrop, type SidebarUserFolder } from "../../sidebarUserFolders";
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
  | "remove"
  | `sort:${SidebarFolderSort}`
  | `icon:${string}`
  | `move-into:${string}`;

export function useSidebarFolderActions(input: {
  readonly folders: ReadonlyArray<SidebarUserFolder<EnvironmentThreadShell>>;
  readonly childrenByParentKey: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>;
  /** Every listed thread, settled ones too, so a rename reaches all the app has loaded. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly layout: ReadonlyArray<SidebarFolderEntry>;
  readonly layoutWritable: boolean;
  readonly saveLayout: (next: ReadonlyArray<SidebarFolderEntry>) => void;
  readonly moveThreadToFolder: (
    target: ScopedThreadRef,
    folder: string | null,
    options?: { readonly undoable?: boolean },
  ) => Promise<AtomCommandResult<unknown, unknown> | null>;
  readonly onNewThreadInFolder: ((path: string) => void) | null;
}) {
  const gt = useGT();
  const sortChoices = (sort: SidebarFolderSort): ContextMenuItem<`sort:${SidebarFolderSort}`>[] =>
    (
      [
        ["state", gt("State"), gt("needs you first")],
        ["activity", gt("Last activity"), gt("latest first")],
        ["created", gt("Created"), gt("newest first")],
        ["title", gt("Title"), gt("A to Z")],
        ["manual", gt("My order"), gt("drag to arrange")],
      ] as const
    ).map(([value, label, detail]) => ({
      id: `sort:${value}` as const,
      label,
      detail,
      checked: sort === value,
    }));
  const [editTarget, setEditTarget] = useState<SidebarFolderEditTarget | null>(null);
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
          title: gt("Could not move {failed} of {total} threads", {
            failed,
            total: moves.length,
          }),
          description: gt("The others moved. Try again when the connection is back."),
        }),
      );
    }
  };

  const moveThreads = (refs: ReadonlyArray<ScopedThreadRef>, path: string | null) => {
    const moves = new Map<string, { ref: ScopedThreadRef; folder: string | null }>();
    for (const ref of refs) {
      // A parent takes the children drawn under it along.
      const children = input.childrenByParentKey.get(scopedThreadKey(ref)) ?? [];
      for (const target of [
        ref,
        ...children.map((child) => scopeThreadRef(child.environmentId, child.id)),
      ]) {
        moves.set(scopedThreadKey(target), { ref: target, folder: path });
      }
    }
    return runMoves([...moves.values()], true);
  };

  const retag = (map: (path: string) => string | null | undefined) =>
    runMoves(
      input.threads.flatMap((thread) => {
        const current = threadFolderOf(thread.source.tags)?.path;
        const next = current === undefined ? undefined : map(current);
        return next === undefined
          ? []
          : [{ ref: scopeThreadRef(thread.environmentId, thread.id), folder: next }];
      }),
      false,
    );

  // The layout follows once the threads have moved; a rename into an existing folder merges them.
  const renameFolder = async (from: string, to: string) => {
    await retag((path) => renameThreadFolderPath(path, from, to) ?? undefined);
    input.saveLayout(renameSidebarFolder(input.layout, from, to));
  };

  const refuseName = () =>
    toastManager.add({
      type: "warning",
      title: gt("Folder name not used"),
      description: gt(
        "A name has 1 to 60 characters. Folders go two levels deep: Top, or Top/Sub for a new folder.",
      ),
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
          : parseThreadFolderPath(parsed.sub === null ? name : `${parsed.top}/${name}`);
      if (next === null) {
        refuseName();
        return;
      }
      const path = matchKnownThreadFolder(next.path, knownPaths);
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
      input.saveLayout(upsertSidebarFolder(input.layout, path));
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
      layout: input.layout,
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
      if (rename !== null) {
        await retag((path) => renameThreadFolderPath(path, rename.from, rename.to) ?? undefined);
      }
      input.saveLayout(plan.layout);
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
      layout: input.layout,
      knownPaths,
      displayedTops: topPaths,
      from,
      to,
      zone,
      unitKeysOf: (path) =>
        input.folders.find((folder) => folder.path === path)?.units.map((unit) => unit.key) ?? [],
    });
    const name = to.replace("/", " / ");
    if (plan !== null) {
      return {
        ok: true,
        label:
          zone === "into"
            ? gt("Move into {folder}", { folder: name })
            : zone === "before"
              ? gt("Place before {folder}", { folder: name })
              : gt("Place after {folder}", { folder: name }),
      };
    }
    const fromName = from.split("/").at(-1) ?? from;
    if (
      zone === "into" &&
      (to.includes("/") || knownPaths.some((path) => path.startsWith(`${from}/`)))
    ) {
      return { ok: false, label: gt("Folders go two levels deep") };
    }
    if (zone === "into" && knownPaths.includes(`${to}/${fromName}`)) {
      return {
        ok: false,
        label: gt("{folder} already has a folder {name}", { folder: name, name: fromName }),
      };
    }
    return { ok: false, label: gt("Cannot go here") };
  };

  const openFolderMenu = useStableCallback(
    (path: string, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const parsed = parseThreadFolderPath(path);
        if (!api || parsed === null) return;
        const isTop = parsed.sub === null;
        const entry = input.layout.find((candidate) => candidate.path === path);
        const sort = entry?.sort ?? "state";
        const hasSubfolders = knownPaths.some((known) => known.startsWith(`${path}/`));
        const topIndex = topPaths.indexOf(path);
        const writable = input.layoutWritable;
        const items: ContextMenuItem<FolderMenuId>[] = [
          ...(input.onNewThreadInFolder
            ? [{ id: "new-thread" as const, label: gt("New thread here") }]
            : []),
          ...(isTop
            ? [{ id: "new-subfolder" as const, label: gt("New subfolder…"), disabled: !writable }]
            : []),
          { id: "rename", label: gt("Rename…"), separatorBefore: true },
          ...(isTop
            ? [
                {
                  id: `sort:${sort}` as const,
                  label: gt("Sort by"),
                  disabled: !writable,
                  children: sortChoices(sort),
                },
              ]
            : []),
          ...(isTop
            ? [
                {
                  id: "icon:" as const,
                  label: gt("Icon"),
                  disabled: !writable,
                  children: [
                    { id: "icon:" as const, label: gt("None"), checked: entry?.icon === undefined },
                    ...Object.keys(SIDEBAR_FOLDER_ICONS).map((name) => ({
                      id: `icon:${name}` as const,
                      label: name,
                      checked: entry?.icon === name,
                    })),
                  ],
                },
              ]
            : []),
          ...(isTop
            ? [
                {
                  id: "move-up" as const,
                  label: gt("Move up"),
                  disabled: !writable || topIndex <= 0,
                  separatorBefore: true,
                },
                {
                  id: "move-down" as const,
                  label: gt("Move down"),
                  disabled: !writable || topIndex < 0 || topIndex >= topPaths.length - 1,
                },
                ...(hasSubfolders
                  ? []
                  : [
                      {
                        id: "move-into:" as const,
                        label: gt("Move into"),
                        disabled: topPaths.length < 2,
                        children: topPaths
                          .filter((top) => top !== path)
                          .map((top) => ({ id: `move-into:${top}` as const, label: top })),
                      },
                    ]),
              ]
            : [
                {
                  id: "move-to-top" as const,
                  label: gt("Move to top level"),
                  separatorBefore: true,
                },
              ]),
          { id: "remove", label: gt("Remove folder"), destructive: true, separatorBefore: true },
        ];
        const clicked = await settlePromise(() => api.contextMenu.show(items, position, source));
        if (clicked._tag === "Failure" || clicked.value === null) return;
        const picked = clicked.value;
        if (picked.startsWith("sort:")) {
          input.saveLayout(
            setSidebarFolderSort(input.layout, path, picked.slice(5) as SidebarFolderSort),
          );
          return;
        }
        if (picked.startsWith("icon:")) {
          const icon = picked.slice(5);
          input.saveLayout(setSidebarFolderIcon(input.layout, path, icon === "" ? null : icon));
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
          case "rename":
            startEdit({ kind: "rename", path }, parsed.sub ?? parsed.top);
            return;
          case "move-up":
            input.saveLayout(
              moveSidebarTopFolder(input.layout, topPaths, path, topPaths[topIndex - 1] ?? null),
            );
            return;
          case "move-down":
            input.saveLayout(
              moveSidebarTopFolder(input.layout, topPaths, path, topPaths[topIndex + 2] ?? null),
            );
            return;
          case "move-to-top": {
            const last = topPaths.at(-1);
            if (last !== undefined) applyDrop(path, last, "after");
            return;
          }
          case "remove": {
            const count = sessionCount(path);
            if (
              count > 0 &&
              !(await api.dialogs.confirm(
                gt('Remove folder "{folder}"? Its threads go back to their projects.', {
                  folder: path,
                }),
              ))
            ) {
              return;
            }
            await retag((current) =>
              renameThreadFolderPath(current, path, path) === null ? undefined : null,
            );
            if (input.layoutWritable) input.saveLayout(removeSidebarFolder(input.layout, path));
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
        input.saveLayout(
          setSidebarFolderSort(input.layout, path, clicked.value.slice(5) as SidebarFolderSort),
        );
      })();
    },
  );

  return {
    knownPaths,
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
    applyDrop,
    previewDrop,
  };
}
