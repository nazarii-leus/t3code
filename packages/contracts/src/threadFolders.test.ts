import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  childSessionDepth,
  drawnDescendantsInFolder,
  effectiveThreadFolder,
  subSessionParentOf,
  taskParentOf,
  matchKnownThreadFolder,
  moveSidebarTopFolder,
  otherThreadFolders,
  placeSidebarFolderUnit,
  removeSidebarFolder,
  renameSidebarFolder,
  setSidebarFolderIcon,
  setSidebarFolderProject,
  sidebarFolderProject,
  setSidebarFolderSort,
  upsertSidebarFolder,
  parseThreadFolderPath,
  planThreadFolderTagChanges,
  renameThreadFolderPath,
  threadDrawnParentOf,
  threadFolderOf,
  threadParentTag,
  threadParentTagOf,
  withThreadFolderTag,
  resolveThreadPlacement,
} from "./threadFolders.ts";
import { ThreadTag } from "./threadTags.ts";

describe("parseThreadFolderPath", () => {
  it("accepts one to four trimmed segments", () => {
    expect(parseThreadFolderPath(" Customers ")).toEqual({
      path: "Customers",
      top: "Customers",
      sub: null,
    });
    expect(parseThreadFolderPath("Customers / PuL")).toEqual({
      path: "Customers/PuL",
      top: "Customers",
      sub: "PuL",
    });
    expect(parseThreadFolderPath("Customers / PuL / Fleet update / Logs")).toEqual({
      path: "Customers/PuL/Fleet update/Logs",
      top: "Customers",
      sub: "PuL/Fleet update/Logs",
    });
  });

  it.each([
    "",
    " / ",
    "A/",
    "/B",
    "A/B/C/D/E",
    `${"x".repeat(61)}`,
    // Longer than a folder tag can hold.
    `${"x".repeat(60)}/${"y".repeat(60)}/zzzz`,
    "A\nB",
  ])("refuses %j", (input) => {
    expect(parseThreadFolderPath(input)).toBeNull();
  });
});

describe("folder and parent tags", () => {
  it("reads the last valid folder tag", () => {
    expect(threadFolderOf(["in:Tasks", "other", "in:Customers/PuL", "in:A/B/C/D/E"])?.path).toBe(
      "Customers/PuL",
    );
    expect(threadFolderOf(["in:", "private"])).toBeNull();
    expect(threadFolderOf(undefined)).toBeNull();
  });

  it("reads the last parent tag", () => {
    expect(threadParentTagOf(["parent:a", threadParentTag("b")])).toBe("b");
    expect(threadParentTagOf(["parent:"])).toBeNull();
  });

  it("fits a parent tag for a 75-character thread id and refuses 129 characters", () => {
    const decode = Schema.decodeUnknownExit(ThreadTag);
    expect(decode(threadParentTag("t".repeat(75)))._tag).toBe("Success");
    expect(decode("x".repeat(129))._tag).toBe("Failure");
  });
});

describe("planThreadFolderTagChanges", () => {
  it("adds the new folder before removing every other folder tag", () => {
    expect(planThreadFolderTagChanges(["keep", "in:Tasks", "in:"], "Customers/PuL")).toEqual([
      { tag: "in:Customers/PuL", tagged: true },
      { tag: "in:Tasks", tagged: false },
      { tag: "in:", tagged: false },
    ]);
  });

  it("changes nothing when the folder is already the only folder tag", () => {
    expect(planThreadFolderTagChanges(["keep", "in:Tasks"], "Tasks")).toEqual([]);
  });

  it("only removes the others when the folder tag is present but not last", () => {
    expect(planThreadFolderTagChanges(["in:Tasks", "in:Team"], "Tasks")).toEqual([
      { tag: "in:Team", tagged: false },
    ]);
  });

  it("ends with the same tags as the optimistic update", () => {
    for (const [tags, path] of [
      [["keep", "in:Tasks", "in:"], "Customers/PuL"],
      [["in:Tasks", "in:Team"], "Tasks"],
      [["in:Tasks", "keep"], null],
    ] as const) {
      let applied: string[] = [...tags];
      for (const change of planThreadFolderTagChanges(tags, path)) {
        applied = change.tagged
          ? [...applied, change.tag]
          : applied.filter((tag) => tag !== change.tag);
      }
      expect(applied).toEqual(withThreadFolderTag(tags, path));
    }
  });

  it("unfiles by removing every folder tag", () => {
    expect(planThreadFolderTagChanges(["in:Tasks", "keep"], null)).toEqual([
      { tag: "in:Tasks", tagged: false },
    ]);
    expect(planThreadFolderTagChanges(["keep"], null)).toEqual([]);
  });
});

