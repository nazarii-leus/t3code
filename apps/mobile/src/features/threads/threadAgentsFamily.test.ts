import { ThreadId, type OrchestrationV2ThreadFamilyEntry } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { agentsFamilyEntries, showAgentsLauncher } from "./threadAgentsPresentation";

const fork: OrchestrationV2ThreadFamilyEntry = {
  kind: "fork",
  threadId: ThreadId.make("fork"),
  taskId: null,
  parentThreadId: ThreadId.make("parent"),
  depth: 1,
  title: "Try a second approach",
  state: "completed",
  finished: true,
  unreadResult: false,
  settled: false,
  archived: true,
  children: 0,
};

describe("Agents panel family read", () => {
  it("offers Show archived for an archived fork from the family read", () => {
    const read = { data: [fork], isPending: false, error: null };
    expect(agentsFamilyEntries(read)).toMatchObject({ children: [fork], hasArchived: true });
    expect(agentsFamilyEntries({ data: [], isPending: false, error: null }).hasArchived).toBe(
      false,
    );
  });

  it("distinguishes unsupported, empty and failed family reads", () => {
    expect(
      agentsFamilyEntries({ data: "unsupported", isPending: false, error: null }),
    ).toMatchObject({
      children: null,
      unsupported: true,
      failed: false,
    });
    expect(agentsFamilyEntries({ data: [], isPending: false, error: null })).toMatchObject({
      children: [],
      unsupported: false,
      failed: false,
    });
    expect(
      agentsFamilyEntries({ data: null, isPending: false, error: "Read failed" }),
    ).toMatchObject({
      children: null,
      unsupported: false,
      failed: true,
    });
  });
});

it("requires a loaded child or a positive presence read to show the Agents launcher", () => {
  expect(showAgentsLauncher(false, { data: null, error: "Read failed" })).toBe(false);
  expect(showAgentsLauncher(true, { data: null, error: "Read failed" })).toBe(true);
  expect(showAgentsLauncher(false, { data: true, error: null })).toBe(true);
  expect(showAgentsLauncher(false, { data: false, error: null })).toBe(false);
});
