import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ModelSelection,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  resolveNewThreadModelSelectionOverride,
  startNewThreadFromContext,
} from "./chatThreadActions";

const PROJECT_DEFAULT_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "project-default",
};
const CARRIED_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "carried-model",
};

describe("chatThreadActions", () => {
  it("does not carry a non-explicit model from the destination draft back into itself", () => {
    expect(
      resolveNewThreadModelSelectionOverride({
        projectDefaultSelection: null,
        carrySelection: CARRIED_SELECTION,
        carrySourceDraftId: "draft-a",
        destinationDraftId: "draft-a",
      }),
    ).toBeNull();
  });

  it("keeps the project default above any carried selection", () => {
    expect(
      resolveNewThreadModelSelectionOverride({
        projectDefaultSelection: PROJECT_DEFAULT_SELECTION,
        carrySelection: CARRIED_SELECTION,
        carrySourceDraftId: "draft-a",
        destinationDraftId: "draft-b",
      }),
    ).toEqual(PROJECT_DEFAULT_SELECTION);
  });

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
