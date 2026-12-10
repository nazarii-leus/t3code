import { setSidebarFolderIcon, setSidebarFolderSort } from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useUpdatePrimarySettings } from "./useSettings";
import { useSidebarFolderLayout } from "./useSidebarFolderLayout";

vi.mock("./useSettings", { spy: true });

it("builds a second edit on the first until the server has answered", async () => {
  const saves: Array<{ layout: unknown; fail: () => void }> = [];
  vi.mocked(useUpdatePrimarySettings).mockReturnValue(((
    patch: { sidebarFolders: unknown },
    options?: { onFailed?: () => void },
  ) => {
    saves.push({ layout: patch.sidebarFolders, fail: () => options?.onFailed?.() });
  }) as never);
  let saved = { ...DEFAULT_SERVER_SETTINGS, sidebarFolders: [{ path: "Team" }] };
  using _settings = vi.spyOn(appAtomRegistry, "get").mockImplementation((() => saved) as never);
  let edit!: ReturnType<typeof useSidebarFolderLayout>["edit"];
  function Probe() {
    edit = useSidebarFolderLayout().edit;
    return null;
  }
  await using _screen = await render(<Probe />);

  edit((layout) => setSidebarFolderIcon(layout, "Team", "users"));
  edit((layout) => setSidebarFolderSort(layout, "Team", "title"));
  expect(saves.at(-1)?.layout).toEqual([{ path: "Team", icon: "users", sort: "title" }]);
  // A save that failed is not built on.
  saves.at(-1)?.fail();
  edit((layout) => setSidebarFolderSort(layout, "Team", "created"));
  expect(saves.at(-1)?.layout).toEqual([{ path: "Team", sort: "created" }]);
  // The server's answer, with what others changed, is the new ground.
  saved = { ...saved, sidebarFolders: [{ path: "Team" }, { path: "Notes" }] };
  edit((layout) => setSidebarFolderIcon(layout, "Notes", "book"));
  expect(saves.at(-1)?.layout).toEqual([{ path: "Team" }, { path: "Notes", icon: "book" }]);
});
