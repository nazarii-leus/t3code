import { ORCHESTRATION_V2_WS_METHODS, type ScopedThreadRef } from "@t3tools/contracts";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { threadChildrenReadTarget } from "@t3tools/client-runtime/state/thread-subagents";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "./shell";
import { serverEnvironment } from "./server";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});

export const threadChildrenRead = (ref: ScopedThreadRef) =>
  orchestrationEnvironment.threadChildren(threadChildrenReadTarget(ref));

export const threadFamilyLauncher = orchestrationEnvironment.threadFamilyLauncher;
