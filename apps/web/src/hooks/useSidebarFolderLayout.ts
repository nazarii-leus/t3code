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

/** Folder order, icons and sort live in the primary environment's server settings. */
export function useSidebarFolderLayout() {
  const layout = usePrimarySettings((settings) => settings.sidebarFolders);
  const available = usePrimarySettingsAvailable();
  const updateSettings = useUpdatePrimarySettings();
  return {
    layout,
    available,
    save: (next: ReadonlyArray<SidebarFolderEntry>) => updateSettings({ sidebarFolders: next }),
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
