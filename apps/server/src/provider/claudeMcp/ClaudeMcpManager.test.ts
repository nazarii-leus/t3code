// @effect-diagnostics nodeBuiltinImport:off - the fake Claude edits its profile the way Claude does.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeMcpQueryError, type ClaudeMcpQuery } from "../ClaudeProvider.ts";
import { makeClaudeMcpManager, redactMcpTarget } from "./ClaudeMcpManager.ts";
import { liveClaudeQueryKey, trackLiveClaudeQuery } from "./liveClaudeQueries.ts";

describe("redactMcpTarget", () => {
  it("keeps only the origin and path of a URL", () => {
    expect(
      redactMcpTarget({ type: "http", url: "https://user:pass@mcp.example.com/mcp?key=secret" }),
    ).toBe("https://mcp.example.com/mcp");
  });

  it("masks token-like arguments of a command", () => {
    expect(
      redactMcpTarget({
        command: "npx",
        args: [
          "notes-mcp",
          "--token",
          "abc",
          "--api-key=xyz",
          "API_KEY=1",
          "notarealsecret0123456789abcdef",
        ],
      }),
    ).toBe("npx notes-mcp --token •••• --api-key=•••• API_KEY=•••• ••••");
  });
});

describe("redactMcpTarget hides secrets in every place a server can carry them", () => {
  it.each([
    [
      "a URL argument with a token in its query",
      { command: "mcp-remote", args: ["https://mcp.example.com/sse?token=abc123"] },
      "mcp-remote https://mcp.example.com/sse",
    ],
    [
      "a header flag and its value",
      { command: "mcp-remote", args: ["--header", "Authorization: Bearer abc123"] },
      "mcp-remote --header ••••",
    ],
    [
      "an authorization value without a flag",
      { command: "mcp-remote", args: ["Authorization: Bearer abc123"] },
      "mcp-remote ••••",
    ],
    [
      "a token in the URL path",
      { type: "http", url: "https://mcp.example.com/s/0123456789abcdefghijklmnop/mcp" },
      "https://mcp.example.com/s/••••/mcp",
    ],
  ])("%s", (_name, config, expected) => {
    expect(redactMcpTarget(config)).toBe(expected);
  });
});

