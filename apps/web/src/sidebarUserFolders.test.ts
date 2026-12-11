import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  renameSidebarFolder,
  type SidebarFolderEntry,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveFolderProjectRef, startNewThreadFromContext } from "./lib/chatThreadActions";
import {
  buildSidebarUserFolders,
  filterSidebarUserFolders,
  flattenSidebarUserFolders,
  planSidebarFolderDrop,
  sidebarSubSessionRequests,
  resolveAdjacentAttentionKey,
  resolveSidebarSessionDrop,
  type SidebarAttentionClass,
  sidebarUserFolderSessionKeys,
  type SidebarFolderUnit,
} from "./sidebarUserFolders";

const ENV = EnvironmentId.make("local");

interface TestThread {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  readonly createdAt: string;
  readonly activeAt: string;
  readonly lineage: {
    readonly parentThreadId: ThreadId | null;
    readonly relationshipToParent: "fork" | "subagent" | null;
    readonly rootThreadId: ThreadId;
  };
  readonly source: { readonly tags?: ReadonlyArray<string> };
  readonly cls: SidebarAttentionClass;
}

function thread(
  id: string,
  minute: number,
  options: {
    tags?: ReadonlyArray<string>;
    forkOf?: string;
    title?: string;
    cls?: SidebarAttentionClass;
    activeMinute?: number;
  } = {},
): TestThread {
  const at = (value: number) => `2026-11-19T10:${String(value).padStart(2, "0")}:00.000Z`;
  return {
    environmentId: ENV,
    id: ThreadId.make(id),
    title: options.title ?? id,
    createdAt: at(minute),
    activeAt: at(options.activeMinute ?? minute),
    lineage: {
      parentThreadId: options.forkOf === undefined ? null : ThreadId.make(options.forkOf),
      relationshipToParent: options.forkOf === undefined ? null : "fork",
      rootThreadId: ThreadId.make(options.forkOf ?? id),
    },
    source: { tags: options.tags ?? [] },
    cls: options.cls ?? "idle",
  };
}

function build(
  threads: ReadonlyArray<TestThread>,
  layout: ReadonlyArray<SidebarFolderEntry> = [],
  heldOrder: ReadonlyArray<string> | null = null,
) {
  return buildSidebarUserFolders({
    threads,
    layout,
    classOf: (entry) => entry.cls,
    activityOf: (entry) => entry.activeAt,
    heldOrder,
  });
}

function describeUnit(unit: SidebarFolderUnit<TestThread>): string {
  const session = (node: { thread: TestThread; children: ReadonlyArray<TestThread> }) =>
    node.children.length === 0
      ? node.thread.id
      : `${node.thread.id}(${node.children.map((child) => child.id).join(",")})`;
  return unit.kind === "session"
    ? session(unit.session)
    : `${unit.name}[${unit.sessions.map(session).join(",")}]`;
}

function summarize(result: ReturnType<typeof build>) {
  return {
    folders: result.folders.map(
      (folder) => `${folder.path}: ${folder.units.map(describeUnit).join(" ")}`,
    ),
    unfiled: result.unfiledRoots.map((entry) => entry.id),
  };
}

