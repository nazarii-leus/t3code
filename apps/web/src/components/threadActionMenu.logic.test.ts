import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it("offers the folders, a new one, and no folder only when the thread is filed", () => {
    const moveMenu = (current: string | null) =>
      buildThreadActionMenuItems({
        ...baseState,
        folders: { paths: ["Customers", "Customers/PuL"], current },
      }).find((item) => item.id === "move-to-folder")?.children;
    expect(moveMenu("Customers/PuL")).toEqual([
      { id: "move-to-folder:path:Customers", label: "Customers", checked: false },
      { id: "move-to-folder:path:Customers/PuL", label: "Customers / PuL", checked: true },
      { id: "move-to-folder:new", label: "New folder…", separatorBefore: true },
      { id: "move-to-folder:none", label: "No folder", disabled: false },
    ]);
    expect(moveMenu(null)?.at(-1)).toMatchObject({ disabled: true });
    expect(buildThreadActionMenuItems(baseState).some((item) => item.id === "move-to-folder")).toBe(
      false,
    );
  });

  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? ["unpin", "unsnooze", "rename", "regenerate-title", "unsettle", "archive", "delete"]
        : ["pin", "snooze", "rename", "regenerate-title", "settle", "archive", "delete"];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
      expect(
        items
          .find((item) => item.id === "more")
          ?.children?.filter((child) => child.disabled)
          .map((child) => child.id),
      ).toEqual(["auto-settle"]);
    },
  );

  it("offers Make independent for a thread listed under another, after Move to folder", () => {
    const ids = (canDetach: boolean) =>
      buildThreadActionMenuItems({
        ...baseState,
        folders: { paths: ["Tasks"], current: "Tasks" },
        canDetach,
      }).map((item) => item.id);
    expect(ids(true).slice(0, 3)).toEqual(["new-sub-session", "move-to-folder", "detach"]);
    expect(ids(false)).not.toContain("detach");
  });

  it("offers New child session where the sidebar's folder items are not, as in the chat header", () => {
    const ids = (canStartChildSession: boolean) =>
      buildThreadActionMenuItems({ ...baseState, canStartChildSession }).map((item) => item.id);
    expect(ids(true)).toContain("new-sub-session");
    expect(ids(true)).not.toContain("move-to-folder");
    expect(ids(false)).not.toContain("new-sub-session");
  });

  it("offers a delegated task that ended to go on as a session", () => {
    const ids = (canContinueAsSession: boolean) =>
      buildThreadActionMenuItems({ ...baseState, canContinueAsSession }).map((item) => item.id);
    expect(ids(true)).toContain("continue-as-session");
    expect(ids(false)).not.toContain("continue-as-session");
  });

  it("orders the menu by use, with the rare actions under More", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      branch: "main",
      canShareWithGuest: true,
      canTurnIntoProject: true,
      folders: { paths: ["Tasks"], current: "Tasks" },
      shortcuts: { newSubSession: "Ctrl+Alt+C", moveToFolder: "Alt+M", pin: null },
    });
    expect(items.map((item) => item.id)).toEqual([
      "new-sub-session",
      "move-to-folder",
      "pin",
      "snooze",
      "mark-unread",
      "rename",
      "regenerate-title",
      "copy",
      "more",
      "settle",
      "archive",
      "delete",
    ]);
    expect(items.find((item) => item.id === "more")?.children?.map((child) => child.id)).toEqual([
      "new-sub-session:fork",
      "new-thread-on-branch",
      "share-guest",
      "auto-settle",
      "turn-into-project",
      "project-settings",
    ]);
    expect(items[0]).toMatchObject({ label: "New child session", detail: "Ctrl+Alt+C" });
    expect(items[0]?.children).toBeUndefined();
    expect(items[1]?.detail).toBe("Alt+M");
    expect(items[2]?.detail).toBeUndefined();
  });

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    const more = items.find((item) => item.id === "more")?.children;
    expect(more?.find((child) => child.id === "turn-into-project")?.disabled).toBe(true);
    expect(more?.find((child) => child.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});
