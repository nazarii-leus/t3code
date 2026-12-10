import type { ScopedProjectRef, SidebarFolderEntry } from "@t3tools/contracts";

import { resolveFolderProjectRef } from "../lib/chatThreadActions";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects } from "../state/entities";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { primaryServerSettingsAtom } from "../state/server";

import {
  usePrimarySettings,
  usePrimarySettingsAvailable,
  useUpdatePrimarySettings,
} from "./useSettings";

type Layout = ReadonlyArray<SidebarFolderEntry>;

// The last edit sent, and the saved layout it was made on: until the server's answer replaces
// that one, a second edit builds on the first instead of undoing it.
let sent: { readonly on: Layout; readonly layout: Layout } | null = null;

/** Folder order, icons and sort live in the primary environment's server settings. */
export function useSidebarFolderLayout() {
  const layout = usePrimarySettings((settings) => settings.sidebarFolders);
  const available = usePrimarySettingsAvailable();
  const updateSettings = useUpdatePrimarySettings();
  return {
    layout,
    available,
    save: (next: Layout) => updateSettings({ sidebarFolders: next }),
    /** Edits the layout as it is now: a menu or a move can have taken a while since it was drawn. */
    edit: (change: (layout: Layout) => Layout) => {
      const saved = appAtomRegistry.get(primaryServerSettingsAtom).sidebarFolders;
      const next = change(sent?.on === saved ? sent.layout : saved);
      sent = { on: saved, layout: next };
      updateSettings(
        { sidebarFolders: next },
        {
          onFailed: () => {
            sent = null;
          },
        },
      );
    },
  };
}

/** The project a new chat in sidebar folder `path` starts in, read now; null asks for one. */
export function readFolderProjectRef(path: string): ScopedProjectRef | null {
  return resolveFolderProjectRef(
    {
      layout: appAtomRegistry.get(primaryServerSettingsAtom).sidebarFolders,
      primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
      projects: readProjects(),
    },
    path,
  );
}