describe("buildSidebarUserFolders", () => {
  it("files roots by their last folder tag and leaves the rest to their projects", () => {
    const result = build([
      thread("a", 1, { tags: ["in:Team", "in:Tasks"] }),
      thread("b", 2, { tags: ["in:Tasks/TASK-1"] }),
      thread("c", 3, { tags: ["in:A/B/C/D/E"] }),
      thread("d", 4),
    ]);
    expect(summarize(result)).toEqual({
      folders: ["Tasks: TASK-1[b] a"],
      unfiled: ["c", "d"],
    });
  });

  it("files a thread in a folder inside a customer's folder, among that customer's subfolders", () => {
    const result = build([
      thread("a", 1, { tags: ["in:Customers/Acme"] }),
      thread("b", 2, { tags: ["in:Customers/Acme/Migration"] }),
    ]);
    expect(summarize(result)).toEqual({
      folders: ["Customers: Acme[a] Acme/Migration[b]"],
      unfiled: [],
    });
  });

  it("nests forks and sub-sessions under their top parent in its folder; filed elsewhere, they head their own", () => {
    const result = build([
      thread("parent", 1, { tags: ["in:Tasks"] }),
      thread("fork", 3, { forkOf: "parent", tags: ["in:Tasks"] }),
      thread("sub", 2, { tags: ["parent:parent", "in:Team"] }),
      thread("grandchild", 4, { tags: ["parent:sub", "in:Team"] }),
      thread("orphan", 5, { tags: ["parent:settled-elsewhere", "in:Team"] }),
    ]);
    expect(summarize(result)).toEqual({
      folders: ["Tasks: parent(fork)", "Team: orphan sub(grandchild)"],
      unfiled: [],
    });
    expect(result.childrenByParentKey.size).toBe(2);
  });

  it("keeps a thread visible as a root when its parent chain is too deep to draw", () => {
    // Ten levels are drawn, as many as the child session depth setting allows.
    const chain = Array.from({ length: 12 }, (_, index) =>
      thread(`t${index}`, index, index === 0 ? {} : { tags: [`parent:t${index - 1}`] }),
    );
    const result = build(chain);
    expect(result.unfiledRoots.map((entry) => entry.id)).toEqual(["t0", "t11"]);
    expect(result.childrenByParentKey.get("local:t0")?.length).toBe(10);
  });

  it("ends a parent cycle by keeping both threads as roots", () => {
    const result = build([
      thread("a", 1, { tags: ["parent:b"] }),
      thread("b", 2, { tags: ["parent:a"] }),
    ]);
    expect(summarize(result).unfiled).toEqual(["a", "b"]);
  });

  it("lists subfolders first, as dragged then by name, and sessions by state unless told", () => {
    const threads = [
      thread("idle-b", 1, { tags: ["in:Tasks"], title: "Beta" }),
      thread("idle-a", 2, { tags: ["in:Tasks"], title: "Alpha" }),
      thread("asks", 3, { tags: ["in:Tasks"], cls: "needsYou", title: "Zulu" }),
      thread("pul", 4, { tags: ["in:Tasks/PuL"], cls: "needsYou" }),
      thread("brummer", 5, { tags: ["in:Tasks/Brummer"] }),
    ];
    expect(summarize(build(threads, [{ path: "Tasks/Empty" }])).folders).toEqual([
      "Tasks: Brummer[brummer] Empty[] PuL[pul] asks idle-a idle-b",
    ]);
    expect(summarize(build(threads, [{ path: "Tasks", order: ["/PuL", "gone"] }])).folders).toEqual(
      ["Tasks: PuL[pul] Brummer[brummer] asks idle-a idle-b"],
    );
    // Deeper folders stay A to Z, whatever order a drag of the top folder's units saved.
    const deeper = [
      thread("z", 6, { tags: ["in:Tasks/PuL/Zed"] }),
      thread("a", 7, { tags: ["in:Tasks/PuL/Alpha"] }),
    ];
    expect(
      summarize(build(deeper, [{ path: "Tasks", order: ["/PuL/Zed", "/PuL/Alpha", "/PuL"] }]))
        .folders,
    ).toEqual(["Tasks: PuL[] PuL/Alpha[a] PuL/Zed[z]"]);
  });

  it("sorts by title, creation (newest first) or the saved order, in subfolders too", () => {
    const threads = [
      thread("t1", 1, { tags: ["in:Tasks"], title: "Task 10" }),
      thread("t2", 2, { tags: ["in:Tasks"], title: "task 9" }),
      thread("s1", 3, { tags: ["in:Tasks/Sub"], title: "B" }),
      thread("s2", 4, { tags: ["in:Tasks/Sub"], title: "A" }),
    ];
    expect(summarize(build(threads, [{ path: "Tasks", sort: "title" }])).folders).toEqual([
      "Tasks: Sub[s2,s1] t2 t1",
    ]);
    expect(summarize(build(threads, [{ path: "Tasks", sort: "created" }])).folders).toEqual([
      "Tasks: Sub[s2,s1] t2 t1",
    ]);
    expect(
      summarize(
        build(threads, [
          { path: "Tasks", sort: "manual", order: ["t1", "t2"] },
          { path: "Tasks/Sub", sort: "title", order: ["s1"] },
        ]),
      ).folders,
    ).toEqual(["Tasks: Sub[s1,s2] t1 t2"]);
  });

  it("ranks by the most urgent or latest session with its children, ties by title", () => {
    const threads = [
      thread("idle", 1, { tags: ["in:Tasks"], title: "B", activeMinute: 50 }),
      thread("quiet", 2, { tags: ["in:Tasks"], title: "A", activeMinute: 50 }),
      thread("runs", 3, { tags: ["in:Tasks"], cls: "working", activeMinute: 40 }),
      thread("parent", 4, { tags: ["in:Tasks"], activeMinute: 5 }),
      thread("child", 5, { forkOf: "parent", cls: "failed", activeMinute: 59 }),
    ];
    expect(summarize(build(threads, [{ path: "Tasks", sort: "state" }])).folders).toEqual([
      "Tasks: parent(child) runs quiet idle",
    ]);
    expect(summarize(build(threads, [{ path: "Tasks", sort: "activity" }])).folders).toEqual([
      "Tasks: parent(child) quiet idle runs",
    ]);
  });

  it("keeps a held order: a changed state moves nothing and a new session comes last", () => {
    const before = [
      thread("a", 1, { tags: ["in:Tasks"], title: "A" }),
      thread("b", 2, { tags: ["in:Tasks"], title: "B" }),
    ];
    const held = sidebarUserFolderSessionKeys(build(before).folders);
    const after = [
      before[0]!,
      { ...before[1]!, cls: "needsYou" as const },
      thread("new", 3, { tags: ["in:Tasks"], cls: "needsYou", title: "0" }),
    ];
    expect(summarize(build(after)).folders).toEqual(["Tasks: new b a"]);
    expect(summarize(build(after, [], held)).folders).toEqual(["Tasks: a b new"]);
  });

  it("orders folders as saved, then the unsaved ones by name, and keeps saved empty ones", () => {
    const result = build(
      [thread("a", 1, { tags: ["in:Zoo"] }), thread("b", 2, { tags: ["in:Apple/X"] })],
      [{ path: "Team", icon: "users" }, { path: "Zoo" }],
    );
    expect(result.folders.map((folder) => [folder.path, folder.icon])).toEqual([
      ["Team", "users"],
      ["Zoo", null],
      ["Apple", null],
    ]);
  });

  it("counts every thread under a folder by class", () => {
    const result = build([
      thread("a", 1, { tags: ["in:Tasks"], cls: "needsYou" }),
      thread("b", 2, { forkOf: "a", cls: "working" }),
      thread("c", 3, { tags: ["in:Tasks/Sub"], cls: "done" }),
      thread("d", 4, { tags: ["in:Tasks/Sub"], cls: "waiting" }),
    ]);
    expect(result.folders[0]!.counts).toEqual({
      needsYou: 1,
      failed: 0,
      done: 1,
      working: 1,
      total: 4,
    });
    const sub = result.folders[0]!.units.find((unit) => unit.kind === "subfolder");
    expect(sub?.kind === "subfolder" ? sub.counts.total : null).toBe(2);
  });
});

