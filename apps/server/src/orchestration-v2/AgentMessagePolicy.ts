import { isLeadingMessageCommand, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";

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
