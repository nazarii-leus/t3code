import {
  isLeadingMessageCommand,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const agentCommandRefusal = (text: string | undefined) =>
  text !== undefined && isLeadingMessageCommand(text)
    ? "An agent message cannot begin with a command or skill."
    : undefined;

export const childRestartRefusal =
  "A child session cannot restart its parent's turn or request fresh context for its parent.";

export const AgentQueueActor = Context.Reference<
  | {
      readonly threadId?: ThreadId;
      readonly linkedSender?: { readonly threadId: ThreadId; readonly environmentId: string };
    }
  | undefined
>("t3/orchestration-v2/AgentQueueActor", { defaultValue: () => undefined });

export const nextAgentHop = (
  message: Pick<OrchestrationV2ConversationMessage, "agentHop"> | undefined,
) => (message?.agentHop ?? 0) + 1;

export const nextAgentHopForRun = <E>(
  read: (
    threadId: ThreadId,
    ids: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>, E>,
  threadId: ThreadId,
  run: Pick<OrchestrationV2Run, "userMessageId">,
) =>
  read(threadId, [run.userMessageId]).pipe(
    Effect.map((messages) => nextAgentHop(messages.get(run.userMessageId))),
  );
