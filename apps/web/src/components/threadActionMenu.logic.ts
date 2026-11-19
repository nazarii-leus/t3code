import type { ContextMenuItem } from "@t3tools/contracts";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

export type ThreadActionMenuId =
  | "find"
  | "new-thread-on-branch"
  | "more"
  | "turn-into-project"
  | "project-settings"
  | "pin"
  | "unpin"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "share-guest"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "archive"
  | "delete"
  | "new-sub-session"
  | "new-sub-session:fresh"
  | "new-sub-session:fork"
  | MoveToFolderMenuId;

export type MoveToFolderMenuId =
  | "move-to-folder"
  | "move-to-folder:new"
  | "move-to-folder:none"
  | `move-to-folder:path:${string}`;

/** "Move to folder" with every folder, a new one, and back to the thread's project. */
export function buildMoveToFolderMenuItem(
  folders: { readonly paths: ReadonlyArray<string>; readonly current: string | null },
  resolve: MessageResolver = m,
  shortcut?: string | null,
): ContextMenuItem<MoveToFolderMenuId> {
  return {
    id: "move-to-folder",
    label: resolve(msg("Move to folder")),
    icon: "folder-input",
    ...(shortcut ? { detail: shortcut } : {}),
    children: [
      ...folders.paths.map((path) => ({
        id: `move-to-folder:path:${path}` as const,
        label: path.replace("/", " / "),
        checked: path === folders.current,
      })),
      {
        id: "move-to-folder:new" as const,
        label: resolve(msg("New folder…")),
        separatorBefore: folders.paths.length > 0,
      },
      {
        id: "move-to-folder:none" as const,
        label: resolve(msg("No folder")),
        disabled: folders.current === null,
      },
    ],
  };
}

export type DraftActionMenuId =
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

