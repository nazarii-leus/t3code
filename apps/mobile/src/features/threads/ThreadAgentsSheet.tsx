import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import {
  deriveThreadSubagentsOverview,
  hasAnyThreadSubagents,
  subagentThreadTarget,
  threadChildrenReadTarget,
  type SubagentThreadTarget,
  type ThreadSubagentOverviewRow,
  type ThreadTurnSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type NodeId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { use, useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { AppBar } from "../../components/ui/AppBar";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SheetPane } from "../../components/ui/SheetPane";
import { AppText as Text } from "../../components/ui/AppText";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { openSettings } from "../settings/settings-navigation";
import { SubagentRow } from "./SubagentRow";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { SubagentStopButton } from "./SubagentStopButton";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { orchestrationEnvironment } from "../../state/orchestration";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { agentsFamilyEntries, showAgentsLauncher } from "./threadAgentsPresentation";

type AgentsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

type ThreadAgentsSheetProps = StaticScreenProps<AgentsTarget> & {
  readonly presentation?: "sheet" | "inspector";
};

const EMPTY_TURN_SUBAGENTS_ATOM = Atom.make<ThreadTurnSubagents | null>(null).pipe(
  Atom.withLabel("mobile-thread-turn-subagents:empty"),
);
const EMPTY_SUBAGENTS_SOURCE_ATOM = Atom.make<Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "subagents"
> | null>(null).pipe(Atom.withLabel("mobile-thread-subagents-source:empty"));
const EMPTY_DESCENDANT_SUBAGENTS_ATOM = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>(
  [],
).pipe(Atom.withLabel("mobile-thread-descendant-subagents:empty"));
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("mobile-thread-running-subagents:empty"),
);
const NO_FAMILY_MOUNT_ATOM = Atom.make(null).pipe(
  Atom.withLabel("mobile-thread-family-mount:empty"),
);

function useMountThreadFamily(target: AgentsTarget | null, scope: "badge" | "sheet"): void {
  useAtomMount(
    target === null
      ? NO_FAMILY_MOUNT_ATOM
      : threadFamilies.mountAtom(target.environmentId, target.threadId, scope),
  );
}

export function useThreadTurnSubagents(target: AgentsTarget | null): ThreadTurnSubagents | null {
  return useAtomValue(
    target === null
      ? EMPTY_TURN_SUBAGENTS_ATOM
      : environmentThreadDetails.turnSubagentsAtom(target),
  );
}

export function useThreadHasSubagents(target: AgentsTarget | null): boolean {
  const supportsPresence = useAtomValue(
    target === null
      ? NO_FAMILY_MOUNT_ATOM
      : orchestrationEnvironment.threadFamilyPresenceSupportedAtom(target.environmentId),
  );
  useMountThreadFamily(supportsPresence === false ? target : null, "badge");
  const subagentsSource = useAtomValue(
    target === null
      ? EMPTY_SUBAGENTS_SOURCE_ATOM
      : environmentThreadDetails.subagentsSourceAtom(target),
  );
  const descendantShells = useAtomValue(
    target === null
      ? EMPTY_DESCENDANT_SUBAGENTS_ATOM
      : environmentThreadShells.familyDescendantsAtom(target),
  );
  const hasRunningSubagent = useAtomValue(
    target === null
      ? EMPTY_THREAD_SHELL_ATOM
      : environmentThreadShells.quietThreadShellAtom(target),
    (shell) => (shell?.runningSubagentCount ?? 0) > 0,
  );
  const loaded =
    target !== null &&
    (hasRunningSubagent ||
      hasAnyThreadSubagents({
        currentThreadId: target.threadId,
        projection: subagentsSource,
        shells: descendantShells,
      }));
  // Archived children are not loaded here, so a thread with no other child asks the family read.
  const familyRead = useEnvironmentQuery(
    target === null || loaded ? null : orchestrationEnvironment.threadFamilyLauncher(target),
  );
  return showAgentsLauncher(loaded, familyRead);
}

