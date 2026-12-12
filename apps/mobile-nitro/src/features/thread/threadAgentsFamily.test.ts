import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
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
    const read = AsyncResult.success([fork]);
    expect(agentsFamilyEntries(read)).toMatchObject({ children: [fork], hasArchived: true });
    expect(agentsFamilyEntries(AsyncResult.success([])).hasArchived).toBe(false);
  });

  it("distinguishes unsupported, empty and failed family reads", () => {
    expect(agentsFamilyEntries(AsyncResult.success("unsupported"))).toMatchObject({
      children: null,
      unsupported: true,
      failed: false,
    });
    expect(agentsFamilyEntries(AsyncResult.success([]))).toMatchObject({
      children: [],
      unsupported: false,
      failed: false,
    });
    expect(agentsFamilyEntries(AsyncResult.failure(Cause.fail("Read failed")))).toMatchObject({
      children: null,
      unsupported: false,
      failed: true,
    });
  });
});

it("requires a loaded child or a positive presence read to show the Agents launcher", () => {
  expect(showAgentsLauncher(false, AsyncResult.failure(Cause.fail("Read failed")))).toBe(false);
  expect(showAgentsLauncher(true, AsyncResult.failure(Cause.fail("Read failed")))).toBe(true);
  expect(showAgentsLauncher(false, AsyncResult.success(true))).toBe(true);
  expect(showAgentsLauncher(false, AsyncResult.success(false))).toBe(false);
});