export function buildDraftActionMenuItems(
  options: {
    readonly hasPath: boolean;
    readonly hasBranch: boolean;
    readonly hasProject: boolean;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  return [
    {
      id: "copy",
      label: resolve(msg("Copy", { $context: "submenu of things to copy" })),
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      children: [
        ...(options.hasPath
          ? [
              {
                id: "copy-path" as const,
                label: resolve(msg("Path", { $context: "copy the file path" })),
                icon: "folder",
              },
            ]
          : []),
        ...(options.hasBranch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg("Branch", { $context: "copy the git branch name" })),
                icon: "git-branch",
              },
            ]
          : []),
      ],
    },
    ...(options.hasProject
      ? [
          {
            id: "project-settings" as const,
            label: resolve(msg("Project settings")),
            icon: "settings",
          },
        ]
      : []),
    {
      id: "discard",
      label: resolve(msg("Discard draft")),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export interface ThreadActionMenuState {
  readonly canOperate: boolean;
  readonly canFind?: boolean;
  readonly branch: string | null;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  readonly canSnoozeNow: boolean;
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects attached providers, so disable it while running. */
  readonly isRunning: boolean;
  readonly supports: {
    readonly settlement: boolean;
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    readonly pinning: boolean;
    readonly titleRegeneration: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** Guest links need their own grant, so the caller checks it instead of `canOperate`. */
  readonly canShareWithGuest?: boolean;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Set where the sidebar has folders: the known folders and the thread's own. */
  readonly folders?: { readonly paths: ReadonlyArray<string>; readonly current: string | null };
  /** Labels of the bound shortcuts, shown beside their items. */
  readonly shortcuts?: Partial<
    Record<"newSubSession" | "moveToFolder" | "pin" | "settle" | "rename", string | null>
  >;
}

/** Local navigation, read markers, and copying remain available to read-only clients. */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  return ![
    "find",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "share-guest",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
    "new-sub-session",
    "new-sub-session:fresh",
    "more",
  ].includes(action);
}

export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const detail = (label: string | null | undefined) => (label ? { detail: label } : {});
  const more: ContextMenuItem<ThreadActionMenuId>[] = [
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            label: resolve(msg("New thread on {branch}", { branch: state.branch })),
            icon: "message-square-plus",
          },
        ]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: resolve(msg("Share with guest")), icon: "user-plus" }]
      : []),
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: resolve(msg("Auto-settle behavior")),
            icon: "timer",
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: resolve(msg("Follow settings")),
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: resolve(msg("Never", { $context: "auto-settle never" })),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            icon: "folder-plus",
            disabled: state.isRunning,
          },
        ]
      : []),
    { id: "project-settings", label: resolve(msg("Project settings")), icon: "settings" },
  ];
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.canFind
      ? [{ id: "find" as const, label: resolve(msg("Find in thread")), icon: "text-search" }]
      : []),
    ...(state.folders
      ? [
          {
            id: "new-sub-session" as const,
            label: resolve(msg("New sub-session")),
            icon: "corner-down-right",
            children: [
              {
                id: "new-sub-session:fresh" as const,
                label: resolve(msg("Fresh session")),
                ...detail(state.shortcuts?.newSubSession),
              },
              {
                id: "new-sub-session:fork" as const,
                label: resolve(msg("Fork with its context")),
              },
            ],
          },
          buildMoveToFolderMenuItem(state.folders, resolve, state.shortcuts?.moveToFolder),
        ]
      : []),
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? {
                id: "unpin" as const,
                label: resolve(msg("Unpin thread")),
                icon: "pin-off",
                ...detail(state.shortcuts?.pin),
              }
            : {
                id: "pin" as const,
                label: resolve(msg("Pin thread")),
                icon: "pin",
                ...detail(state.shortcuts?.pin),
              },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? { id: "unsnooze" as const, label: resolve(msg("Wake thread")), icon: "clock" }
            : {
                id: "snooze" as const,
                label: resolve(msg("Snooze", { $context: "verb, snooze the thread" })),
                icon: "clock",
                disabled: !state.canSnoozeNow,
                children: [
                  ...state.snoozePresets.map((preset) => ({
                    id: `snooze:${preset.id}` as const,
                    label: preset.label,
                    detail: preset.whenLabel,
                  })),
                  {
                    id: "snooze:custom" as const,
                    label: resolve(msg("Custom…")),
                    separatorBefore: state.snoozePresets.length > 0,
                  },
                ],
              },
        ]
      : []),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg("Un-settle thread")),
                icon: "circle-check",
                ...detail(state.shortcuts?.settle),
              }
            : {
                id: "settle" as const,
                label: resolve(msg("Settle thread")),
                icon: "circle-check",
                ...detail(state.shortcuts?.settle),
              },
        ]
      : []),
    { id: "mark-unread", label: resolve(msg("Mark unread")), icon: "mail-open" },
    {
      id: "rename",
      label: resolve(msg("Rename thread")),
      icon: "pencil",
      ...detail(state.shortcuts?.rename),
      separatorBefore: true,
    },
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: state.isRegeneratingTitle
              ? resolve(msg("Regenerating…"))
              : resolve(msg("Regenerate title")),
            icon: "refresh-cw",
            disabled: state.isRegeneratingTitle,
          },
        ]
      : []),
    {
      id: "copy",
      label: resolve(msg("Copy", { $context: "submenu of things to copy" })),
      icon: "copy",
      children: [
        {
          id: "copy-path",
          label: resolve(msg("Path", { $context: "copy the file path" })),
          icon: "folder",
        },
        ...(state.branch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg("Branch", { $context: "copy the git branch name" })),
                icon: "git-branch",
              },
            ]
          : []),
        {
          id: "copy-thread",
          label: resolve(msg("Thread", { $context: "copy the thread contents" })),
          icon: "message-square",
        },
        { id: "copy-thread-id", label: resolve(msg("Thread ID")), icon: "hash" },
      ],
    },
    {
      id: "more",
      label: resolve(msg("More", { $context: "submenu of less used thread actions" })),
      children: more,
    },
    {
      id: "archive",
      label: resolve(msg("Archive thread")),
      icon: "archive",
      disabled: state.isRunning,
      separatorBefore: true,
    },
    {
      id: "delete",
      label: resolve(msg("Delete", { $context: "verb, delete the thread" })),
      destructive: true,
      icon: "trash",
    },
  ];
  const lock = (item: ContextMenuItem<ThreadActionMenuId>): ContextMenuItem<ThreadActionMenuId> =>
    threadActionRequiresOperate(item.id)
      ? {
          ...item,
          disabled: true,
          ...(item.children
            ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
            : {}),
        }
      : item.children
        ? { ...item, children: item.children.map(lock) }
        : item;
  return state.canOperate ? items : items.map(lock);
}
