import { describe, expect, it } from "vite-plus/test";

import { describeThreadPlace } from "./threadPlace";

const thread = (
  id: string,
  tags: ReadonlyArray<string>,
  options: { projectId?: string; relationship?: string; asks?: boolean } = {},
) => ({
  id,
  title: `Title of ${id}`,
  projectId: options.projectId ?? "acme",
  tags,
  lineage: { relationshipToParent: options.relationship ?? null },
  pendingRuntimeRequest: options.asks ? { kind: "user_input" } : null,
});

describe("describeThreadPlace", () => {
  const layout = [
    { path: "Customers", context: "Customer sites." },
    { path: "Customers/Acme", project: "acme", context: "Site Acme.", contextBy: "lead" },
  ];
  const projects = [
    { id: "acme", title: "Acme", workspaceRoot: "/work/acme" },
    { id: "tasks", title: "Tasks", workspaceRoot: "/work" },
  ];
  const lead = thread("lead", ["in:Customers/Acme"]);
  const threads = [
    lead,
    thread("child", ["parent:lead"], { asks: true }),
    thread("task", ["parent:lead"], { relationship: "subagent" }),
    thread("other", ["parent:lead", "in:Tasks"], { projectId: "tasks" }),
  ];

  it("tells the folder, the project and its source, the family and the contexts", () => {
    expect(
      describeThreadPlace({ thread: lead, folder: "Customers/Acme", layout, projects, threads }),
    ).toEqual({
      folder: "Customers/Acme",
      project: { title: "Acme", root: "/work/acme" },
      projectSource: { kind: "folder", from: "Customers/Acme" },
      parent: null,
      children: [
        { id: "child", title: "Title of child", waits: true },
        { id: "other", title: "Title of other", waits: false },
      ],
      contexts: [
        { path: "Customers", text: "Customer sites.", by: null },
        { path: "Customers/Acme", text: "Site Acme.", by: "lead" },
      ],
    });
  });

  it("names a project chosen against the folder's, and a child's parent", () => {
    const place = describeThreadPlace({
      thread: threads[3]!,
      folder: "Customers/Acme",
      layout,
      projects,
      threads,
    });
    expect(place.projectSource).toEqual({ kind: "chosen", folderProject: "Acme" });
    expect(place.parent).toEqual({ id: "lead", title: "Title of lead" });
    expect(
      describeThreadPlace({ thread: lead, folder: null, layout, projects, threads }).projectSource,
    ).toEqual({ kind: "own" });
  });
});
