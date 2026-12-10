import type { ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThreadPlaceDetails } from "./ThreadPlaceCrumb";

it("shows the session's folder, project source, family and contexts, and opens a relative", async () => {
  const onOpenThread = vi.fn();
  await using _screen = await render(
    <ThreadPlaceDetails
      onOpenThread={onOpenThread}
      place={{
        folder: "Customers/Acme",
        project: { title: "Acme", root: "/work/acme" },
        projectSource: { kind: "folder", from: "Customers" },
        parent: { id: "lead", title: "Weekly triage" },
        children: [{ id: "c1", title: "Logs", waits: true }],
        contexts: [
          { path: "Customers", text: "Customer sites.", by: null },
          { path: "Customers/Acme", text: "Site Acme.", by: "lead" },
        ],
      }}
    />,
  );
  await expect.element(page.getByText("Folder: Customers / Acme")).toBeInTheDocument();
  await expect.element(page.getByText("Project: Acme · from Customers")).toBeInTheDocument();
  await expect.element(page.getByText(/waits for you/)).toBeInTheDocument();
  await expect
    .element(page.getByText("Customers / Acme (written by an agent): Site Acme."))
    .toBeInTheDocument();
  await page.getByRole("button", { name: "Weekly triage" }).click();
  expect(onOpenThread).toHaveBeenCalledWith("lead" as ThreadId);
});
