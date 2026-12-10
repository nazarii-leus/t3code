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
});

describe("flattenSidebarUserFolders", () => {
  const threads = [
    thread("solo", 1, { tags: ["in:Tasks/One"] }),
    thread("a", 2, { tags: ["in:Tasks/Two"] }),
    thread("b", 3, { tags: ["in:Tasks/Two"] }),
    thread("fork", 4, { forkOf: "a" }),
  ];
  const rows = (
    collapsed: ReadonlyArray<string>,
    routeKey: string | null = null,
    foldedParents?: ReadonlyArray<string>,
  ) =>
    flattenSidebarUserFolders({
      folders: build(threads).folders,
      isCollapsed: (path) => collapsed.includes(path),
      routeKey,
      ...(foldedParents ? { isChildrenFolded: (key: string) => foldedParents.includes(key) } : {}),
    }).map((row) =>
      row.kind === "heading"
        ? `${"  ".repeat(row.depth)}[${row.name}] <${row.parentRowId ?? "-"}>`
        : row.kind === "settled"
          ? `settled ${row.path}`
          : `${"  ".repeat(row.depth)}${row.thread.id}${row.relation ? ` (${row.relation})` : ""} <${row.parentRowId}>${row.childFold?.hidden.length ? ` +${row.childFold.hidden.length}` : ""}`,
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
          : `${"  ".repeat(row.depth)}${row.kind === "thread" ? row.thread.id : row.path}`,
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

  it("draws a child's own children under it, a level deeper, each foldable", () => {
    const family = [
      thread("lead", 1, { tags: ["in:Tasks"] }),
      thread("child", 2, { tags: ["in:Tasks", "parent:lead"] }),
      thread("grandchild", 3, { tags: ["in:Tasks", "parent:child"] }),
      thread("second", 4, { tags: ["in:Tasks", "parent:lead"] }),
      thread("copy", 5, { forkOf: "child" }),
    ];
    const relations = flattenSidebarUserFolders({
      folders: build(family).folders,
      isCollapsed: () => false,
      routeKey: null,
      isChildrenFolded: () => false,
    }).flatMap((row) =>
      row.kind === "thread"
        ? [
            `${row.thread.id}:${row.relation}:${row.childLevel}:${
              row.branch === null
                ? "root"
                : `${row.branch.last ? "└" : "├"}${row.branch.through.map((runs) => (runs ? "│" : " ")).join("")}`
            }:${row.childFold?.count ?? 0}`,
          ]
        : [],
    );
    // ├ and └ end each row's branch; │ marks a list above that runs on past the row.
    expect(relations).toEqual([
      "lead:null:0:root:4",
      "child:sub:1:├:2",
      "grandchild:sub:2:├│:0",
      "copy:fork:2:└│:0",
      "second:sub:1:└:0",
    ]);
    const drawn = (folded: ReadonlyArray<string>, routeKey: string | null = null) =>
      flattenSidebarUserFolders({
        folders: build(family).folders,
        isCollapsed: () => false,
        routeKey,
        isChildrenFolded: (key) => folded.includes(key),
      }).flatMap((row) =>
        row.kind === "thread"
          ? [
              `${"  ".repeat(row.depth)}${row.thread.id} <${row.parentRowId}>${row.childFold?.hidden.length ? ` +${row.childFold.hidden.length}` : ""}`,
            ]
          : [],
      );
    expect(drawn([])).toEqual([
      "  lead <ufolder:Tasks>",
      "    child <local:lead>",
      "      grandchild <local:child>",
      "      copy <local:child>",
      "    second <local:lead>",
    ]);
    expect(drawn(["local:child"])).toEqual([
      "  lead <ufolder:Tasks>",
      "    child <local:lead> +2",
      "    second <local:lead>",
    ]);
    // A folded lead keeps the way down to the open thread.
    expect(drawn(["local:lead"], "local:grandchild")).toEqual([
      "  lead <ufolder:Tasks> +2",
      "    child <local:lead>",
      "      grandchild <local:child>",
    ]);
  });

  it("hides the children of a folded parent, keeping the open child, and counts the rest", () => {
    expect(rows([], null, ["local:a"]).slice(3)).toEqual([
      "  [Two] <ufolder:Tasks>",
      "    a <ufolder:Tasks/Two> +1",
      "    b <ufolder:Tasks/Two>",
    ]);
    expect(rows([], "local:fork", ["local:a"]).slice(4, 6)).toEqual([
      "    a <ufolder:Tasks/Two>",
      "      fork (fork) <local:a>",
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
  const tree = buildSidebarUserFolders({
    threads: active,
    settled,
    layout: [],
    classOf: (entry) => entry.cls,
    activityOf: (entry) => entry.activeAt,
  });

  it("lists a folder's settled roots apart, newest activity first, and keeps families together", () => {
    expect(
      tree.folders.map((folder) => [
        `${folder.path}: ${folder.units.map(describeUnit).join(" ")}`,
        folder.settled.map((node) => node.thread.id),
        folder.units.flatMap((unit) =>
          unit.kind === "subfolder"
            ? [`${unit.name}: ${unit.settled.map((node) => node.thread.id)}`]
            : [],
        ),
      ]),
    ).toEqual([
      ["Customers: PuL[]", [], ["PuL: pul"]],
      ["Tasks: a parent(child)", ["s2", "s1"], []],
      ["Team: old-parent(young)", [], []],
    ]);
    expect(tree.unfiledRoots.map((entry) => entry.id)).toEqual([]);
    expect([...tree.shownSettledKeys].toSorted()).toEqual(
      ["child", "old-parent", "pul", "s1", "s2"].map((id) => `local:${id}`),
    );
  });

  it("leaves a folder's settled threads to the Settled section when the folder says so", () => {
    const hidden = buildSidebarUserFolders({
      threads: active,
      settled,
      layout: [{ path: "Tasks", hideSettled: true }],
      classOf: (entry) => entry.cls,
      activityOf: (entry) => entry.activeAt,
    });
    expect(hidden.folders.find((folder) => folder.path === "Tasks")?.settled).toEqual([]);
    expect([...hidden.shownSettledKeys].toSorted()).toEqual(
      ["child", "old-parent", "pul"].map((id) => `local:${id}`),
    );
  });

  it("draws a folded Settled row at the end of each folder, with the open thread under it", () => {
    const rows = (
      open: ReadonlyArray<string>,
      routeKey: string | null = null,
      collapsed: ReadonlyArray<string> = [],
    ) =>
      flattenSidebarUserFolders({
        folders: tree.folders,
        isCollapsed: (path) => collapsed.includes(path),
        isSettledOpen: (path) => open.includes(path),
        routeKey,
      }).map((row) =>
        row.kind === "heading"
          ? `[${row.name}]`
          : row.kind === "settled"
            ? `${row.expanded ? "v" : ">"} Settled ${row.count}${row.more ? "+" : ""} <${row.parentRowId}>`
            : `${row.thread.id} <${row.parentRowId}>`,
      );
    expect(rows([]).slice(3)).toEqual([
      "[Tasks]",
      "a <ufolder:Tasks>",
      "parent <ufolder:Tasks>",
      "child <local:parent>",
      "> Settled 2 <ufolder:Tasks>",
      "[Team]",
      "old-parent <ufolder:Team>",
      "young <local:old-parent>",
    ]);
    expect(rows([]).slice(0, 3)).toEqual([
      "[Customers]",
      "[PuL]",
      "> Settled 1 <ufolder:Customers/PuL>",
    ]);
    expect(rows(["Tasks"]).slice(7, 10)).toEqual([
      "v Settled 2 <ufolder:Tasks>",
      "s2 <ufolder:Tasks>",
      "s1 <ufolder:Tasks>",
    ]);
    expect(rows([], "local:s1").slice(7, 9)).toEqual([
      "> Settled 2 <ufolder:Tasks>",
      "s1 <ufolder:Tasks>",
    ]);
    expect(rows(["Tasks"], "local:s1", ["Tasks"]).slice(3)).toEqual([
      "[Tasks]",
      "s1 <ufolder:Tasks>",
      "[Team]",
      "old-parent <ufolder:Team>",
      "young <local:old-parent>",
    ]);
  });

  it("marks a Settled count that the server may have cut", () => {
    // The server keeps 25 settled threads a folder, forks counted as threads of their own.
    const many = Array.from({ length: 13 }, (_, index) => [
      thread(`s${index}`, index, { tags: ["in:Tasks"] }),
      ...(index < 12
        ? [thread(`f${index}`, index, { tags: ["in:Tasks"], forkOf: `s${index}` })]
        : []),
    ]).flat();
    const [row] = flattenSidebarUserFolders({
      folders: buildSidebarUserFolders({
        threads: [],
        settled: many,
        layout: [],
        classOf: (entry) => entry.cls,
        activityOf: (entry) => entry.activeAt,
      }).folders,
      isCollapsed: () => false,
      routeKey: null,
    }).filter((entry) => entry.kind === "settled");
    expect(row).toMatchObject({ kind: "settled", count: 25, more: true });

    // A settled fork under an active thread counts too, though its row is not under Settled.
    const [cut] = flattenSidebarUserFolders({
      folders: buildSidebarUserFolders({
        threads: [thread("live", 30, { tags: ["in:Tasks"] })],
        settled: [
          ...many.slice(0, 24),
          thread("live-fork", 31, { tags: ["in:Tasks"], forkOf: "live" }),
        ],
        layout: [],
        classOf: (entry) => entry.cls,
        activityOf: (entry) => entry.activeAt,
      }).folders,
      isCollapsed: () => false,
      routeKey: null,
    }).filter((entry) => entry.kind === "settled");
    expect(cut).toMatchObject({ kind: "settled", more: true });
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
});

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
