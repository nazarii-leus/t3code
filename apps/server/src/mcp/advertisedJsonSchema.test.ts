import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.t3_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

const advertisedOptions = (
  tool: Parameters<typeof advertisedJsonSchema>[0],
  path: ReadonlyArray<string>,
) => {
  let node: unknown = advertisedJsonSchema(tool);
  for (const key of path) {
    node =
      typeof node === "object" && node !== null && "properties" in node
        ? (node as { properties?: Record<string, unknown> }).properties?.[key]
        : undefined;
  }
  return node;
};

const optionObjectMap = {
  type: "object",
  additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
};

it("advertises target.options and modelSelection.options as an object map, not an array-or-object union", () => {
  const delegate = advertisedOptions(OrchestratorToolkit.tools.delegate_task, [
    "target",
    "options",
  ]);
  expect(delegate).toEqual({
    description:
      "Ids vary by provider; see `orchestrator_capabilities`. Given values override inherited. [] or {} clears.",
    ...optionObjectMap,
  });
  expect(delegate).not.toHaveProperty("anyOf");

  for (const tool of [
    ProjectToolkit.tools.t3_thread_launch,
    ThreadToolkit.tools.t3_thread_configure,
  ]) {
    const options = advertisedOptions(tool, ["modelSelection", "options"]);
    expect(options, tool.name).toMatchObject({ type: "object" });
    expect(options, tool.name).not.toHaveProperty("anyOf");
    expect(options, tool.name).not.toHaveProperty("items");
  }
});

it("advertises that t3_thread_launch takes a model without its provider instance", () => {
  expect(
    advertisedOptions(ProjectToolkit.tools.t3_thread_launch, ["modelSelection"]),
  ).toMatchObject({
    properties: {
      instanceId: {
        type: "string",
        description: expect.stringMatching(
          /A missing catalog can skip validation\. On an ambiguous match or older linked server, pass an explicit instance ID\./,
        ),
      },
      model: {
        type: "string",
        description: expect.stringContaining("Model ID from `orchestrator_capabilities`"),
      },
    },
    required: ["model"],
  });
});

it("describes the family tools and which threads archive and unarchive take", () => {
  const { t3_thread_family: family, create_threads: batch } = OrchestratorToolkit.tools;
  const launch = ProjectToolkit.tools.t3_thread_launch;
  const organize = ThreadToolkit.tools.t3_thread_organize;
  expect(family.description).toMatch(
    /child sessions.*forks.*delegated tasks.*provider subagents.*linked tasks/,
  );
  expect(batch.description).toContain("your child sessions with `parent:'self'`");
  expect(advertisedOptions(launch, ["parent"])).toMatchObject({
    description: expect.stringMatching(
      /destination environment.*depth limit.*Delegated tasks and provider subagents/,
    ),
  });
  expect(advertisedOptions(launch, ["workspaceStrategy"])).toMatchObject({
    description: expect.stringContaining(
      "A child session (`parent:'self'`) in your project defaults to your worktree while that is still one of the project's worktrees.",
    ),
  });
  expect(advertisedOptions(organize, ["action"])).toMatchObject({
    description: expect.stringMatching(
      /close_children` archives the thread's finished direct child threads \(nothing running, queued or waiting, no unread result or owed reply\).*archive.*finished delegated tasks and provider subagents, and its side chats with no work left.*unarchive.*still archived by that action/,
    ),
  });
});

it("describes follow-up task receipts as a feature of delegated tasks", () => {
  expect(OrchestratorToolkit.tools.t3_thread_send.description).toMatch(
    /finished (?:delegated task's thread|task you delegated).*returns? (?:its )?`taskId`/,
  );
});

it("advertises null for t3_queue beforeRunId, which moves a queued message to the end", () => {
  const schema = advertisedJsonSchema(ThreadToolkit.tools.t3_queue) as {
    properties: Record<string, unknown>;
  };
  expect(schema.properties.beforeRunId).toEqual({
    anyOf: [{ type: "string" }, { type: "null" }],
  });
});
