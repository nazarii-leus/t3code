import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { ClaudeMcpQuery } from "../ClaudeProvider.ts";
import { makeClaudeMcpManager, redactMcpTarget } from "./ClaudeMcpManager.ts";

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
      // Claude keeps where a server is off to itself; T3 learns it only from Claude's answer.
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
});
