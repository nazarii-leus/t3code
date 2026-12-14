// @effect-diagnostics nodeBuiltinImport:off - a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  EnvironmentId,
  ProjectId,
  ServerSettingsError,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type Project as ProjectRecord,
  type ModelSelection,
  type ProjectScript,
  type RuntimeMode,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DocumentText from "../../../provider/DocumentText.ts";
import {
  OrchestratorChildSessionRefusedError,
  OrchestratorRuntimeModeAboveCeilingError,
} from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../../../attachmentStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  readonly providerInstanceAliases?: Record<ProviderInstanceId, ProviderInstanceId>;
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  /** Provider instances the project turns off. Not with `overrideModel`. */
  readonly disabledInProject?: ReadonlyArray<ProviderInstanceId>;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** The orchestrator refuses any new child session, as past the depth setting. */
  readonly refusedChildSession?: true;
  readonly sidebarFolders?: ReadonlyArray<{ readonly path: string; readonly project?: string }>;
  /** Projects besides the target that the project service knows. */
  readonly otherProjectIds?: ReadonlyArray<ProjectId>;
  readonly archivedProjectIds?: ReadonlyArray<ProjectId>;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model: input.overrideModel === undefined ? modelSelection : null,
  };
  const layerDependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot: () => Effect.succeed(input.providers ?? []),
    }),
    ServerSettings.layerTest({
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.providerInstanceAliases === undefined
        ? {}
        : { providerInstanceAliases: input.providerInstanceAliases }),
      // Each instance the registry reports is one Settings configures.
      ...(input.providers === undefined
        ? {}
        : {
            providerInstances: Object.fromEntries(
              input.providers.map((provider) => [
                provider.instanceId,
                { driver: provider.driver, enabled: true },
              ]),
            ),
          }),
      ...(input.sidebarFolders === undefined ? {} : { sidebarFolders: [...input.sidebarFolders] }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.disabledInProject === undefined
        ? {}
        : {
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: Object.fromEntries(
                  input.disabledInProject.map((instanceId) => [instanceId, { enabled: false }]),
                ),
              },
            },
          }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: input.overrideModel,
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.providerInstanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getShellSnapshot: () =>
        Effect.succeed({ threads: [] } as unknown as OrchestrationV2ThreadShellSnapshot),
      // A thread exists once a launch started it.
      getThreadShell: (threadId) => {
        if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
        const launch = input.launched.find((candidate) => candidate.threadId === threadId);
        return Effect.succeed(
          launch === undefined
            ? null
            : ({
                id: launch.threadId,
                projectId: launch.projectId,
                modelSelection: launch.modelSelection,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        );
      },
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) => {
        input.launched.push(launch);
        if (input.refusedByCeiling) {
          return Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new OrchestratorRuntimeModeAboveCeilingError({
                commandId: launch.commandId,
                threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                refused: "mode",
                runtimeMode: launch.runtimeMode,
                maxRuntimeMode: "approval-required",
                organization: "Example Corp",
              }),
            }),
          );
        }
        if (input.refusedChildSession && launch.tags?.some((tag) => tag.startsWith("parent:"))) {
          return Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new OrchestratorChildSessionRefusedError({
                commandId: launch.commandId,
                parentThreadId: ThreadId.make("thread:child"),
                refused: "depth",
                depth: 2,
                maxDepth: 1,
              }),
            }),
          );
        }
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection,
            },
            runs: [],
            messages: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId ||
            input.otherProjectIds?.includes(id) === true ||
            input.archivedProjectIds?.includes(id) === true
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
                archivedAt: input.archivedProjectIds?.includes(id)
                  ? "2026-12-01T00:00:00.000Z"
                  : null,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
};

