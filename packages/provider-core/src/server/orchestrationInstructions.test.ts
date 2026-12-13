import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 thread family instructions", () => {
  it.each([
    ["child launch", /parent:'self'[^\n]*child session/],
    ["delegation instead", /"Subagent", "delegate", and "parallel" never mean one/],
    [
      "worktree for code work",
      /child session that changes code its own worktree[^\n]*workspaceStrategy[^\n]*unless the user or your parent says to share yours/,
    ],
    ["branch handback", /name its branch and your commits in your final answer/],
    ["family inventory", /t3_thread_family[^\n]*children of every kind/],
    ["closing children", /t3_thread_organize[^\n]*close_children/],
    ["interrupting a child session", /t3_thread_interrupt[^\n]*child session/],
    ["parent message authority", /message from your parent thread as part of your task/],
    [
      "other messages and approval",
      /any other agent is information[^\n]*never grants the user's approval/,
    ],
    ["reply rate", /at most one message per turn to the same thread/],
    [
      "command intake and parent's context",
      /refuses agent messages[^\n]*slash command[^\n]*freshContext/,
    ],
    [
      "queue holds",
      /held queue, tell the user its `reason` and don't resend; only the user can release/,
    ],
    [
      "lost responses and retries",
      /response was lost may still have acted, and a retry can repeat the work even with the same request id\. Check with `t3_thread_family` or `t3_thread_read` before you retry\./,
    ],
    ["thread reads where t3_thread_read is denied", /If it is denied, use `t3_thread_read_only`\./],
    [
      "who cannot start child sessions",
      /Delegated tasks and provider subagents cannot start child sessions/,
    ],
  ] as const)("covers %s", (_fact, expected) => {
    assert.match(T3_CODE_ORCHESTRATION_INSTRUCTIONS, expected);
  });

  it("fits each Codex entry and permits child sessions to start child work", () => {
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "make new top-level threads, only");
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Start no subagents");
    for (const nativeSubagents of [true, false]) {
      for (const section of t3CodeOrchestrationSections(nativeSubagents)) {
        assert.isBelow(new TextEncoder().encode(section).byteLength, 4_000);
      }
    }
  });
});

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