describe("renameThreadFolderPath", () => {
  it("moves the folder and anything under it", () => {
    expect(renameThreadFolderPath("Customers", "Customers", "Clients")).toBe("Clients");
    expect(renameThreadFolderPath("Customers/PuL", "Customers", "Clients")).toBe("Clients/PuL");
    expect(renameThreadFolderPath("Customers/PuL", "Customers/PuL", "Tasks/PuL")).toBe("Tasks/PuL");
    expect(renameThreadFolderPath("CustomersX", "Customers", "Clients")).toBeNull();
  });
});

describe("matchKnownThreadFolder", () => {
  it("reuses an existing spelling ignoring case, per segment", () => {
    const known = ["Customers", "Customers/PuL", "Tasks"];
    expect(matchKnownThreadFolder("customers/pul", known)).toBe("Customers/PuL");
    expect(matchKnownThreadFolder("customers/Brummer", known)).toBe("Customers/Brummer");
    expect(matchKnownThreadFolder("Team", known)).toBe("Team");
  });

  it("treats accents, hyphens and spaces as the same customer", () => {
    const known = ["Customers", "Customers/Brüggen", "Customers/Meier-Tobler"];
    expect(matchKnownThreadFolder("Customers/Bruggen", known)).toBe("Customers/Brüggen");
    expect(matchKnownThreadFolder("customers/meier tobler", known)).toBe("Customers/Meier-Tobler");
    expect(matchKnownThreadFolder("Customers/MeierTobler", known)).toBe("Customers/Meier-Tobler");
    expect(matchKnownThreadFolder("Customers/Meier", known)).toBe("Customers/Meier");
  });

  it("keeps a spelling that exists as written, and lets a rename respell its own folder", () => {
    const known = ["Customers", "Customers/Brüggen", "Customers/Bruggen", "Customers/Meier Tobler"];
    expect(matchKnownThreadFolder("Customers/Bruggen", known)).toBe("Customers/Bruggen");
    const renamed = (to: string, from: string) =>
      matchKnownThreadFolder(to, otherThreadFolders(known, from));
    expect(renamed("Customers/Meier-Tobler", "Customers/Meier Tobler")).toBe(
      "Customers/Meier-Tobler",
    );
    expect(renamed("Customers/Brüggen", "Customers/Bruggen")).toBe("Customers/Brüggen");
    expect(renamed("customers", "Customers")).toBe("customers");
  });
});

describe("folder projects", () => {
  it("gives a subfolder its parent's project unless it names its own", () => {
    const layout = setSidebarFolderProject(
      setSidebarFolderProject(
        [{ path: "Tasks" }, { path: "Tasks/Reviews" }, { path: "Customers" }],
        "Tasks",
        "project-tasks",
      ),
      "Customers/PuL",
      "project-pul",
    );
    expect(sidebarFolderProject(layout, "Tasks")).toBe("project-tasks");
    expect(sidebarFolderProject(layout, "Tasks/Reviews")).toBe("project-tasks");
    expect(sidebarFolderProject(layout, "Tasks/New")).toBe("project-tasks");
    expect(sidebarFolderProject(layout, "Customers/PuL")).toBe("project-pul");
    expect(sidebarFolderProject(layout, "Customers/Kaufland")).toBeNull();
    expect(sidebarFolderProject(layout, "Customers")).toBeNull();
    expect(sidebarFolderProject(layout, "Other")).toBeNull();
    const own = setSidebarFolderProject(layout, "Tasks/Reviews", "project-reviews");
    expect(sidebarFolderProject(own, "Tasks/Reviews")).toBe("project-reviews");
    const cleared = setSidebarFolderProject(own, "Tasks", null);
    expect(sidebarFolderProject(cleared, "Tasks")).toBeNull();
    expect(cleared.find((entry) => entry.path === "Tasks")).toEqual({ path: "Tasks" });
  });
});

