import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { startNewThreadFromContext } from "./chatThreadActions";

describe("chatThreadActions", () => {
  it("starts a new thread in the open thread's folder, and without one elsewhere", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("tasks");
    const handleNewThread = vi.fn(async () => undefined);
    const start = (tags: ReadonlyArray<string> | null) =>
      startNewThreadFromContext({
        activeDraftThread: null,
        activeThread: tags === null ? undefined : { environmentId, projectId, source: { tags } },
        defaultProjectRef: scopeProjectRef(environmentId, ProjectId.make("other")),
        handleNewThread,
      });
    await start(["in:Tasks"]);
    await start(null);
    expect(handleNewThread.mock.calls).toEqual([
      [scopeProjectRef(environmentId, projectId), { tags: ["in:Tasks"] }],
      [scopeProjectRef(environmentId, ProjectId.make("other"))],
    ]);
  });
});
