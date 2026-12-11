import {
  ORCHESTRATION_V2_THREAD_CHILDREN_MAX_DEPTH,
  ORCHESTRATION_V2_WS_METHODS,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "./shell";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});

/** The family read the subagents panel shows: every depth, archived threads included. */
export const threadChildrenRead = (ref: ScopedThreadRef) =>
  orchestrationEnvironment.threadChildren({
    environmentId: ref.environmentId,
    input: {
      threadId: ref.threadId,
      depth: ORCHESTRATION_V2_THREAD_CHILDREN_MAX_DEPTH,
      includeArchived: true,
    },
  });