describe("layout edits", () => {
  it("adds, renames and removes folders with their subfolders", () => {
    const added = upsertSidebarFolder(upsertSidebarFolder([], "Customers/PuL"), "Customers");
    expect(added).toEqual([{ path: "Customers" }, { path: "Customers/PuL" }]);
    const renamed = renameSidebarFolder(
      [
        { path: "Customers", icon: "users" },
        { path: "Customers/PuL", sort: "title" },
      ],
      "Customers",
      "Clients",
    );
    expect(renamed).toEqual([
      { path: "Clients", icon: "users" },
      { path: "Clients/PuL", sort: "title" },
    ]);
    expect(removeSidebarFolder(renamed, "Clients")).toEqual([]);
    // A merge keeps what the folder merged into has, and takes the rest from the other.
    expect(
      renameSidebarFolder(
        [
          { path: "Brümmer", project: "p1", context: "Old.", contextBy: "t9", icon: "flag" },
          { path: "Brummer", icon: "users" },
        ],
        "Brümmer",
        "Brummer",
      ),
    ).toEqual([
      { path: "Brummer", icon: "users", project: "p1", context: "Old.", contextBy: "t9" },
    ]);
    expect(
      removeSidebarFolder(
        [{ path: "Tasks", sort: "manual", order: ["/Sub", "t1"] }, { path: "Tasks/Sub" }],
        "Tasks/Sub",
      ),
    ).toEqual([{ path: "Tasks", sort: "manual", order: ["t1"] }]);
  });

  it("sets and clears an icon and a sort, adding the folder when it is not saved yet", () => {
    const withIcon = setSidebarFolderIcon([], "Team", "users");
    expect(withIcon).toEqual([{ path: "Team", icon: "users" }]);
    expect(setSidebarFolderIcon(withIcon, "Team", null)).toEqual([{ path: "Team" }]);
    expect(setSidebarFolderSort(withIcon, "Team/Daily", "title")).toEqual([
      { path: "Team", icon: "users" },
      { path: "Team/Daily", sort: "title" },
    ]);
  });

  it("moves a top folder among the drawn ones and saves the whole order", () => {
    expect(moveSidebarTopFolder([{ path: "B", icon: "star" }], ["B", "A", "C"], "C", "B")).toEqual([
      { path: "C" },
      { path: "B", icon: "star" },
      { path: "A" },
    ]);
    expect(moveSidebarTopFolder([], ["A", "B"], "A", null)).toEqual([{ path: "B" }, { path: "A" }]);
  });

  it("places a unit before or after another and saves the drawn order", () => {
    expect(
      placeSidebarFolderUnit(
        [{ path: "Tasks", sort: "manual" }],
        "Tasks",
        ["t1", "/Sub", "t2"],
        "t2",
        "t1",
        "before",
      ),
    ).toEqual([{ path: "Tasks", sort: "manual", order: ["t2", "t1", "/Sub"] }]);
    expect(placeSidebarFolderUnit([], "Tasks", ["t1", "t2"], "t1", "t2", "after")).toEqual([
      { path: "Tasks", sort: "manual", order: ["t2", "t1"] },
    ]);
  });
});