it.layer(NodeServices.layer)("makeClaudeMcpManager", (it) => {
  it.effect("shows a server turned off in a project as off at once", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-mcp-" });
      const profileFile = path.join(root, ".claude.json");
      yield* fileSystem.writeFileString(
        profileFile,
        JSON.stringify({ mcpServers: { jira: { type: "http", url: "https://jira/mcp" } } }),
      );
      const toggled: Array<[string, boolean]> = [];
      // This fake does not write the profile, as if Claude wrote it late.
      const query: ClaudeMcpQuery = {
        mcpServerStatus: async () =>
          [{ name: "jira", status: "connected", scope: "user" }] as never,
        toggleMcpServer: async (name, enabled) => void toggled.push([name, enabled]),
        reconnectMcpServer: async () => undefined,
      };
      const manager = yield* makeClaudeMcpManager({
        instanceId: ProviderInstanceId.make("claude"),
        folder: root,
        profileFile,
        neutralCwd: root,
        binaryPath: "claude",
        environment: {},
        query: (input) => Effect.promise(() => input.use(query)),
        activeAccountName: Effect.succeed(null),
      });
      const project = { id: "p1", name: "Probe", root };
      const checked = yield* manager.check(project, null);
      const jira = checked.servers.find((server) => server.name === "jira")!;
      expect(jira.state).toBe("connected");

      const after = yield* manager.setEnabled(project, jira.key, false);

      expect(toggled).toEqual([["jira", false]]);
      expect(after.servers.find((server) => server.key === jira.key)?.state).toBe("disabled");
    }),
  );

  type Profile = {
    mcpServers?: object;
    projects?: Record<string, { disabledMcpServers?: string[] }>;
  };

  /**
   * A manager over a fake Claude that keeps "off in this project" where Claude does (the project's
   * `disabledMcpServers` in its profile) and reports such a server as disabled.
   */
  const setUp = Effect.fn("setUp")(function* (input: {
    readonly profile: Profile;
    readonly mcpJson?: object;
    readonly failChecks?: boolean;
    /** Servers a plugin brings: they show up only in a check. */
    readonly plugins?: ReadonlyArray<string>;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-mcp-" });
    const profileFile = path.join(root, ".claude.json");
    const read = (): Profile => JSON.parse(NodeFS.readFileSync(profileFile, "utf8"));
    const write = (profile: Profile) => NodeFS.writeFileSync(profileFile, JSON.stringify(profile));
    const disabledHere = () => read().projects?.[root]?.disabledMcpServers ?? [];
    write(input.profile);
    if (input.mcpJson)
      NodeFS.writeFileSync(path.join(root, ".mcp.json"), JSON.stringify(input.mcpJson));
    const checkedAlone: string[] = [];
    const query = (only?: { readonly name: string }): ClaudeMcpQuery => ({
      mcpServerStatus: async () => {
        const names = only ? [only.name] : Object.keys(read().mcpServers ?? {});
        const plugins = only ? [] : (input.plugins ?? []);
        return [
          ...names.map((name) => ({ name, scope: "user" })),
          ...plugins.map((name) => ({ name, scope: "dynamic", source: "plugin" })),
        ].map((server) => ({
          ...server,
          status: !only && disabledHere().includes(server.name) ? "disabled" : "connected",
        })) as never;
      },
      toggleMcpServer: async (name, enabled) => {
        const profile = read();
        const project = profile.projects?.[root] ?? {};
        const others = (project.disabledMcpServers ?? []).filter((other) => other !== name);
        write({
          ...profile,
          projects: {
            ...profile.projects,
            [root]: { ...project, disabledMcpServers: enabled ? others : [...others, name] },
          },
        });
      },
      reconnectMcpServer: async () => undefined,
    });
    const manager = yield* makeClaudeMcpManager({
      instanceId: ProviderInstanceId.make("claude"),
      folder: root,
      profileFile,
      neutralCwd: root,
      binaryPath: "claude",
      environment: { CLAUDE_CONFIG_DIR: root },
      query: (request) => {
        if (request.only) checkedAlone.push(request.only.name);
        return input.failChecks && request.only
          ? Effect.fail(new ClaudeMcpQueryError({ detail: "Check timed out after 45 s." }))
          : Effect.promise(() => request.use(query(request.only)));
      },
      activeAccountName: Effect.succeed(null),
    });
    return { manager, root, project: { id: "p1", name: "Probe", root }, write, read, checkedAlone };
  });

  const jira = { type: "http", url: "https://jira/mcp" };
  const stateOf = (servers: ReadonlyArray<{ name: string; scope: string; state: string }>) =>
    servers.map((server) => `${server.scope} ${server.name} ${server.state}`);

  it.effect("shows a server turned off in Claude itself as off when Settings opens again", () =>
    Effect.gen(function* () {
      const { manager, project, read, write, root } = yield* setUp({
        profile: { mcpServers: { jira } },
      });
      expect(stateOf((yield* manager.check(project, null)).servers)).toEqual([
        "user jira connected",
      ]);

      write({ ...read(), projects: { [root]: { disabledMcpServers: ["jira"] } } });
      const reopened = yield* Stream.runHead(manager.subscribe(project));

      expect(stateOf(Option.getOrThrow(reopened).servers)).toEqual(["user jira disabled"]);
    }),
  );

  it.effect(
    "shows a plugin's server turned off or on in Claude itself when Settings opens again",
    () =>
      Effect.gen(function* () {
        const { manager, project, read, write, root } = yield* setUp({
          profile: {},
          plugins: ["docs"],
        });
        expect(stateOf((yield* manager.check(project, null)).servers)).toEqual([
          "plugin docs connected",
        ]);
        const reopen = Effect.map(Stream.runHead(manager.subscribe(project)), (snapshot) =>
          stateOf(Option.getOrThrow(snapshot).servers),
        );

        write({ ...read(), projects: { [root]: { disabledMcpServers: ["docs"] } } });
        expect(yield* reopen).toEqual(["plugin docs disabled"]);

        write({ ...read(), projects: { [root]: { disabledMcpServers: [] } } });
        expect(yield* reopen).toEqual(["plugin docs unknown"]);
      }),
  );

  it.effect("does not start a server that is off to check it", () =>
    Effect.gen(function* () {
      const { manager, project, checkedAlone } = yield* setUp({
        profile: { mcpServers: { jira } },
      });
      const key = (yield* manager.check(project, null)).servers[0]!.key;
      yield* manager.setEnabled(project, key, false);

      const after = yield* manager.check(project, key);

      expect(checkedAlone).toEqual([]);
      expect(stateOf(after.servers)).toEqual(["user jira disabled"]);
    }),
  );

  it.effect("shows a server turned on as unchecked, not off, when its check fails", () =>
    Effect.gen(function* () {
      const { manager, project, read, write, root } = yield* setUp({
        profile: { mcpServers: { jira } },
        failChecks: true,
      });
      write({ ...read(), projects: { [root]: { disabledMcpServers: ["jira"] } } });
      const key = (yield* manager.check(project, null)).servers[0]!.key;

      const after = yield* manager.setEnabled(project, key, true);

      expect(stateOf(after.servers)).toEqual(["user jira unknown"]);
      expect(after.servers[0]!.error).toBe("Check timed out after 45 s.");
    }),
  );

  it.effect("turns off every row of a name, as Claude does, when two scopes share it", () =>
    Effect.gen(function* () {
      const { manager, project } = yield* setUp({
        profile: { mcpServers: { jira } },
        mcpJson: { mcpServers: { jira } },
      });
      const checked = yield* manager.check(project, null);
      const projectRow = checked.servers.find((server) => server.scope === "project")!;

      const after = yield* manager.setEnabled(project, projectRow.key, false);

      expect(stateOf(after.servers)).toEqual(["user jira disabled", "project jira disabled"]);
    }),
  );

  it.effect("says why Check again failed", () =>
    Effect.gen(function* () {
      const { manager, project } = yield* setUp({
        profile: { mcpServers: { jira } },
        failChecks: true,
      });
      const key = (yield* manager.check(project, null)).servers[0]!.key;

      const error = yield* Effect.flip(manager.check(project, key));

      expect(error.detail).toBe("Couldn't check jira: Check timed out after 45 s.");
    }),
  );

  it.effect("keeps its list and says so when Claude's profile cannot be read", () =>
    Effect.gen(function* () {
      const { manager, project, root } = yield* setUp({ profile: { mcpServers: { jira } } });
      const key = (yield* manager.check(project, null)).servers[0]!.key;
      NodeFS.writeFileSync(`${root}/.claude.json`, '{"mcpServers":');

      // Each read is tried again a moment later, on the real clock.
      const error = yield* TestClock.withLive(Effect.flip(manager.check(project, key)));
      const shown = yield* TestClock.withLive(Stream.runHead(manager.subscribe(project)));

      expect(error.detail).toBe("Couldn't read .claude.json.");
      expect(Option.getOrThrow(shown)).toMatchObject({
        error: "Couldn't read .claude.json.",
        servers: [{ key, checking: false }],
      });
    }),
  );

  it.effect("reads Claude's profile again while Claude is still writing it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let emptyReads = 0;
      const midWrite = FileSystem.FileSystem.of({
        ...fileSystem,
        readFileString: (file, encoding) =>
          Effect.suspend(() =>
            file.endsWith("/.claude.json") && emptyReads-- > 0
              ? Effect.succeed("")
              : fileSystem.readFileString(file, encoding),
          ),
      });
      const { manager, project } = yield* setUp({ profile: { mcpServers: { jira } } }).pipe(
        Effect.provideService(FileSystem.FileSystem, midWrite),
      );

      emptyReads = 2;
      const checked = yield* TestClock.withLive(manager.check(project, null));

      expect(stateOf(checked.servers)).toEqual(["user jira connected"]);
    }),
  );

  it.effect("says so when no running thread could reconnect a server", () =>
    Effect.gen(function* () {
      const { manager, project, root } = yield* setUp({ profile: { mcpServers: { jira } } });
      const key = (yield* manager.check(project, null)).servers[0]!.key;
      let exit!: () => void;
      const exited = new Promise<void>((resolve) => (exit = resolve));
      trackLiveClaudeQuery(
        liveClaudeQueryKey({ CLAUDE_CONFIG_DIR: root }),
        { reconnectMcpServer: async () => Promise.reject(new Error("no such server")) },
        exited,
      );

      const error = yield* Effect.flip(manager.reconnect(project, key)).pipe(
        Effect.ensuring(Effect.sync(() => exit())),
      );

      expect(error.detail).toBe("jira did not reconnect in any running thread (1 tried).");
    }),
  );

  /**
   * A manager whose Claude CLI is a script that logs each call; an `add-json` whose config names
   * "bad" fails, one waits `addDelay` seconds first, and one writes `afterAdd` as the profile.
   */
  const withFakeCli = Effect.fn("withFakeCli")(function* (
    options: {
      readonly addDelay?: number;
      readonly afterAdd?: object;
      readonly failChecks?: boolean;
    } = {},
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-mcp-cli-" });
    const profileFile = path.join(root, ".claude.json");
    const calls = path.join(root, "calls");
    NodeFS.writeFileSync(
      profileFile,
      JSON.stringify({ mcpServers: { jira: { ...jira, oauth: { clientId: "t3" } } } }),
    );
    NodeFS.writeFileSync(
      path.join(root, ".credentials.json"),
      JSON.stringify({ mcpOAuthClientConfig: { "jira|1": { clientSecret: "old-secret" } } }),
    );
    const cli = path.join(root, "claude");
    NodeFS.writeFileSync(
      cli,
      [
        "#!/bin/sh",
        "config=$(/bin/cat)",
        'if [ "$2" = add-json ]; then',
        `  /bin/sleep ${options.addDelay ?? 0}`,
        `  echo "add-json $3 secret=\${MCP_CLIENT_SECRET:-none} $config" >> ${calls}`,
        '  case "$config" in *bad*) exit 1;; esac',
        ...(options.afterAdd
          ? [`  /bin/cp ${path.join(root, "after-add.json")} ${profileFile}`]
          : []),
        "  exit 0",
        "fi",
        `echo "$*" >> ${calls}`,
      ].join("\n"),
      { mode: 0o755 },
    );
    if (options.afterAdd)
      NodeFS.writeFileSync(path.join(root, "after-add.json"), JSON.stringify(options.afterAdd));
    const manager = yield* makeClaudeMcpManager({
      instanceId: ProviderInstanceId.make("claude"),
      folder: root,
      profileFile,
      neutralCwd: root,
      binaryPath: cli,
      environment: { CLAUDE_CONFIG_DIR: root },
      query: () =>
        options.failChecks
          ? Effect.fail(
              new ClaudeMcpQueryError({ detail: "Claude capability probe initialize failed." }),
            )
          : Effect.succeed([] as never),
      activeAccountName: Effect.succeed(null),
    });
    const called = () =>
      NodeFS.existsSync(calls) ? NodeFS.readFileSync(calls, "utf8").trim().split("\n") : [];
    return { manager, called };
  });

  it.effect(
    "puts an edited server back with its own client secret when Claude refuses the edit",
    () =>
      Effect.gen(function* () {
        const { manager, called } = yield* withFakeCli();
        const input = {
          scope: "user",
          name: "jira",
          transport: "http",
          url: "https://bad.example/mcp",
          oauth: { clientId: "t3", clientSecret: "new-secret" },
        } as const;

        yield* Effect.flip(manager.save(null, input as never, "replace"));

        expect(called().map((line) => line.split(" {")[0])).toEqual([
          "mcp remove jira --scope user",
          "add-json jira secret=new-secret",
          "add-json jira secret=old-secret",
        ]);
      }),
  );

  it.effect("finishes an edit it has started when the caller leaves", () =>
    Effect.gen(function* () {
      const { manager, called } = yield* withFakeCli({ addDelay: 1 });
      const input = { scope: "user", name: "jira", transport: "http", url: "https://jira/v2" };

      const saving = yield* Effect.forkChild(manager.save(null, input as never, "replace"));
      // The caller leaves once the old entry is gone.
      yield* Effect.promise(() => expect.poll(called).toContain("mcp remove jira --scope user"));
      yield* Fiber.interrupt(saving);

      expect(called().map((line) => line.split(" {")[0])).toEqual([
        "mcp remove jira --scope user",
        "add-json jira secret=old-secret",
      ]);
    }),
  );

  it.effect("lists a server it added even when its first check fails", () =>
    Effect.gen(function* () {
      const notes = { type: "http", url: "https://notes/mcp" };
      const { manager } = yield* withFakeCli({
        afterAdd: { mcpServers: { jira, notes } },
        failChecks: true,
      });
      const input = { scope: "user", name: "notes", transport: "http", url: notes.url };
      // Settings is open: the list was read before the server was added.
      yield* Stream.runHead(manager.subscribe(null));

      const saved = yield* manager.save(null, input as never, "add");

      expect(saved.servers.find((server) => server.name === "notes")).toMatchObject({
        state: "unknown",
        checking: false,
        error: "Claude capability probe initialize failed.",
      });
    }),
  );
});
