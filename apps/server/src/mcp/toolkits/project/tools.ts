import { McpAttachmentInput } from "../attachment/input.ts";
import {
  clampedPositiveInt,
  NonNegativeInt,
  ModelSelection,
  ProviderInstanceId,
  ProviderOptionSelections,
  TrimmedNonEmptyString,
  ThreadId,
  RunId,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2WorkflowOrigin,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  RuntimeMode,
  ProviderInteractionMode,
  Project,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectId,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadFolder,
  OrchestratorMcpThreadParent,
  OrchestratorMcpThreadReply,
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  OrchestratorMcpThreadImportInput,
  OrchestratorMcpThreadImportResult,
  AGENT_LOOP_LIMIT_REASON,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  success: Project,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
};
const ProjectListTool = Tool.make("t3_project_list", {
  ...shared,
  description: "List projects. Pages can shift.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({
    projects: Schema.Array(Project),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectReadTool = Tool.make("t3_project_read", {
  ...shared,
  description: "Read one project: workspace and saved scripts.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectCreateTool = Tool.make("t3_project_create", {
  ...shared,
  description:
    "Register a project folder. `createWorkspaceRootIfMissing` creates it; a registered folder is rejected. No `workspaceRoot`: makes a git repo from `title` with README, icon, first commit (`commitError` on failure; project still exists). Clone first with `t3_project_clone` if needed.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ProjectCreatePayload.fields,
    workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
  }),
  success: Schema.Struct({ ...Project.fields, commitError: Schema.optional(Schema.String) }),
  dependencies: [...shared.dependencies, ManagedProjectFolders.ManagedProjectFolders],
}).annotate(Tool.Destructive, true);
const ProjectUpdateTool = Tool.make("t3_project_update", {
  ...shared,
  description: "Update one project's settings. Omitted fields are unchanged.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    ...ProjectUpdatePayload.fields,
  }),
}).annotate(Tool.Destructive, true);
const ProjectDeleteTool = Tool.make("t3_project_delete", {
  ...shared,
  description: "Delete one project. Nonempty needs `force: true`. Folder on disk stays.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    force: Schema.optionalKey(Schema.Boolean),
  }),
  dependencies: [
    ...shared.dependencies,
    ProjectCloneTracker.ProjectCloneTracker,
    ManagedProjectFolders.ManagedProjectFolders,
  ],
}).annotate(Tool.Destructive, true);
const ProjectCloneTool = Tool.make("t3_project_clone", {
  ...shared,
  description:
    "Clone a repository (`destinationPath` new or empty). Register after with `t3_project_create`, with the same `environmentId`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...SourceControlCloneRepositoryInput.fields,
  }),
  success: SourceControlCloneRepositoryResult,
  dependencies: [
    ...shared.dependencies,
    SourceControlRepositoryService.SourceControlRepositoryService,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);
const LaunchModelSelection = Schema.Struct({
  instanceId: Schema.optional(ProviderInstanceId).annotate({
    description:
      "Provider instance from `orchestrator_capabilities`. If both provider fields are omitted, T3 prefers your instance, then the only match, then the project default among allowed instances offering the model. With no known match, T3 tries your instance or the project default. A missing catalog can skip validation. On an ambiguous match or older linked server, pass an explicit instance ID.",
  }),
  provider: Schema.optional(ProviderInstanceId).annotate({
    description: "Same as `instanceId`, which wins when both are given.",
  }),
  // Described on the encoded string: tool schemas are drawn from it, so a description on the
  // trimmed type would not be advertised.
  model: Schema.String.annotate({
    description: "Model ID from `orchestrator_capabilities`.",
  }).pipe(Schema.decodeTo(TrimmedNonEmptyString)),
  options: Schema.optional(Schema.NullOr(ProviderOptionSelections)),
});

const ThreadLaunchTool = Tool.make("t3_thread_launch", {
  ...shared,
  description:
    "Create a thread in its workspace before starting. Task in `message`. Omit model and modes to inherit yours; modes cannot exceed yours. `projectId` defaults to the project of `folder`, else yours (outside a thread, pass `projectId`, a `folder` with a project, or `scratch`). If the tool response is lost, look for the thread before you retry with the same `clientRequestId`; correct invalid arguments first. Follow it with `t3_thread_read` or `t3_thread_wait`, unless `reply` returns its answer to you. Mention it with its `link`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    scratch: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "No project: a new Scratch folder. Not with `projectId` or `workspaceStrategy`.",
      }),
    ),
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(LaunchModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    workspaceStrategy: Schema.optional(
      OrchestrationV2ThreadLaunchWorkspaceStrategy.annotate({
        description:
          "'worktree': new checkout from `baseRef`. Honor a requested base. Otherwise, independent work uses the default branch as `remote/branch` (e.g. `origin/main`) with `startFromOrigin: true`; with no remote, use the local default branch. Required unpublished commits and dependent or stacked work use their local base with `startFromOrigin: false`. 'existing_worktree': bind `worktreePath`, a project worktree. 'root': project checkout, the default, not your worktree. A child session (`parent:'self'`) in your project defaults to your worktree while that is still one of the project's worktrees. Uncommitted edits are not copied.",
      }),
    ),
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "First prompt. Omit it and `attachments` for idle.",
      }),
    ),
    attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "As in `t3_thread_send`. Needs `message`.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    folder: Schema.optional(OrchestratorMcpThreadFolder),
    parent: Schema.optional(OrchestratorMcpThreadParent),
    reply: Schema.optional(
      OrchestratorMcpThreadReply.annotate({
        description:
          "Get the thread's final answer to `message` back in your thread. Default: on for `parent:'self'`. Ignored without a calling thread at the destination.",
      }),
    ),
    /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
    delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
    /** Set by a linked environment whose workflow run this thread is a step of; ignored otherwise. */
    workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    modelSelection: ModelSelection,
    runId: Schema.NullOr(RunId),
    status: Schema.NullOr(OrchestrationV2RunStatus),
    holdReason: Schema.optional(Schema.Literal(AGENT_LOOP_LIMIT_REASON)),
    /** Where it went and why its project: named, the folder's, or the caller's (origin). */
    placement: Schema.optional(
      Schema.Struct({
        folder: Schema.NullOr(Schema.String),
        projectId: ProjectId,
        from: Schema.Literals(["named", "folder", "origin"]),
      }),
    ),
  }),
  dependencies: [
    ...shared.dependencies,
    ThreadLaunchService.ThreadLaunchService,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
    ServerConfig.ServerConfig,
    ServerSettings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
    DocumentText.DocumentText,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadImportTool = Tool.make("t3_thread_import", {
  ...shared,
  description:
    "Create a thread here that continues a conversation handed off from another T3 Code environment. `messages` become its history; `continuationPrompt` starts its first run. A retry with the same `source` returns the same thread.",
  parameters: OrchestratorMcpThreadImportInput,
  success: OrchestratorMcpThreadImportResult,
  dependencies: [
    ...shared.dependencies,
    ThreadImportService.ThreadImportService,
    ProviderRegistry.ProviderRegistry,
    HandoffImport.HandoffImport,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  // A linked environment's handoff calls this; nothing else is offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ProjectToolkit = Toolkit.make(
  ThreadLaunchTool,
  ThreadImportTool,
  ProjectListTool,
  ProjectReadTool,
  ProjectCreateTool,
  ProjectUpdateTool,
  ProjectDeleteTool,
  ProjectCloneTool,
);