describe("resolveThreadPlacement", () => {
  const layout = [
    { path: "Customers" },
    { path: "Customers/Acme", project: "acme" },
    { path: "Customers/Gone", project: "archived" },
    { path: "Tasks", project: "tasks" },
    { path: "Other" },
  ];
  const isOpenProject = (project: string) => project !== "archived";
  const place = (
    input: Omit<Parameters<typeof resolveThreadPlacement>[0], "layout" | "isOpenProject">,
  ) => {
    const { folder, project, from } = resolveThreadPlacement({ ...input, layout, isOpenProject });
    return [folder, project, from];
  };
  const inAcme = { folder: "Customers/Acme", project: "tasks" };

  it("places every way of making a thread by the one rule", () => {
    // A folder's + or menu: that folder and its project, else someone picks one.
    expect(place({ folder: "Customers/Acme", fromHere: false })).toEqual([
      "Customers/Acme",
      "acme",
      "folder",
    ]);
    expect(place({ folder: "Other", fromHere: false })).toEqual(["Other", null, "ask"]);
    // New from the open thread: its folder and the folder's project, else the open thread's project.
    expect(place({ origin: inAcme, fromHere: true })).toEqual(["Customers/Acme", "acme", "folder"]);
    expect(place({ origin: { folder: "Other", project: "tasks" }, fromHere: true })).toEqual([
      "Other",
      "tasks",
      "origin",
    ]);
    // No folders at all: the open or last-used project, as before folders.
    expect(place({ origin: { folder: null, project: "p" }, fromHere: true })).toEqual([
      null,
      "p",
      "origin",
    ]);
    // A project row's + names its project and no folder.
    expect(place({ project: "kaufland", origin: inAcme, fromHere: false })).toEqual([
      null,
      "kaufland",
      "named",
    ]);
    // An agent naming another folder: that folder's project, else its own.
    expect(place({ folder: "Tasks", origin: inAcme, fromHere: true })).toEqual([
      "Tasks",
      "tasks",
      "folder",
    ]);
    expect(place({ folder: "Other", origin: inAcme, fromHere: true })).toEqual([
      "Other",
      "tasks",
      "origin",
    ]);
    expect(place({ folder: null, origin: inAcme, fromHere: true })).toEqual([
      null,
      "tasks",
      "origin",
    ]);
    // A fork, side chat or delegated task shares its origin's checkout, so keeps its project.
    expect(place({ origin: inAcme, fromHere: true, sharesCheckout: true })).toEqual([
      "Customers/Acme",
      "tasks",
      "origin",
    ]);
  });

  it("inherits a project through every level down to a folder inside a customer's folder", () => {
    expect(place({ folder: "Customers/Acme/Migration/Logs", fromHere: false })).toEqual([
      "Customers/Acme/Migration/Logs",
      "acme",
      "folder",
    ]);
  });

  it("passes over an archived folder project and says which", () => {
    const byFolder = resolveThreadPlacement({
      folder: "Customers/Gone",
      fromHere: false,
      layout,
      isOpenProject,
    });
    expect([byFolder.project, byFolder.from, byFolder.closedFolderProject]).toEqual([
      null,
      "ask",
      "archived",
    ]);
    const fromHere = resolveThreadPlacement({
      origin: { folder: "Customers/Gone", project: "tasks" },
      fromHere: true,
      layout,
      isOpenProject,
    });
    expect([fromHere.project, fromHere.from, fromHere.closedFolderProject]).toEqual([
      "tasks",
      "origin",
      "archived",
    ]);
  });
});