describe("filterSidebarUserFolders", () => {
  it("keeps matching sessions in their places, a parent for its matching child, and drops the rest", () => {
    const result = build([
      thread("asks", 1, { tags: ["in:Tasks"], cls: "needsYou", title: "A" }),
      thread("idle", 2, { tags: ["in:Tasks"], title: "B" }),
      thread("parent", 3, { tags: ["in:Tasks"], title: "C" }),
      thread("child", 4, { forkOf: "parent", cls: "needsYou" }),
      thread("sibling", 5, { forkOf: "parent" }),
      thread("pul", 6, { tags: ["in:Customers/PuL"], cls: "needsYou" }),
      thread("quiet", 7, { tags: ["in:Customers/Miele"] }),
      thread("team", 8, { tags: ["in:Team"] }),
    ]);
    const keys = new Set([`${ENV}:asks`, `${ENV}:child`, `${ENV}:pul`]);
    const filtered = filterSidebarUserFolders(
      result.folders,
      (key) => keys.has(key),
      (entry) => entry.cls,
    );
    expect(summarize({ ...result, folders: filtered }).folders).toEqual([
      "Customers: PuL[pul]",
      "Tasks: asks parent(child)",
    ]);
    expect(
      filtered.map((folder) => [folder.path, folder.counts.needsYou, folder.counts.total]),
    ).toEqual([
      ["Customers", 1, 1],
      ["Tasks", 2, 2],
    ]);
  });

  it("keeps every thread between a matching grandchild and its top parent", () => {
    const result = build([
      thread("lead", 1, { tags: ["in:Tasks"] }),
      thread("middle", 2, { forkOf: "lead" }),
      thread("inner", 3, { forkOf: "middle", cls: "needsYou" }),
      thread("other", 4, { forkOf: "lead" }),
    ]);
    const filtered = filterSidebarUserFolders(
      result.folders,
      (key) => key === `${ENV}:inner`,
      (entry) => entry.cls,
    );
    expect(summarize({ ...result, folders: filtered }).folders).toEqual([
      "Tasks: lead(middle,inner)",
    ]);
    expect(filtered[0]!.counts.total).toBe(1);
  });
});

describe("flattenSidebarUserFolders", () => {
  const threads = [
    thread("solo", 1, { tags: ["in:Tasks/One"] }),
    thread("a", 2, { tags: ["in:Tasks/Two"] }),
    thread("b", 3, { tags: ["in:Tasks/Two"] }),
    thread("fork", 4, { forkOf: "a" }),
  ];
  const rows = (collapsed: ReadonlyArray<string>, routeKey: string | null = null) =>
    flattenSidebarUserFolders({
      folders: build(threads).folders,
      isCollapsed: (path) => collapsed.includes(path),
      routeKey,
    }).map((row) =>
      row.kind === "heading"
        ? `${"  ".repeat(row.depth)}[${row.name}] <${row.parentRowId ?? "-"}>`
        : row.kind === "thread"
          ? `${"  ".repeat(row.depth)}${row.thread.id}${row.relation ? ` (${row.relation})` : ""} <${row.parentRowId}>`
          : row.rowId,
    );

  it("draws every subfolder with its heading and nests children under their parent", () => {
    expect(rows([])).toEqual([
      "[Tasks] <->",
      "  [One] <ufolder:Tasks>",
      "    solo <ufolder:Tasks/One>",
      "  [Two] <ufolder:Tasks>",
      "    a <ufolder:Tasks/Two>",
      "      fork (fork) <local:a>",
      "    b <ufolder:Tasks/Two>",
    ]);
  });

  it("keeps only the open thread under a folded heading", () => {
    expect(rows(["Tasks/Two"], "local:fork")).toEqual([
      "[Tasks] <->",
      "  [One] <ufolder:Tasks>",
      "    solo <ufolder:Tasks/One>",
      "  [Two] <ufolder:Tasks>",
      "      fork (fork) <local:a>",
    ]);
    expect(rows(["Tasks"], "local:b")).toEqual([
      "[Tasks] <->",
      "  [Two] <ufolder:Tasks>",
      "    b <ufolder:Tasks/Two>",
    ]);
    expect(rows(["Tasks"])).toEqual(["[Tasks] <->"]);
    // A row kept alone draws no tree lines: what they would join is not drawn.
    const alone = flattenSidebarUserFolders({
      folders: build(threads).folders,
      isCollapsed: (path) => path === "Tasks/Two",
      routeKey: "local:fork",
    }).find((row) => row.kind === "thread" && row.thread.id === "fork");
    expect(alone).toMatchObject({ branch: null, childrenBelow: false });
  });

  it("draws deeper folders as a tree under the folders that hold them", () => {
    const deep = [
      thread("x", 1, { tags: ["in:Tasks/B/Deep/Down"], cls: "needsYou" }),
      thread("y", 2, { tags: ["in:Tasks/A"] }),
      thread("z", 3, { tags: ["in:Tasks/B"] }),
    ];
    const drawn = (collapsed: ReadonlyArray<string>, routeKey: string | null = null) =>
      flattenSidebarUserFolders({
        folders: build(deep).folders,
        isCollapsed: (path) => collapsed.includes(path),
        routeKey,
      }).map((row) =>
        row.kind === "heading"
          ? `${"  ".repeat(row.depth)}[${row.name}] <${row.parentRowId ?? "-"}> ${row.counts.needsYou}${row.empty ? " empty" : ""}`
          : row.kind === "thread"
            ? `${"  ".repeat(row.depth)}${row.thread.id}`
            : row.rowId,
      );
    expect(drawn([])).toEqual([
      "[Tasks] <-> 1",
      "  [A] <ufolder:Tasks> 0",
      "    y",
      "  [B] <ufolder:Tasks> 1",
      "    [Deep] <ufolder:Tasks/B> 1",
      "      [Down] <ufolder:Tasks/B/Deep> 1",
      "        x",
      // A subfolder's own threads come after its subfolders, as a top folder's do.
      "    z",
    ]);
    // Folding B folds what is inside it; only the open thread stays, with the folders above it.
    expect(drawn(["Tasks/B"])).toEqual([
      "[Tasks] <-> 1",
      "  [A] <ufolder:Tasks> 0",
      "    y",
      "  [B] <ufolder:Tasks> 1",
    ]);
    expect(drawn(["Tasks/B"], "local:x").slice(3)).toEqual([
      "  [B] <ufolder:Tasks> 1",
      "    [Deep] <ufolder:Tasks/B> 1",
      "      [Down] <ufolder:Tasks/B/Deep> 1",
      "        x",
    ]);
    const filtered = flattenSidebarUserFolders({
      folders: filterSidebarUserFolders(
        build(deep).folders,
        (key) => key === "local:x",
        (entry) => entry.cls,
      ),
      isCollapsed: () => false,
      routeKey: null,
    });
    expect(filtered.map((row) => (row.kind === "heading" ? row.path : "row"))).toEqual([
      "Tasks",
      "Tasks/B",
      "Tasks/B/Deep",
      "Tasks/B/Deep/Down",
      "row",
    ]);
  });

  it("draws a child's own children under it, a level deeper, with the tree's branches", () => {
    const family = [
      thread("lead", 1, { tags: ["in:Tasks"] }),
      thread("child", 2, { tags: ["in:Tasks", "parent:lead"] }),
      thread("grandchild", 3, { tags: ["in:Tasks", "parent:child"] }),
      thread("second", 4, { tags: ["in:Tasks", "parent:lead"] }),
      thread("copy", 5, { forkOf: "child" }),
    ];
    const drawn = flattenSidebarUserFolders({
      folders: build(family).folders,
      isCollapsed: () => false,
      routeKey: null,
    }).flatMap((row) =>
      row.kind === "thread"
        ? [
            `${"  ".repeat(row.depth)}${row.thread.id}:${row.relation}:${row.childLevel}:${
              row.branch === null
                ? "root"
                : `${row.branch.last ? "└" : "├"}${row.branch.through.map((runs) => (runs ? "│" : " ")).join("")}`
            }${row.childrenBelow ? " v" : ""} <${row.parentRowId}>`,
          ]
        : [],
    );
    // ├ and └ end each row's branch; │ marks a list above that runs on past the row; v: its own
    // children follow it.
    expect(drawn).toEqual([
      "  lead:null:0:root v <ufolder:Tasks>",
      "    child:sub:1:├ v <local:lead>",
      "      grandchild:sub:2:├│ <local:child>",
      "      copy:fork:2:└│ <local:child>",
      "    second:sub:1:└ <local:lead>",
    ]);
  });
});