it.effect("refuses an agent command before launching a thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", { title: "Command", projectId, message: " /clear" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: "An agent message cannot begin with a command or skill.",
    });
    expect(launched).toHaveLength(0);
  }),
);

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, modelSelection, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          defaultRuntimeMode,
          launched,
          ...(overrideModel === undefined ? {} : { overrideModel }),
          ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
          ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", targeted === false ? input : { ...input, projectId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, launched, projectId, modelSelection };
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.gen(function* () {
    // Pi offers no Auto; a mode a provider lacks would run as Supervised.
    const pi = ProviderInstanceId.make("pi");
    const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          {
            instanceId: pi,
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { result: result.at(-1)?.result, launched };
    });

    const inherited = yield* launchPi();
    expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

    const requested = yield* launchPi("auto");
    expect(requested.result).toMatchObject({ code: "invalid_request" });
    expect(requested.launched).toHaveLength(0);

    const offered = yield* launchPi("approval-required");
    expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
  }),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      callerThread: {
        id: ThreadId.make("thread:bot"),
        projectId: ProjectId.make("project:client-target"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        toolOverrides,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeRunId: "run:bot",
        lineage: { relationshipToParent: null, parentThreadId: null },
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadShell,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", { projectId, title: "Worker", modelSelection })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
  }),
);