describe("a thread's folder and what moves with it", () => {
  const thread = (id: string, tags: string[], relationship: string | null = null, parent = "") => ({
    id,
    tags,
    lineage: { relationshipToParent: relationship, parentThreadId: parent || null },
  });
  const threads = [
    thread("lead", ["in:Customers/Acme"]),
    thread("child", ["parent:lead", "in:Customers/Acme"]),
    thread("untagged", ["parent:lead"]),
    thread("below-untagged", ["parent:untagged", "in:Customers/Acme"]),
    thread("elsewhere", ["parent:lead", "in:Tasks"]),
    thread("below-elsewhere", ["parent:elsewhere", "in:Customers/Acme"]),
    thread("task", ["parent:lead", "in:Old"], "subagent", "child"),
  ];
  const find = (id: string) => threads.find((entry) => entry.id === id);

  it("puts a child with no folder of its own where its parent is", () => {
    expect(threads.map((entry) => effectiveThreadFolder(entry, find))).toEqual([
      "Customers/Acme",
      "Customers/Acme",
      "Customers/Acme",
      "Customers/Acme",
      "Tasks",
      "Customers/Acme",
      "Customers/Acme",
    ]);
    // Its parent is not listed, or the threads name each other.
    expect(effectiveThreadFolder(thread("orphan", ["parent:gone"]), find)).toBeNull();
    const loop = [thread("a", ["parent:b"]), thread("b", ["parent:a"])];
    expect(
      effectiveThreadFolder(loop[0]!, (id) => loop.find((entry) => entry.id === id)),
    ).toBeNull();
  });

  it("moves what is drawn under a thread in its folder, from any level", () => {
    const moved = (root: string, folder: string | null) =>
      drawnDescendantsInFolder(threads, root, folder).map((entry) => entry.id);
    expect(moved("lead", "Customers/Acme")).toEqual(["child", "below-untagged", "task"]);
    expect(moved("untagged", "Customers/Acme")).toEqual(["below-untagged"]);
    expect(moved("elsewhere", "Tasks")).toEqual([]);
    const loose = [thread("x", []), thread("y", ["parent:x"])];
    expect(drawnDescendantsInFolder(loose, "x", null).map((entry) => entry.id)).toEqual(["y"]);
  });

  it("knows a sub-session from a task or fork that copied its tags", () => {
    expect(subSessionParentOf(thread("child", ["parent:lead"]))).toBe("lead");
    expect(subSessionParentOf(thread("task", ["parent:lead"], "subagent", "child"))).toBeNull();
    expect(subSessionParentOf(thread("fork", ["parent:lead"], "fork", "child"))).toBeNull();
    expect(subSessionParentOf(thread("free", ["parent:none"]))).toBeNull();
  });

  it("draws a task under its detached fork even when it inherited the fork's tag", () => {
    expect(threadDrawnParentOf(thread("fork", ["parent:none"], "fork", "root"))).toBeNull();
    expect(threadDrawnParentOf(thread("task", ["parent:none"], "subagent", "fork"))).toBe("fork");
  });

  it("knows whose messages are part of a thread's task", () => {
    expect(taskParentOf(thread("child", ["parent:lead"]))).toBe("lead");
    expect(taskParentOf(thread("task", ["parent:lead"], "subagent", "child"))).toBe("child");
    expect(taskParentOf(thread("fork", ["parent:lead"], "fork", "child"))).toBeNull();
    expect(taskParentOf(thread("top", []))).toBeNull();
  });
});

it("keeps the saved order of the folders below a renamed one, and drops a removed one's", () => {
  const layout = [
    { path: "A", sort: "manual" as const, order: ["/B/C", "/B", "t1", "/D"] },
    { path: "A/B" },
  ];
  expect(renameSidebarFolder(layout, "A/B", "A/E")[0]?.order).toEqual(["/E/C", "/E", "t1", "/D"]);
  expect(renameSidebarFolder(layout, "A/B", "F")[0]?.order).toEqual(["t1", "/D"]);
  expect(removeSidebarFolder(layout, "A/B")[0]?.order).toEqual(["t1", "/D"]);
});

it("counts the levels of parents above a thread, through forks and tasks, safe from loops", () => {
  const threads = [
    { id: "a", tags: [], lineage: { relationshipToParent: null, parentThreadId: null } },
    { id: "b", tags: ["parent:a"], lineage: { relationshipToParent: null, parentThreadId: null } },
    { id: "c", tags: [], lineage: { relationshipToParent: "fork", parentThreadId: "b" } },
    { id: "x", tags: ["parent:y"], lineage: { relationshipToParent: null, parentThreadId: null } },
    { id: "y", tags: ["parent:x"], lineage: { relationshipToParent: null, parentThreadId: null } },
  ];
  const find = (id: string) => threads.find((thread) => thread.id === id);
  expect(threads.map((thread) => childSessionDepth(thread, find))).toEqual([0, 1, 2, 1, 1]);
});
