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
  type ContextMenuItem,
  type EnvironmentId,
  type ContextMenuSource,
  matchKnownThreadFolder,
  otherThreadFolders,
  parseThreadFolderPath,
  removeSidebarFolder,
  renameSidebarFolder,
  renameThreadFolderPath,
  setSidebarFolderAgentContextEdits,
  setSidebarFolderContext,
  setSidebarFolderIcon,
  setSidebarFolderProject,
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
  | "move-to"
  | "sort-subfolders"
  | "remove"
  | `sort:${SidebarFolderSort}`
  | `icon:${string}`
  | `project:${string}`
  | `move-into:${string}`
  | "context"
  | "agent-context-off";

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
  /**
   * Renames or removes a folder on the primary machine, for all its threads, settled ones too;
   * false when it could not, and the app then edits what it holds itself.
   */
  readonly editFolderOnPrimary: (
    edit:
      | { readonly action: "rename"; readonly from: string; readonly to: string }
      | { readonly action: "remove"; readonly path: string },
  ) => Promise<boolean>;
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

  const retag = (map: (path: string) => string | null | undefined, skipPrimary = false) =>
    runMoves(
      input.threads.flatMap((thread) => {
        if (skipPrimary && thread.environmentId === input.primaryEnvironmentId) return [];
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
    const onPrimary = await input.editFolderOnPrimary({ action: "rename", from, to });
    await retag((path) => renameThreadFolderPath(path, from, to) ?? undefined, onPrimary);
    if (!onPrimary) input.saveLayout(renameSidebarFolder(input.layout, from, to));
  };

  const refuseName = () =>
    toastManager.add({
      type: "warning",
      title: gt`Folder name not used`,
      description: gt`A name has 1 to 60 characters, and folders go four levels deep.`,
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
    const name = to.replaceAll("/", " / ");
    if (plan !== null) {
      return {
        ok: true,
        label:
          zone === "into"
            ? gt`Move into ${{ folder: name }}`
            : zone === "before"
              ? gt`Place before ${{ folder: name }}`
              : gt`Place after ${{ folder: name }}`,
      };
    }
    const fromName = from.split("/").at(-1) ?? from;
    // A drag nests a top folder one level; deeper folders are made with New subfolder.
    if (
      zone === "into" &&
      (to.includes("/") || knownPaths.some((path) => path.startsWith(`${from}/`)))
    ) {
      return { ok: false, label: gt`A drag nests one level; use New subfolder for deeper` };
    }
    if (zone === "into" && knownPaths.includes(`${to}/${fromName}`)) {
      return {
        ok: false,
        label: gt`${{ folder: name }} already has a folder ${{ name: fromName }}`,
      };
    }
    return { ok: false, label: gt`Cannot go here` };
  };

  // Where a folder sits among its siblings: the top folders, or its parent's subfolders.
  const siblingsOf = (path: string) => {
    const parsed = parseThreadFolderPath(path);
    if (parsed === null || parsed.sub === null) return topPaths;
    return (
      input.folders
        .find((folder) => folder.path === parsed.top)
        ?.units.flatMap((unit) => (unit.kind === "subfolder" ? [unit.path] : [])) ?? []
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
        const hasSubfolders = knownPaths.some((known) => known.startsWith(`${path}/`));
        const siblings = siblingsOf(path);
        const index = siblings.indexOf(path);
        const writable = input.layoutWritable;
        const otherTops = topPaths.filter((top) => top !== (isTop ? path : parsed.top));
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
                label: isTop ? gt`Ask each time` : gt`Same as ${{ folder: parsed.top }}`,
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
          ...(isTop
            ? hasSubfolders
              ? []
              : [
                  {
                    id: "move-into:" as const,
                    label: gt`Move into`,
                    disabled: otherTops.length === 0,
                    children: otherTops.map((top) => ({
                      id: `move-into:${top}` as const,
                      label: top,
                    })),
                  },
                ]
            : // A folder below a subfolder keeps its place; drags and moves nest one level.
              path.split("/").length > 2
              ? []
              : [
                  {
                    id: "move-to" as const,
                    label: gt({ context: "move a subfolder to another folder" })`Move to`,
                    children: [
                      ...otherTops.map((top) => ({ id: `move-into:${top}` as const, label: top })),
                      {
                        id: "move-to-top" as const,
                        label: gt`Top level`,
                        separatorBefore: otherTops.length > 0,
                      },
                    ],
                  },
                ]),
          { id: "remove", label: gt`Remove folder…`, destructive: true, separatorBefore: true },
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
        if (picked.startsWith("project:")) {
          const project = picked.slice("project:".length);
          input.saveLayout(setSidebarFolderProject(input.layout, path, project || null));
          return;
        }
        if (picked === "context") {
          setContextPath(path);
          return;
        }
        if (picked === "agent-context-off") {
          input.saveLayout(setSidebarFolderAgentContextEdits(input.layout, path, false));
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
            input.saveLayout(clearSidebarSubfolderOrder(input.layout, path));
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
            const where =
              up === null
                ? gt`Its threads stay, without a folder.`
                : gt`Its threads move up to "${{ folder: up }}".`;
            if (
              (count > 0 || settings) &&
              !(await api.dialogs.confirm(
                settings
                  ? gt`Remove folder "${{ folder: path }}"? ${{ where }} Its project and context settings go too.`
                  : gt`Remove folder "${{ folder: path }}"? ${{ where }}`,
              ))
            ) {
              return;
            }
            const onPrimary = await input.editFolderOnPrimary({ action: "remove", path });
            await retag(
              (current) => (renameThreadFolderPath(current, path, path) === null ? undefined : up),
              onPrimary,
            );
            if (!onPrimary && input.layoutWritable) {
              input.saveLayout(removeSidebarFolder(input.layout, path));
            }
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
    /** The folder whose context dialog is open, and how to save or close it. */
    contextEdit:
      contextPath === null
        ? null
        : {
            path: contextPath,
            save: (text: string) =>
              input.saveLayout(
                setSidebarFolderContext(input.layout, contextPath, text.trim() || null, null),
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