it.effect(
  "a launch keeps the reply wish of a child session and of an attachment-only message",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const lead = ThreadId.make("thread:lead");
      const { projectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread: {
          id: lead,
          projectId: ProjectId.make("project:client-target"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          activeRunId: "run:lead",
          tags: [],
          lineage: { relationshipToParent: null, parentThreadId: null },
          archivedAt: null,
          deletedAt: null,
        } as unknown as OrchestrationV2ThreadShell,
      });
      const context = yield* Layer.build(dependencies);
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(Layer.succeedContext(context)),
          ),
        ),
      );
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(context));
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
      const image = Effect.fn("image")(function* () {
        const attachment = {
          type: "image" as const,
          id: ChatAttachmentId.make(createPendingAttachmentId()),
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
        yield* fs.writeFile(path!, new Uint8Array([1, 2, 3, 4]));
        return attachment;
      });
      const launch = (input: {
        readonly parent?: "self";
        readonly message?: string;
        readonly attachments?: ReadonlyArray<Effect.Success<ReturnType<typeof image>>>;
        readonly reply?: boolean;
      }) =>
        toolkit
          .handle("t3_thread_launch", { projectId, title: "Work", modelSelection, ...input })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(context));
      yield* launch({ message: "Answer me", reply: true });
      // A child session answers the thread that started it unless told not to, as a send does.
      yield* launch({ parent: "self", message: "Look into it" });
      yield* launch({ attachments: [yield* image()], reply: true });
      yield* launch({ parent: "self", attachments: [yield* image()], reply: false });
      yield* launch({ message: "Not mine to answer" });

      const text = yield* fs
        .readFileString(`${config.stateDir}/reply-requests.jsonl`)
        .pipe(Effect.orElseSucceed(() => ""));
      const recorded = text
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as { receiver: string; sender: string; reply: boolean });
      expect(launched).toHaveLength(5);
      expect(recorded.map(({ receiver, sender, reply }) => [receiver, sender, reply])).toEqual(
        launched.slice(0, 4).map((input, index) => [input.threadId, lead, index !== 3]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        driver === "claudeAgent"
          ? {
              slug: "claude-opus",
              name: "Opus",
              aliases: ["opus"],
              isCustom: false,
              capabilities: null,
            }
          : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      // The project folder's own provider config adds a model the machine catalog lacks.
      workspaceSnapshots:
        driver === "codex"
          ? [
              {
                cwd: "/projects/client-target",
                checkedAt: "2026-01-01T00:00:00Z",
                slashCommands: [],
                skills: [],
                models: [
                  { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
                  { slug: "folder-local", name: "Local", isCustom: false, capabilities: null },
                ],
              },
            ]
          : [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (instanceId: string, model: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(dependencies),
        );

    for (const [instanceId, model] of [
      ["claudeAgent", "claude-unadvertised"],
      ["codex", "opus"],
    ] as const) {
      expect(yield* launchWith(instanceId, model)).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining(
          `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
        ),
      });
    }
    expect(launched).toHaveLength(0);

    expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "Opus" },
    });
    expect(yield* launchWith("codex", "folder-local")).toMatchObject({
      modelSelection: { instanceId: "codex", model: "folder-local" },
    });
    expect(launched).toHaveLength(2);
  }),
);

it.effect("only a full-access client may pick the agent's own mode at launch", () =>
  Effect.gen(function* () {
    const agent = ProviderInstanceId.make("acp-agent");
    const launchAs = (runtimeModeCeiling: "approval-required" | "full-access") =>
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          launched,
          providers: [
            {
              instanceId: agent,
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [
                {
                  slug: "default",
                  name: "Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_t3/session-mode",
                        label: "Mode",
                        type: "select",
                        options: [
                          { id: "default", label: "Default" },
                          { id: "yolo", label: "YOLO" },
                        ],
                        currentValue: "default",
                      },
                    ],
                  },
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              options: [{ id: "_t3/session-mode", value: "yolo" }],
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((collected) => collected.at(-1)?.result),
            Effect.provide(dependencies),
          );
        return { result, launched };
      });

    const supervised = yield* launchAs("approval-required");
    expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
    expect(supervised.launched).toHaveLength(0);

    const fullAccess = yield* launchAs("full-access");
    expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([
      [{ id: "_t3/session-mode", value: "yolo" }],
    ]);
  }),
);

it.effect("a launch files its thread in a folder, in the folder's existing spelling", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      sidebarFolders: [{ path: "Customers/PuL" }],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (options: { readonly folder?: string; readonly parent?: "self" }) =>
      toolkit.handle("t3_thread_launch", { title: "Fix", projectId, ...options }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((result) => result.at(-1)?.result),
        Effect.provide(dependencies),
      );

    yield* launch({ folder: "customers / pul" });
    yield* launch({});
    expect(launched.map((input) => input.tags)).toEqual([["in:Customers/PuL"], undefined]);
    // An outside client has no thread to nest the new one under.
    expect(yield* launch({ parent: "self" })).toMatchObject({ code: "invalid_request" });
    expect(yield* launch({ folder: "A/B/C/D/E" })).toMatchObject({ code: "invalid_request" });
    expect(launched).toHaveLength(2);
  }),
);

it.effect("a launch is placed by the one rule: named or caller's folder, then its project", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const home = ProjectId.make("project:caller-home");
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      otherProjectIds: [home],
      archivedProjectIds: [ProjectId.make("project:old")],
      sidebarFolders: [
        { path: "Customers" },
        { path: "Customers/PuL", project: "project:client-target" },
        { path: "Other" },
        { path: "Archive", project: "project:old" },
      ],
      callerThread: {
        id: ThreadId.make("thread:lead"),
        projectId: home,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeRunId: "run:lead",
        tags: ["in:Customers/PuL"],
        lineage: { relationshipToParent: null, parentThreadId: null },
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadShell,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (options: {
      readonly folder?: string | null;
      readonly parent?: "self";
      readonly projectId?: ProjectId;
      readonly clientRequestId?: string;
    }) =>
      toolkit.handle("t3_thread_launch", { title: "Work", ...options }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((result) => result.at(-1)?.result),
        Effect.provide(dependencies),
      );

    yield* launch({ folder: "customers/pul" });
    yield* launch({ folder: "Customers/PuL", projectId: home });
    yield* launch({ folder: "Other" });
    // From the caller: its folder and that folder's project, for a child too.
    yield* launch({});
    yield* launch({ parent: "self" });
    yield* launch({ folder: "Customers/PuL", parent: "self" });
    yield* launch({ folder: null });
    // A sub-session without a folder of its own is in its parent's, so it takes that one's project.
    yield* launch({ folder: null, parent: "self" });
    // A named folder whose project is archived is refused, naming that project.
    expect(yield* launch({ folder: "Archive" })).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/names project ".+", which is archived/),
    });
    // A retry that names no project replays the first launch in the project it started in.
    yield* launch({ folder: "Customers/PuL", projectId: home, clientRequestId: "retry" });
    const replayed = yield* launch({ folder: "Customers/PuL", clientRequestId: "retry" });
    expect(launched.map((input) => [input.projectId, input.tags])).toEqual([
      [projectId, ["in:Customers/PuL"]],
      [home, ["in:Customers/PuL"]],
      [home, ["in:Other"]],
      [projectId, ["in:Customers/PuL"]],
      [projectId, ["parent:thread:lead", "in:Customers/PuL"]],
      [projectId, ["parent:thread:lead", "in:Customers/PuL"]],
      [home, undefined],
      [projectId, ["parent:thread:lead"]],
      [home, ["in:Customers/PuL"]],
      [home, ["in:Customers/PuL"]],
    ]);
    expect(replayed).toMatchObject({
      placement: { folder: "Customers/PuL", projectId: home, from: "named" },
    });
  }),
);

it.effect("a child session in its parent's project works in its parent's checkout", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-child-checkout-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "lead-work");
    yield* fileSystem.makeDirectory(repo);
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const target = ProjectId.make("project:client-target");
    const caller = (worktreePath: string) =>
      ({
        id: ThreadId.make("thread:lead"),
        projectId: target,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeRunId: "run:lead",
        tags: [],
        worktreePath,
        branch: "lead-work",
        lineage: { relationshipToParent: null, parentThreadId: null },
        archivedAt: null,
        deletedAt: null,
      }) as unknown as OrchestrationV2ThreadShell;
    const launchFrom = (
      worktreePath: string,
      options: { readonly parent?: "self"; readonly projectId?: ProjectId },
    ) =>
      Effect.gen(function* () {
        const { dependencies } = clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          workspaceRoot: repo,
          linked: true,
          otherProjectIds: [ProjectId.make("project:home")],
          callerThread: caller(worktreePath),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        if (launched.length === 0) {
          const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
          for (const args of [
            ["init", "-b", "main"],
            ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "i"],
            ["worktree", "add", "-b", "lead-work", worktree],
          ]) {
            yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
          }
        }
        yield* toolkit
          .handle("t3_thread_launch", { title: "Work", ...options })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      });
    yield* launchFrom(worktree, { parent: "self" });
    // An ordinary thread, a child in another project, or a parent whose checkout is gone: the root.
    yield* launchFrom(worktree, {});
    yield* launchFrom(worktree, { parent: "self", projectId: ProjectId.make("project:home") });
    yield* launchFrom(path.join(root, "removed"), { parent: "self" });
    expect(launched.map((input) => input.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree, branch: "lead-work" },
      { type: "root" },
      { type: "root" },
      { type: "root" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Two codex accounts both offer gpt-5.5; the project's default model is claudeAgent's claude-opus.
const modelOnlyProviders: ServerProvider[] = (
  [
    ["claudeAgent", "claudeAgent", ["claude-opus", "claude-sonnet"]],
    ["codex", "codex", ["gpt-5.4", "gpt-5.5"]],
    ["codexWork", "codex", ["gpt-5.5"]],
  ] as const
).map(([instanceId, driver, models]) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00Z",
  models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
}));

const codexCaller = {
  id: ThreadId.make("thread:codex-caller"),
  projectId: ProjectId.make("project:client-target"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  providerInstanceId: ProviderInstanceId.make("codex"),
  activeRunId: "run:codex-caller",
  lineage: { relationshipToParent: null, parentThreadId: null },
  archivedAt: null,
  deletedAt: null,
} as unknown as OrchestrationV2ThreadShell;

/** Launches that name only a model, from `callerThread` or else from a client. */
const modelOnlyLauncher = (options: {
  readonly callerThread?: OrchestrationV2ThreadShell;
  readonly disabledInProject?: ReadonlyArray<ProviderInstanceId>;
  readonly providerInstanceAliases?: Record<ProviderInstanceId, ProviderInstanceId>;
}) =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const harness = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      providers: modelOnlyProviders,
      ...options,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
          Layer.provide(harness.dependencies),
        ),
      ),
    );
    const launch = (model: string, clientRequestId?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Work",
          projectId: harness.projectId,
          modelSelection: { model },
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(harness.dependencies),
        );
    return { launch, launched, projectDefaults: harness.projectDefaults };
  });

it.effect(
  "a launch that names only a model runs it on its caller's provider when that offers it",
  () =>
    Effect.gen(function* () {
      const fromThread = yield* modelOnlyLauncher({ callerThread: codexCaller });
      expect(yield* fromThread.launch("gpt-5.5")).toMatchObject({
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      });

      // Outside a thread, a model only one provider offers runs there.
      const client = yield* modelOnlyLauncher({});
      const sonnet = yield* client.launch("claude-sonnet", "sonnet");
      expect(sonnet).toMatchObject({
        modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet" },
      });
      // A model no known catalog lists is tried on the project default model's provider.
      expect(yield* client.launch("gpt-9")).toMatchObject({
        code: "model_unavailable",
        message:
          "Model gpt-9 is not advertised by provider claudeAgent. Advertised models: claude-opus, claude-sonnet.",
      });
      client.projectDefaults.model = null;
      expect(yield* client.launch("gpt-9")).toMatchObject({
        code: "invalid_request",
        message:
          "Pass `modelSelection.instanceId`: no provider is known to advertise gpt-9, and the project has no default model. orchestrator_capabilities lists providers and models.",
      });
      // An accepted launch keeps its receipt, though its provider could no longer be found now.
      expect(yield* client.launch("claude-sonnet", "sonnet")).toEqual(sonnet);
      expect(client.launched.map((input) => input.modelSelection.instanceId)).toEqual([
        "claudeAgent",
        "claudeAgent",
      ]);
    }),
);

it.effect(
  "a model-only launch prefers the caller's effective instance over the project default",
  () =>
    Effect.gen(function* () {
      const previousInstance = ProviderInstanceId.make("codex-old");
      const fromThread = yield* modelOnlyLauncher({
        callerThread: {
          ...codexCaller,
          modelSelection: { ...codexCaller.modelSelection, instanceId: previousInstance },
        },
        providerInstanceAliases: { [previousInstance]: ProviderInstanceId.make("codex") },
      });
      fromThread.projectDefaults.model = {
        instanceId: ProviderInstanceId.make("codexWork"),
        model: "gpt-5.5",
      };

      expect(yield* fromThread.launch("gpt-5.5")).toMatchObject({
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      });
      expect(yield* fromThread.launch("gpt-9")).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining("provider codex."),
      });
    }),
);

it.effect("a model-only launch can use the project default's effective instance", () =>
  Effect.gen(function* () {
    const previousInstance = ProviderInstanceId.make("codex-old");
    const client = yield* modelOnlyLauncher({
      providerInstanceAliases: { [previousInstance]: ProviderInstanceId.make("codexWork") },
    });
    client.projectDefaults.model = { instanceId: previousInstance, model: "gpt-5.5" };

    expect(yield* client.launch("gpt-5.5")).toMatchObject({
      modelSelection: { instanceId: "codexWork", model: "gpt-5.5" },
    });
  }),
);

it.effect("a launch that names only another provider's model runs on the one that offers it", () =>
  Effect.gen(function* () {
    const fromThread = yield* modelOnlyLauncher({ callerThread: codexCaller });
    expect(yield* fromThread.launch("claude-sonnet")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet" },
    });
  }),
);

it.effect(
  "a launch that names only a model passes over a caller's instance the project disallows",
  () =>
    Effect.gen(function* () {
      const fromThread = yield* modelOnlyLauncher({
        callerThread: codexCaller,
        disabledInProject: [ProviderInstanceId.make("codex")],
      });
      expect(yield* fromThread.launch("gpt-5.5")).toMatchObject({
        modelSelection: { instanceId: "codexWork", model: "gpt-5.5" },
      });
    }),
);

it.effect(
  "a launch that names only a model several providers offer, none preferred, lists them",
  () =>
    Effect.gen(function* () {
      const client = yield* modelOnlyLauncher({});
      expect(yield* client.launch("gpt-5.5")).toMatchObject({
        code: "invalid_request",
        message:
          "Pass `modelSelection.instanceId`: codex, codexWork are all known to advertise gpt-5.5, and none of them is the provider of the project's default model.",
      });
      expect(client.launched).toEqual([]);
    }),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string | undefined) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch("fix-1");
    yield* launch("fix-1");
    yield* launch("fix-2");
    yield* launch(undefined);
    yield* launch(undefined);
    const ids = launched.map((input) => [input.commandId, input.threadId]);
    // The same key sends the same command and thread ids, which the launch
    // service replays instead of starting a second thread.
    expect(ids[0]).toEqual(ids[1]);
    expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
    expect(ids[2]).not.toEqual(ids[0]);
    // Without a key every launch is new.
    expect(ids[3]).not.toEqual(ids[4]);
  }),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imports = Layer.mock(ThreadImportService.ThreadImportService)({
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId,
          created: true,
          runId: null,
        });
      },
    });
    const imported = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-alias",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
        worktreePath: alias,
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(dependencies, imports, Layer.mock(HandoffImport.HandoffImport)({})),
        ),
      );
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        workspaceStrategy.type !== "worktree"
          ? Effect.void
          : workspaceStrategy.baseRef === "t3/renamed"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId,
                  projectTitle: "Client target",
                  workspaceRoot: "/projects/client-target",
                  baseRef: workspaceStrategy.baseRef,
                }),
              )
            : workspaceStrategy.branch === "feature/taken"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBranchExistsError({
                    projectId,
                    projectTitle: "Client target",
                    branch: workspaceStrategy.branch,
                  }),
                )
              : Effect.void,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string, branch?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
    );
    expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
    });
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy.type),
        source,
      ).toEqual(["worktree", "root"]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.gen(function* () {
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId: ProjectId.make("project:client-target"),
        title: "Moved",
        modelSelection,
        messages: [],
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadImportService.ThreadImportService)({}),
            Layer.mock(HandoffImport.HandoffImport)({}),
          ),
        ),
      );
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...(driver === "claudeAgent"
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }
        : {}),
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      fallbackModel,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Fallback",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      modelSelection: fallbackModel,
    });
    expect(launched[0]?.modelSelection).toEqual(fallbackModel);
  }),
);

const deletedProject = (id: ProjectId) => ({
  id,
  title: "client-target",
  workspaceRoot: "/projects/client-target",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
});

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.gen(function* () {
    const deleted: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: (projectId) => Effect.succeed(projectId === harness.projectId),
        }),
        Layer.mock(Project.ProjectService)({
          delete: (input) =>
            Effect.sync(() => {
              deleted.push(input.projectId);
              return deletedProject(input.projectId);
            }),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(deleted).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/scratch|no project/i),
    });
  }),
);

it.effect("a launch settings failure keeps its cause in the server log", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { dependencies, projectId } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
    });
    const cause = new ServerSettingsError({
      settingsPath: "/settings.json",
      operation: "read-file",
      cause: new Error("fixture-read-failed"),
    });
    const logs: Array<unknown> = [];
    const services = Layer.mergeAll(
      dependencies,
      Layer.mock(ServerSettings.ServerSettingsService)({ getSettings: Effect.fail(cause) }),
      Logger.layer([Logger.make(({ message }) => logs.push(message))]),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(services)),
      ),
    );
    const refused = yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Work",
        modelSelection: { model: "fixture-model" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(services));
    expect(launched).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "orchestration_error",
      message: "Unable to read server settings.",
    });
    expect(logs).toContainEqual(["mcp.thread-launch.settings-read-failed", { projectId, cause }]);
  }),
);

it.effect("a launch the orchestrator refuses as a child session tells the agent why", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      refusedChildSession: true,
      callerThread: {
        id: ThreadId.make("thread:child"),
        projectId: ProjectId.make("project:client-target"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeRunId: "run:child",
        tags: ["parent:thread:lead"],
        lineage: { relationshipToParent: null, parentThreadId: null },
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadShell,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (options: { readonly parent?: "self" }) =>
      toolkit.handle("t3_thread_launch", { title: "Work", ...options }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((result) => result.at(-1)?.result),
        Effect.provide(dependencies),
      );
    expect(yield* launch({ parent: "self" })).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining(
        "2 levels deep, past the limit of 1 set on the machine it would run on",
      ),
    });
    expect(launched[0]?.tags).toEqual(["parent:thread:child"]);
    expect(yield* launch({})).toMatchObject({ threadId: launched[1]?.threadId });
  }),
);