export function ThreadAgentsSheet(props: ThreadAgentsSheetProps) {
  const target = props.route.params;
  const isInspector = props.presentation === "inspector";
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const closeInspectorSheet = use(InspectorSheetContext);
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const messages = useMessages();

  useMountThreadFamily(target, "sheet");

  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(target));
  const descendantShells = useAtomValue(environmentThreadShells.familyDescendantsAtom(target));
  const shellFamily = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(target.environmentId, target.threadId)),
  );
  const childrenRead = useEnvironmentQuery(
    orchestrationEnvironment.threadChildren(threadChildrenReadTarget(target)),
  );
  const {
    children,
    failed: childrenFailed,
    loading,
    hasArchived,
    unsupported,
  } = agentsFamilyEntries(childrenRead);
  const familyFailed = childrenFailed || shellFamily === "failed";
  const retryFamily = () => {
    if (childrenFailed) childrenRead.refresh();
    if (shellFamily === "failed") {
      threadFamilies.refresh(appAtomRegistry, target.environmentId, target.threadId);
    }
  };
  const [showArchived, setShowArchived] = useState(false);
  const hiddenTasks = showArchived
    ? (children?.filter((entry) => entry.dismissed === true) ?? [])
    : [];
  const { environmentId, threadId } = target;
  const supportsClose = useAtomValue(
    orchestrationEnvironment.closeFinishedChildrenSupportedAtom(environmentId),
  );
  const canClose = useAtomValue(
    orchestrationEnvironment.closeFinishedChildren.permissionAtom(environmentId),
  );
  const canUnhide = useAtomValue(
    orchestrationEnvironment.unhideChildTask.permissionAtom(environmentId),
  );
  const closable = useEnvironmentQuery(
    supportsClose && canClose
      ? orchestrationEnvironment.closableChildrenCount({ environmentId, input: { threadId } })
      : null,
  );
  const closeChildren = useAtomCommand(orchestrationEnvironment.closeFinishedChildren);
  const unhideTask = useAtomCommand(orchestrationEnvironment.unhideChildTask);
  const [changingFamily, setChangingFamily] = useState(false);
  const changeFamily = async (task?: { parentThreadId: ThreadId; taskId: NodeId }) => {
    if (changingFamily) return;
    setChangingFamily(true);
    const change = async () => {
      if (task === undefined) {
        const result = await closeChildren({ environmentId, input: { threadId } });
        if (
          result._tag === "Failure" ||
          result.value.children.every((child) => child.status === "skipped")
        ) {
          Alert.alert(gt`Could not close finished children.`);
        }
      } else {
        const result = await unhideTask({
          environmentId,
          input: { threadId: task.parentThreadId, taskId: task.taskId },
        });
        if (result._tag === "Failure") Alert.alert(gt`Could not unhide task.`);
      }
    };
    await change().finally(() => {
      childrenRead.refresh();
      closable.refresh();
      setChangingFamily(false);
    });
  };
  const count = closable.data?.count ?? 0;
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: target.threadId,
    projection: subagentsSource,
    shells: descendantShells,
    children: children ?? undefined,
    includeArchived: showArchived,
    resolve: messages,
  });
  const reach = useLinkedThreadReach(target.environmentId, [
    ...overview.rows,
    ...[...overview.workflowMemberDescendants.values()].flat(),
  ]);
  const hasLiveAgent = overview.liveCount > 0;
  const loadingFamily = loading || (overview.rows.length === 0 && shellFamily === "pending");

  const openChildThread = (child: SubagentThreadTarget, title: string | null = null) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      if (closeInspectorSheet !== null) {
        closeInspectorSheet(() =>
          openLinkedRead(child, child.linked!, title, {
            source: target,
            replace: false,
            fromAgents: true,
          }),
        );
        return;
      }
      openLinkedRead(child, child.linked, title, {
        source: target,
        replace: !isInspector,
        fromAgents: true,
      });
      return;
    }
    if (
      closeInspectorSheet === null &&
      openInspector(target, {
        type: "thread",
        environmentId: child.environmentId,
        threadId: child.threadId,
        fromAgents: true,
      })
    ) {
      return;
    }
    if (closeInspectorSheet !== null) {
      closeInspectorSheet(() =>
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: child.environmentId,
            threadId: child.threadId,
          }),
        ),
      );
      return;
    }
    // Replace a standalone leaf sheet so the child enters the stack cleanly; push if an inspector fell back mid-resize.
    navigation.dispatch(
      (isInspector ? StackActions.push : StackActions.replace)("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };

  const openArchive = () => {
    const open = () => openSettings(navigation, "SettingsArchive");
    if (closeInspectorSheet === null) open();
    else closeInspectorSheet(open);
  };

  const renderOverviewRow = (row: ThreadSubagentOverviewRow) => (
    <View
      key={row.key}
      className="border-b border-border"
      style={row.depth > 0 ? { paddingLeft: Math.min(row.depth, 4) * 16 } : undefined}
    >
      <AgentRow
        row={row}
        environmentId={target.environmentId}
        reach={reach}
        tickSeconds={hasLiveAgent}
        onOpen={openChildThread}
        onOpenArchive={openArchive}
      />
    </View>
  );

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {count > 0 ? (
        <Button
          label={gt`Close finished children (${{ count }})`}
          size="compact"
          tone="secondary"
          disabled={changingFamily}
          onPress={() => void changeFamily()}
        />
      ) : null}
      {hasArchived ? (
        <ListToggleRow
          label={gt`Show archived`}
          value={showArchived}
          onValueChange={setShowArchived}
        />
      ) : null}
      {familyFailed || loadingFamily || unsupported ? (
        <View className="items-center gap-2 pt-6">
          <Text className="text-center text-sm text-foreground-muted">
            {familyFailed ? (
              overview.rows.length === 0 ? (
                <T>Could not load family entries.</T>
              ) : (
                <T>Some family entries could not be loaded.</T>
              )
            ) : unsupported ? (
              messages(msg("This host does not support the full family list."))
            ) : (
              <T>Loading…</T>
            )}
          </Text>
          {familyFailed ? (
            <Button label={gt`Retry`} size="compact" tone="secondary" onPress={retryFamily} />
          ) : null}
        </View>
      ) : null}
      {hiddenTasks.map(({ taskId, title, parentThreadId }) => (
        <View key={taskId} className="min-h-12 flex-row items-center justify-between gap-2">
          <Text className="min-w-0 flex-1 text-sm" numberOfLines={1}>
            {title}
          </Text>
          {taskId !== null && canUnhide === true ? (
            <Button
              label={gt`Unhide task`}
              size="compact"
              tone="text"
              disabled={changingFamily}
              onPress={() => void changeFamily({ taskId, parentThreadId })}
            />
          ) : null}
        </View>
      ))}
      {overview.rows.length === 0 ? (
        !familyFailed && !loadingFamily && !unsupported && hiddenTasks.length === 0 ? (
          <Text className="pt-6 text-center text-sm text-foreground-muted">
            <T>No entries shown</T>
          </Text>
        ) : null
      ) : (
        overview.rows.map((row) =>
          row.workflowGroup !== null && row.subagent !== null ? (
            <ThreadWorkflowGroup
              key={row.key}
              environmentId={target.environmentId}
              subagent={row.rawSubagent ?? row.subagent}
              group={row.workflowGroup}
              memberDescendants={overview.workflowMemberDescendants}
              renderDescendant={(descendant) => (
                <View
                  key={descendant.key}
                  className="border-t border-border-subtle px-4"
                  style={{ paddingLeft: 16 + Math.min(descendant.depth, 4) * 14 }}
                >
                  <AgentRow
                    row={descendant}
                    environmentId={target.environmentId}
                    reach={reach}
                    tickSeconds={hasLiveAgent}
                    onOpen={openChildThread}
                    onOpenArchive={openArchive}
                  />
                </View>
              )}
              onOpen={(threadId) =>
                openChildThread({ environmentId: target.environmentId, threadId })
              }
            />
          ) : (
            renderOverviewRow(row)
          ),
        )
      )}
    </ScrollView>
  );

  if (isInspector) {
    return (
      <SheetPane surface="screen">
        <AppBar title={gt`Agents`} />
        <ScreenContent insetHorizontal>{content}</ScreenContent>
      </SheetPane>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Agents`} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function AgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly row: ThreadSubagentOverviewRow;
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
  readonly tickSeconds: boolean;
  readonly onOpen: (child: SubagentThreadTarget, title: string | null) => void;
  readonly onOpenArchive: () => void;
}) {
  const { row, reach } = props;
  const gt = useGT();
  const displaySubagent =
    row.subagent ??
    (row.childShell !== null
      ? {
          threadId: row.parentThreadId,
          childThreadId: row.childThreadId,
          model: row.childShell.modelSelection.model,
          modelSelection: row.childShell.modelSelection,
          providerInstanceId: row.childShell.providerInstanceId,
          title: row.childShell.title || null,
          prompt: "",
          status: row.status,
          result: null,
        }
      : row.entry !== null
        ? {
            threadId: row.parentThreadId,
            childThreadId: row.childThreadId,
            model: null,
            title: row.entry.title || null,
            prompt: "",
            status: row.status,
            result: null,
            ...(row.remoteChild === undefined ? {} : { remoteChild: row.remoteChild }),
          }
        : null);
  if (displaySubagent === null) return null;

  const archived = row.childShell === null && row.entry?.archived === true;
  const target = archived
    ? null
    : subagentThreadTarget(row, props.environmentId, reach.ownConnection, reach.isLinked);

  const rowView = (
    <View className="flex-row items-stretch py-3.5">
      {row.depth > 0 ? <View className="mr-3 w-px bg-border" /> : null}
      <View className="min-w-0 flex-1">
        <SubagentRow
          environmentId={props.environmentId}
          subagent={displaySubagent}
          canOpenRemote={target !== null}
          elapsed={
            <>
              {archived ? (
                <Text className="shrink-0 text-xs text-foreground-muted">
                  <T>Archived</T>
                </Text>
              ) : null}
              <AgentElapsed row={row} tickSeconds={props.tickSeconds} />
            </>
          }
        />
      </View>
    </View>
  );

  const content = archived ? (
    <View className="min-w-0 flex-1">{rowView}</View>
  ) : target === null ? (
    <View
      accessible
      className="min-w-0 flex-1"
      accessibilityHint={gt`Provider-managed agent. Its work appears in the transcript.`}
    >
      {rowView}
    </View>
  ) : (
    <Pressable
      accessibilityRole="link"
      accessibilityHint={
        target.linked === undefined
          ? gt`Opens this agent's thread`
          : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
      }
      onPress={() => props.onOpen(target, displaySubagent.title)}
      className="min-w-0 flex-1 active:opacity-70"
    >
      {rowView}
    </Pressable>
  );

  return (
    <View className="flex-row items-center">
      {content}
      {archived ? (
        <Pressable accessibilityRole="link" onPress={props.onOpenArchive} className="p-2">
          <Text className="text-sm text-accent">
            <T>View in Archive</T>
          </Text>
        </Pressable>
      ) : (
        <SubagentStopButton
          environmentId={props.environmentId}
          subagent={row.rawSubagent ?? row.subagent}
          childThreadId={row.childThreadId}
          childShell={row.childShell}
          active={row.active}
          stopTarget={row.stopTarget}
        />
      )}
    </View>
  );
}

function AgentElapsed(props: {
  readonly row: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">;
  readonly tickSeconds: boolean;
}) {
  const elapsed = useSubagentElapsed(props.row, props.tickSeconds);
  return elapsed === null ? null : (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  );
}

function useSubagentElapsed(
  timing: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">,
  tickSeconds: boolean,
): string | null {
  const running = isOrchestrationV2WorkActive(timing.status);
  const nowMs = useVisibleSecondClock(tickSeconds && running);
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: timing.status,
      startedAt: timing.startedAt === null ? null : DateTime.formatIso(timing.startedAt),
      completedAt: timing.completedAt === null ? null : DateTime.formatIso(timing.completedAt),
    },
    nowMs,
  );
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, messages);
}