describe("settled sessions in folders", () => {
  const active = [
    thread("a", 1, { tags: ["in:Tasks"] }),
    thread("parent", 2, { tags: ["in:Tasks"] }),
    thread("young", 8, { forkOf: "old-parent" }),
  ];
  const settled = [
    thread("s1", 3, { tags: ["in:Tasks"], activeMinute: 5 }),
    thread("s2", 4, { tags: ["in:Tasks"], activeMinute: 9 }),
    thread("pul", 5, { tags: ["in:Customers/PuL"] }),
    thread("child", 6, { forkOf: "parent" }),
    thread("old-parent", 7, { tags: ["in:Team"] }),
    thread("loose", 9),
  ];
  const built = (layout: ReadonlyArray<SidebarFolderEntry> = []) =>
    buildSidebarUserFolders({
      threads: active,
      settled,
      layout,
      classOf: (entry) => entry.cls,
      activityOf: (entry) => entry.activeAt,
    });

  it("leaves every settled family to the Settled section and keeps live families in their folders", () => {
    const tree = built();
    expect(
      tree.folders.map((folder) => `${folder.path}: ${folder.units.map(describeUnit).join(" ")}`),
    ).toEqual(["Tasks: a parent", "Team: old-parent(young)"]);
    expect(tree.unfiledRoots.map((entry) => entry.id)).toEqual([]);
    // Only a settled thread with a live one in its family is drawn in a folder.
    expect([...tree.shownSettledKeys]).toEqual(["local:old-parent"]);
    // A layout an older version wrote with `hideSettled` changes nothing.
    const stored = built([{ path: "Tasks", hideSettled: true }]);
    expect(stored.folders.map((folder) => folder.path)).toEqual(["Tasks", "Team"]);
    expect([...stored.shownSettledKeys]).toEqual(["local:old-parent"]);
  });

  it("keeps a fully settled family together for the Settled section", () => {
    const family = buildSidebarUserFolders({
      threads: [thread("live", 1, { tags: ["in:Tasks"] })],
      settled: [
        thread("r", 2, { tags: ["in:Tasks"] }),
        thread("rc", 3, { tags: ["parent:r"] }),
        thread("rg", 4, { tags: ["parent:rc"] }),
        thread("rc2", 5, { tags: ["parent:r"] }),
      ],
      layout: [],
      classOf: (entry) => entry.cls,
      activityOf: (entry) => entry.activeAt,
    });
    expect(family.folders.map((folder) => folder.units.map(describeUnit).join(" "))).toEqual([
      "live",
    ]);
    expect(
      (family.childrenByParentKey.get("local:r") ?? []).map((entry) => entry.id).toSorted(),
    ).toEqual(["rc", "rc2", "rg"]);
    expect([...family.shownSettledKeys]).toEqual([]);
  });

  it("draws no row for a settled session, the open one included", () => {
    const rows = flattenSidebarUserFolders({
      folders: built().folders,
      isCollapsed: () => false,
      routeKey: "local:s1",
    }).map((row) =>
      row.kind === "heading"
        ? `[${row.name}]`
        : row.kind === "thread"
          ? `${row.thread.id}${row.relation ? ` (${row.relation})` : ""} <${row.parentRowId}>`
          : row.rowId,
    );
    expect(rows).toEqual([
      "[Tasks]",
      "a <ufolder:Tasks>",
      "parent <ufolder:Tasks>",
      "[Team]",
      "old-parent <ufolder:Team>",
      "young (fork) <local:old-parent>",
    ]);
  });

  it("takes a settled child out of its parent's tree once nothing below it is live", () => {
    const task: TestThread = {
      ...thread("task", 7, { tags: ["in:Other"], activeMinute: 7 }),
      lineage: {
        parentThreadId: ThreadId.make("lead"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("lead"),
      },
    };
    const family = buildSidebarUserFolders({
      threads: [
        thread("lead", 1, { tags: ["in:Tasks"] }),
        thread("live", 2, { tags: ["parent:lead"] }),
        thread("busy", 4, { tags: ["parent:held"] }),
        thread("home", 8),
      ],
      settled: [
        thread("held", 3, { tags: ["parent:lead"] }),
        thread("done", 5, { tags: ["parent:lead"], activeMinute: 9 }),
        thread("done-below", 6, { tags: ["parent:done"] }),
        task,
        thread("home-done", 10, { tags: ["parent:home"] }),
      ],
      layout: [],
      classOf: (entry) => entry.cls,
      activityOf: (entry) => entry.activeAt,
    });
    const rows = flattenSidebarUserFolders({
      folders: family.folders,
      isCollapsed: () => false,
      routeKey: null,
    }).map((row) =>
      row.kind === "heading"
        ? `[${row.name}]`
        : row.kind === "thread"
          ? `${"  ".repeat(row.depth - 1)}${row.thread.id}${row.relation ? ` (${row.relation})` : ""} <${row.parentRowId}>`
          : row.rowId,
    );
    // A settled child with a live child stays; one with nothing live below goes, with its own, to
    // the Settled section. A settled delegated task stays under its parent: that section lists none.
    expect(rows).toEqual([
      "[Tasks]",
      "lead <ufolder:Tasks>",
      "  live (sub) <local:lead>",
      "  held (sub) <local:lead>",
      "    busy (sub) <local:held>",
      "  task (task) <local:lead>",
    ]);
    expect(family.unfiledRoots.map((entry) => entry.id)).toEqual(["home"]);
    expect(family.childrenByParentKey.get("local:home") ?? []).toEqual([]);
    expect([...family.shownSettledKeys].toSorted()).toEqual(
      ["held", "task"].map((id) => `local:${id}`),
    );
  });
});

describe("delegated children", () => {
  const delegated = (id: string, minute: number, parent: string): TestThread => ({
    ...thread(id, minute, { tags: ["in:Other"] }),
    lineage: {
      parentThreadId: ThreadId.make(parent),
      relationshipToParent: "subagent",
      rootThreadId: ThreadId.make(parent),
    },
  });

  it("nests a delegated child under the thread that started it, and draws none without its parent", () => {
    const result = build([
      thread("lead", 1, { tags: ["in:Tasks"] }),
      delegated("worker", 2, "lead"),
      delegated("of-pinned", 3, "pinned"),
    ]);
    expect(summarize(result)).toEqual({ folders: ["Tasks: lead(worker)"], unfiled: [] });
  });

  // Read finished tasks come in as settled; running, unread and open ones as live.
  const tree = (threads: ReadonlyArray<TestThread>, settled: ReadonlyArray<TestThread>) =>
    buildSidebarUserFolders({
      threads,
      settled,
      layout: [],
      classOf: (entry) => entry.cls,
      activityOf: (entry) => entry.activeAt,
    });
  const drawn = (
    built: ReturnType<typeof tree>,
    unfolded: ReadonlyArray<string> = [],
    routeKey: string | null = null,
  ) =>
    flattenSidebarUserFolders({
      folders: built.folders,
      isCollapsed: () => false,
      routeKey,
      fold: { finished: built.finishedKeys, unfolded: new Set(unfolded), routeKey },
    });

  it("folds the finished tasks under a live parent into one row that unfolds", () => {
    const built = tree(
      [
        thread("lead", 1, { tags: ["in:Tasks"] }),
        delegated("running", 5, "lead"),
        delegated("busy", 7, "held"),
      ],
      [
        delegated("a", 2, "lead"),
        delegated("b", 3, "lead"),
        delegated("c", 4, "lead"),
        delegated("c-below", 8, "c"),
        delegated("held", 6, "lead"),
      ],
    );
    const lines = (unfolded: ReadonlyArray<string> = [], routeKey: string | null = null) =>
      drawn(built, unfolded, routeKey).map((row) =>
        row.kind === "heading"
          ? `[${row.name}]`
          : `${"  ".repeat(row.depth - 1)}${
              row.kind === "finished"
                ? `${row.count} finished${row.unfolded ? " (open)" : ""}`
                : row.thread.id
            } <${row.parentRowId}>`,
      );
    // A finished task with a running one of its own stays a row; a finished one below it folds.
    expect(lines()).toEqual([
      "[Tasks]",
      "lead <ufolder:Tasks>",
      "  running <local:lead>",
      "  held <local:lead>",
      "    busy <local:held>",
      "  4 finished <local:lead>",
    ]);
    expect(lines(["finished:local:lead"]).slice(5)).toEqual([
      "  4 finished (open) <local:lead>",
      "    a <finished:local:lead>",
      "    b <finished:local:lead>",
      "    c <finished:local:lead>",
      "      c-below <local:c>",
    ]);
    // Folded, it still draws the open thread under it, as a folded folder does.
    expect(lines([], "local:c-below").slice(5)).toEqual([
      "  4 finished <local:lead>",
      "      c-below <local:c>",
    ]);
  });

  it("builds and draws 5 000 siblings in steps linear in the rows", () => {
    const siblings = 5_000;
    const lead = thread("lead", 0, { tags: ["in:Tasks"] });
    const finished = Array.from({ length: siblings }, (_, index) =>
      delegated(`task-${index}`, 1, "lead"),
    );
    let built: ReturnType<typeof tree> | undefined;
    const building = countIterationSteps(() => {
      built = tree([lead, delegated("running", 2, "lead")], finished);
    });
    let rows: ReturnType<typeof drawn> = [];
    const drawing = countIterationSteps(() => {
      rows = drawn(built!);
    });
    const unfolding = countIterationSteps(() => {
      rows = drawn(built!, ["finished:local:lead"]);
    });
    // Settled child sessions beside a live one leave the tree, each after the same check of it.
    const leaving = countIterationSteps(() => {
      tree(
        [lead, thread("busy", 3, { tags: ["parent:held"] })],
        [
          thread("held", 1, { tags: ["parent:lead"] }),
          ...Array.from({ length: siblings }, (_, index) =>
            thread(`done-${index}`, 2, { tags: ["parent:held"] }),
          ),
        ],
      );
    });
    // Up to about 20 per sibling; copying a parent's list for each child it gets takes thousands.
    const counts = JSON.stringify({ building, drawing, unfolding, leaving });
    expect(Math.max(building, drawing, unfolding, leaving), counts).toBeLessThan(100 * siblings);
    expect(rows).toHaveLength(siblings + 4);
  });
});

/**
 * Steps of array iteration (spread, `for...of`, `new Set(array)`) made while `run` runs: copying a
 * list or walking it again shows here.
 */
function countIterationSteps(run: () => void): number {
  const arrayIterator = Object.getPrototypeOf([][Symbol.iterator]()) as {
    next: (this: Iterator<unknown>) => IteratorResult<unknown>;
  };
  const next = arrayIterator.next;
  let steps = 0;
  arrayIterator.next = function counted() {
    steps += 1;
    return next.call(this);
  };
  try {
    run();
  } finally {
    arrayIterator.next = next;
  }
  return steps;
}

describe("resolveAdjacentAttentionKey", () => {
  const classByKey = new Map<string, SidebarAttentionClass>([
    ["a", "done"],
    ["b", "needsYou"],
    ["c", "idle"],
    ["d", "needsYou"],
    ["e", "failed"],
  ]);
  const orderedKeys = ["a", "b", "c", "d", "e"];

  it("goes through the most urgent class first, wrapping around", () => {
    const next = (currentKey: string | null) =>
      resolveAdjacentAttentionKey({ orderedKeys, classByKey, currentKey, direction: "next" });
    expect(next(null)).toBe("b");
    expect(next("b")).toBe("d");
    expect(next("d")).toBe("b");
    expect(next("c")).toBe("d");
    expect(
      resolveAdjacentAttentionKey({
        orderedKeys,
        classByKey,
        currentKey: "b",
        direction: "previous",
      }),
    ).toBe("d");
  });

  it("falls back to failed, then done, and returns null when nothing is left", () => {
    const only = (entries: Array<[string, SidebarAttentionClass]>, currentKey: string | null) =>
      resolveAdjacentAttentionKey({
        orderedKeys,
        classByKey: new Map(entries),
        currentKey,
        direction: "next",
      });
    expect(
      only(
        [
          ["a", "done"],
          ["e", "failed"],
        ],
        null,
      ),
    ).toBe("e");
    expect(only([["a", "done"]], null)).toBe("a");
    expect(only([["a", "done"]], "a")).toBeNull();
    expect(only([["c", "idle"]], null)).toBeNull();
  });
});

describe("sub-sessions in folders", () => {
  it("draws what is below a child with no folder of its own in the family, once", () => {
    const result = build([
      thread("lead", 1, { tags: ["in:Acme"] }),
      thread("child", 2, { tags: ["parent:lead"] }),
      thread("below", 3, { tags: ["parent:child", "in:Acme"] }),
      thread("away", 4, { tags: ["parent:child", "in:Team"] }),
    ]);
    expect(summarize(result)).toEqual({
      folders: ["Acme: lead(child,below)", "Team: away"],
      unfiled: [],
    });
  });

  it("keeps a child in the folder of a parent that is listed elsewhere, such as a pinned one", () => {
    const result = buildSidebarUserFolders({
      threads: [thread("child", 2, { tags: ["parent:lead"] })],
      elsewhere: [thread("lead", 1, { tags: ["in:Acme"] })],
      layout: [],
      classOf: (entry) => entry.cls,
      activityOf: (entry) => entry.activeAt,
    });
    expect(summarize(result)).toEqual({ folders: ["Acme: child"], unfiled: [] });
  });

  it("shows what a sub-session asks on every thread above it, and only there", () => {
    const shell = (
      id: string,
      tags: ReadonlyArray<string>,
      asks: { approval?: boolean; input?: boolean; archived?: boolean; forkOf?: string } = {},
    ) => ({
      ...thread(id, 1, { tags, ...(asks.forkOf ? { forkOf: asks.forkOf } : {}) }),
      archivedAt: asks.archived === true ? "2026-11-20T10:00:00.000Z" : null,
      hasPendingApprovals: asks.approval === true,
      hasPendingUserInput: asks.input === true,
    });
    const requests = (threads: ReadonlyArray<ReturnType<typeof shell>>) =>
      Object.fromEntries(sidebarSubSessionRequests(threads));
    const lead = shell("lead", []);
    const child = shell("child", ["parent:lead"]);
    expect(requests([lead, child, shell("below", ["parent:child"], { input: true })])).toEqual({
      "local:child": "user_input",
      "local:lead": "user_input",
    });
    // An approval outranks a question, whatever the order.
    const both = [
      lead,
      shell("a", ["parent:lead"], { approval: true }),
      shell("b", ["parent:lead"], { input: true }),
    ];
    expect(requests(both)).toEqual({ "local:lead": "approval" });
    expect(requests(both.toReversed())).toEqual({ "local:lead": "approval" });
    // Answered, archived, made independent, or a fork: nothing to show.
    expect(
      requests([
        lead,
        child,
        shell("old", ["parent:lead"], { input: true, archived: true }),
        shell("free", ["parent:none"], { input: true }),
        shell("fork", ["parent:lead"], { input: true, forkOf: "child" }),
      ]),
    ).toEqual({});
  });
});

describe("planSidebarFolderDrop", () => {
  const knownPaths = ["Team", "Customers", "Customers/PuL", "Tasks"];
  const displayedTops = ["Team", "Customers", "Tasks"];
  // What the drop saves: the rename the server does first, then the folder in its place.
  const saved = (
    layout: ReadonlyArray<SidebarFolderEntry>,
    input: Parameters<typeof planSidebarFolderDrop>[0],
  ) => {
    const plan = planSidebarFolderDrop(input);
    if (plan === null) return null;
    const { rename, arrange } = plan;
    return {
      rename,
      layout: arrange(
        rename === null ? layout : renameSidebarFolder(layout, rename.from, rename.to),
      ),
    };
  };
  const drop = (from: string, to: string, zone: "before" | "after" | "into") =>
    saved([], { knownPaths, displayedTops, from, to, zone });

  it("reorders top folders", () => {
    expect(drop("Tasks", "Team", "before")).toEqual({
      rename: null,
      layout: [{ path: "Tasks" }, { path: "Team" }, { path: "Customers" }],
    });
    expect(drop("Team", "Customers", "after")?.layout.map((entry) => entry.path)).toEqual([
      "Customers",
      "Team",
      "Tasks",
    ]);
  });

  it("nests a top folder into another, and lifts a subfolder out", () => {
    expect(drop("Team", "Tasks", "into")).toEqual({
      rename: { from: "Team", to: "Tasks/Team" },
      layout: [],
    });
    expect(drop("Customers/PuL", "Team", "after")).toEqual({
      rename: { from: "Customers/PuL", to: "PuL" },
      layout: [{ path: "Team" }, { path: "PuL" }, { path: "Customers" }, { path: "Tasks" }],
    });
  });

  it("reorders sibling subfolders in any folder and leaves its session order alone", () => {
    const sibling = (sort: "manual" | "created") =>
      saved([{ path: "Customers", sort }], {
        knownPaths: [...knownPaths, "Customers/Brummer"],
        displayedTops,
        from: "Customers/Brummer",
        to: "Customers/PuL",
        zone: "before",
        unitKeysOf: () => ["/PuL", "t1", "/Brummer"],
      });
    expect(sibling("manual")).toEqual({
      rename: null,
      layout: [{ path: "Customers", sort: "manual", order: ["/Brummer", "/PuL", "t1"] }],
    });
    expect(sibling("created")).toEqual({
      rename: null,
      layout: [{ path: "Customers", sort: "created", order: ["/Brummer", "/PuL", "t1"] }],
    });
  });

  it("moves a folder with its subfolders into any folder, down to four levels", () => {
    expect(drop("Customers", "Tasks", "into")?.rename).toEqual({
      from: "Customers",
      to: "Tasks/Customers",
    });
    expect(drop("Team", "Customers/PuL", "into")?.rename).toEqual({
      from: "Team",
      to: "Customers/PuL/Team",
    });
    const deep = ["Tasks", "Tasks/A", "Tasks/A/B", "Tasks/A/B/C", "Customers", "Customers/PuL"];
    const deepDrop = (from: string, to: string, zone: "before" | "after" | "into") =>
      planSidebarFolderDrop({
        knownPaths: deep,
        displayedTops: ["Tasks", "Customers"],
        from,
        to,
        zone,
      });
    expect(deepDrop("Tasks/A/B", "Customers", "into")?.rename).toEqual({
      from: "Tasks/A/B",
      to: "Customers/B",
    });
    // Customers/PuL/B/C would be fine; Customers/PuL/A/B/C is a fifth level.
    expect(deepDrop("Tasks/A/B", "Customers/PuL", "into")?.rename?.to).toBe("Customers/PuL/B");
    expect(deepDrop("Tasks/A", "Customers/PuL", "into")).toBeNull();
    expect(deepDrop("Tasks/A", "Tasks/A/B", "into")).toBeNull();
  });

  it("puts a folder dropped beside one of another parent into that parent, in its place", () => {
    const plan = saved([{ path: "Customers", order: ["/PuL", "/Brummer"] }], {
      knownPaths: [...knownPaths, "Customers/Brummer", "Tasks/Old", "Tasks/Old/Notes"],
      displayedTops,
      from: "Tasks/Old",
      to: "Customers/Brummer",
      zone: "before",
      unitKeysOf: () => ["/PuL", "/Brummer"],
    });
    expect(plan).toEqual({
      rename: { from: "Tasks/Old", to: "Customers/Old" },
      layout: [{ path: "Customers", order: ["/PuL", "/Old", "/Brummer"] }],
    });
    // Below a subfolder the order is A to Z: beside a sibling there is nothing to change.
    expect(
      planSidebarFolderDrop({
        knownPaths: ["Tasks", "Tasks/A", "Tasks/A/X", "Tasks/A/Y"],
        displayedTops: ["Tasks"],
        from: "Tasks/A/Y",
        to: "Tasks/A/X",
        zone: "before",
      }),
    ).toBeNull();
  });

  it("refuses a drop that would put a moved folder over the length limit", () => {
    // Tasks/<60>/<30> fits; its subfolder /<30> would make 128 characters.
    const [long, name, sub] = ["L".repeat(60), "N".repeat(30), "S".repeat(30)];
    expect(
      planSidebarFolderDrop({
        knownPaths: ["Tasks", `Tasks/${long}`, name, `${name}/${sub}`],
        displayedTops: ["Tasks", name],
        from: name,
        to: `Tasks/${long}`,
        zone: "into",
      }),
    ).toBeNull();
  });

  it("refuses a drop into itself, a clash or a no-op", () => {
    expect(drop("Customers", "Customers/PuL", "into")).toBeNull();
    expect(drop("Team", "Team", "before")).toBeNull();
    expect(drop("Customers/PuL", "Customers", "into")).toBeNull();
    expect(
      planSidebarFolderDrop({
        knownPaths: [...knownPaths, "Tasks/Team"],
        displayedTops,
        from: "Team",
        to: "Tasks",
        zone: "into",
      }),
    ).toBeNull();
    expect(
      planSidebarFolderDrop({
        knownPaths: [...knownPaths, "PuL"],
        displayedTops: [...displayedTops, "PuL"],
        from: "Customers/PuL",
        to: "Team",
        zone: "after",
      }),
    ).toBeNull();
  });
});

describe("resolveSidebarSessionDrop", () => {
  const drop = (
    target: string,
    anchorId: string | null,
    dragged: ReadonlyArray<{
      id: string;
      folder: string | null;
      strayChild?: boolean;
      task?: boolean;
      heldByParent?: boolean;
    }>,
  ) =>
    resolveSidebarSessionDrop({
      target,
      anchorId,
      side: "after",
      dragged: dragged.map((session) => ({
        strayChild: false,
        task: false,
        heldByParent: false,
        ...session,
      })),
      sortOf: (path) => (path.startsWith("Mine") ? "manual" : "state"),
      placesOf: (path) => (path === "Mine" ? ["a", "b"] : ["c"]),
    });

  it.each([
    ["files onto a heading", "folder:Tasks", null, [{ id: "x", folder: null }], "file Tasks"],
    [
      "files onto a row of a sorted folder",
      "folder:Tasks",
      "c",
      [{ id: "x", folder: "Mine" }],
      "file Tasks",
    ],
    [
      "places beside a row in My order",
      "folder:Mine",
      "b",
      [{ id: "x", folder: null }],
      "place Mine b after",
    ],
    [
      "files a selection, never places it",
      "folder:Mine",
      "b",
      [
        { id: "x", folder: null },
        { id: "y", folder: null },
      ],
      "file Mine",
    ],
    ["takes a session out of its folder", "project", "z", [{ id: "x", folder: "Tasks" }], "unfile"],
    [
      "does nothing for unfiled sessions on Unfiled",
      "project",
      null,
      [{ id: "x", folder: null }],
      "null",
    ],
    [
      "refuses its own folder",
      "folder:Tasks",
      null,
      [{ id: "x", folder: "Tasks" }],
      "refuse same-folder Tasks",
    ],
    [
      "refuses arranging a sorted folder by hand",
      "folder:Tasks",
      "c",
      [{ id: "x", folder: "Tasks" }],
      "refuse sorted Tasks",
    ],
    [
      "files a sub-session without its parent in another folder",
      "folder:Mine",
      null,
      [{ id: "x", folder: "Tasks", strayChild: true }],
      "file Mine",
    ],
    [
      "refuses a sub-session on its parent's folder",
      "folder:Tasks",
      null,
      [{ id: "x", folder: "Tasks", strayChild: true }],
      "refuse child null",
    ],
    [
      "refuses taking a sub-session out of folders without its parent",
      "project",
      null,
      [{ id: "x", folder: "Tasks", strayChild: true }],
      "refuse child null",
    ],
    [
      "refuses taking a child filed elsewhere out of folders: it would go to its parent's",
      "project",
      null,
      [{ id: "x", folder: "Tasks", heldByParent: true }],
      "refuse child null",
    ],
    [
      "still arranges a child filed elsewhere in its own folder",
      "folder:Mine",
      "b",
      [{ id: "a", folder: "Mine", heldByParent: true }],
      "place Mine b after",
    ],
    [
      "refuses a delegated task without the thread it works for",
      "folder:Mine",
      null,
      [{ id: "x", folder: "Tasks", strayChild: true, task: true }],
      "refuse task null",
    ],
  ] as const)("%s", (_name, target, anchorId, dragged, expected) => {
    const result = drop(target, anchorId, dragged);
    expect(
      result === null
        ? "null"
        : result.kind === "file"
          ? `file ${result.path}`
          : result.kind === "place"
            ? `place ${result.path} ${result.anchorId} ${result.side}`
            : result.kind === "unfile"
              ? "unfile"
              : `refuse ${result.reason} ${result.path}`,
    ).toBe(expected);
  });
});

describe("new threads and folders", () => {
  it("starts beside a chat in its folder: the folder's project, else the chat's own", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("tasks");
    const customers = scopeProjectRef(environmentId, ProjectId.make("customers"));
    const handleNewThread = vi.fn(async () => undefined);
    const pickProject = vi.fn();
    const start = (tags: ReadonlyArray<string> | null, draftTags?: ReadonlyArray<string>) =>
      startNewThreadFromContext({
        activeDraftThread:
          draftTags === undefined ? null : { environmentId, projectId, tags: draftTags },
        activeThread: tags === null ? undefined : { environmentId, projectId, source: { tags } },
        defaultProjectRef: scopeProjectRef(environmentId, ProjectId.make("other")),
        handleNewThread,
        // A sub-session with no folder of its own is where its parent is.
        threadFolder: (chat) =>
          chat.source?.tags?.[0]?.replace("in:", "").replace("parent:lead", "Customers") ?? null,
        folderProjectRef: (path) => (path.startsWith("Customers") ? customers : null),
        pickProject,
      });
    await start(["in:Customers/PuL"]);
    await start(["in:Tasks"]);
    await start(null);
    await start(null, ["in:Customers"]);
    await start(["parent:lead"]);
    expect(handleNewThread.mock.calls).toEqual([
      [customers, { tags: ["in:Customers/PuL"] }],
      [scopeProjectRef(environmentId, projectId), { tags: ["in:Tasks"] }],
      [scopeProjectRef(environmentId, ProjectId.make("other"))],
      [customers, { tags: ["in:Customers"] }],
      [customers, { tags: ["in:Customers"] }],
    ]);
    expect(pickProject.mock.calls).toEqual([]);
  });

  it("takes a folder's project from the folder, else its top folder, while that project is open on the primary", () => {
    const primary = EnvironmentId.make("local");
    const projects = [
      { environmentId: primary, id: ProjectId.make("customers") },
      { environmentId: primary, id: ProjectId.make("pul") },
      { environmentId: primary, id: ProjectId.make("old"), archivedAt: "2026-12-01T00:00:00.000Z" },
      { environmentId: EnvironmentId.make("remote"), id: ProjectId.make("far") },
    ];
    const layout: ReadonlyArray<SidebarFolderEntry> = [
      { path: "Customers", project: "customers" },
      { path: "Customers/PuL", project: "pul" },
      { path: "Archive", project: "old" },
      { path: "Remote", project: "far" },
      { path: "Gone", project: "deleted" },
    ];
    const ref = (path: string) =>
      resolveFolderProjectRef({ layout, primaryEnvironmentId: primary, projects }, path);
    expect(
      ["Customers", "Customers/PuL", "Customers/Brüggen", "Archive", "Remote", "Gone", "Other"].map(
        ref,
      ),
    ).toEqual([
      scopeProjectRef(primary, ProjectId.make("customers")),
      scopeProjectRef(primary, ProjectId.make("pul")),
      scopeProjectRef(primary, ProjectId.make("customers")),
      null,
      null,
      null,
      null,
    ]);
    expect(
      resolveFolderProjectRef({ layout, primaryEnvironmentId: null, projects }, "Customers"),
    ).toBeNull();
  });
});
