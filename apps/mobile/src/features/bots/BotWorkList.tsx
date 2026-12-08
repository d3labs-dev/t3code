import { botHandoffPreviewLine } from "@t3tools/client-runtime/bot-handoff-message";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  BOT_TASK_STATUS_LABEL,
  type BotWorkItem,
  type ScopedBotEntry,
  botKey,
  botWorkToday,
  codingThreadWork,
  isActiveWork,
  peerTaskWork,
  splitBotWork,
} from "@t3tools/client-runtime/state/bots";
import type { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Fragment } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { useBotTasks, useBotsIndex } from "../../state/bots";
import { useQuietThreadShell } from "../../state/entities";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { BotAvatar } from "./BotAvatar";

type OpenThread = (environmentId: EnvironmentId, threadId: ThreadId) => void;

export function BotWorkList(props: {
  readonly entry: ScopedBotEntry;
  readonly onOpen: OpenThread;
}) {
  return props.entry.bot.isPrimary ? <EveryBotWork {...props} /> : <OwnWork {...props} />;
}

function OwnWork({
  entry,
  onOpen,
}: {
  readonly entry: ScopedBotEntry;
  readonly onOpen: OpenThread;
}) {
  const gt = useGT();
  const { environmentId, bot } = entry;
  const index = useBotsIndex();
  const tasks = useBotTasks(environmentId, bot.id);
  const work = splitBotWork([
    ...codingThreadWork(index.codingThreadsByBotKey.get(botKey(environmentId, bot.id)) ?? []),
    ...peerTaskWork(environmentId, tasks.data?.tasks ?? []),
  ]);
  if (work.active.length + work.finished.length === 0) {
    return <Text className="px-4 text-sm text-foreground-muted">{gt`No work yet.`}</Text>;
  }
  return (
    <View className="gap-5">
      {[
        { label: gt`Active`, items: work.active },
        { label: gt`Finished`, items: work.finished },
      ].map(({ label, items }) =>
        items.length === 0 ? null : (
          <ListSection key={label} title={`${label} · ${items.length}`}>
            <WorkRows items={items} ownerId={bot.id} onOpen={onOpen} />
          </ListSection>
        ),
      )}
    </View>
  );
}

function EveryBotWork({
  entry,
  onOpen,
}: {
  readonly entry: ScopedBotEntry;
  readonly onOpen: OpenThread;
}) {
  const gt = useGT();
  const index = useBotsIndex();
  const tasks = useBotTasks(entry.environmentId);
  const nowMs = useNowMinuteMs();
  const groups = botWorkToday(index, entry.environmentId, tasks.data?.tasks ?? [], nowMs);
  if (groups.length === 0) {
    return <Text className="px-4 text-sm text-foreground-muted">{gt`No work today.`}</Text>;
  }
  return (
    <ListSection>
      {groups.map(({ entry: worker, active, doneToday }, groupIndex) => (
        <Fragment key={worker.bot.id}>
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpen(worker.environmentId, worker.bot.threadId)}
            className={cn(
              "h-11 flex-row items-center gap-2.5 px-4 active:opacity-75",
              groupIndex > 0 && "border-t border-border-subtle",
            )}
          >
            <BotAvatar icon={worker.bot.icon} color={worker.bot.color} owner={worker} size="xs" />
            <Text className="flex-1 font-t3-medium text-sm text-foreground" numberOfLines={1}>
              {worker.bot.name}
            </Text>
            {active.length > 0 ? (
              <View className="flex-row items-center gap-1">
                <View className="size-1.5 rounded-full bg-primary" />
                <Text className="text-xs text-primary-text">{active.length}</Text>
              </View>
            ) : null}
            {doneToday > 0 ? (
              <Text className="text-xs text-foreground-muted">{gt`${{ count: doneToday }} done`}</Text>
            ) : null}
            <SymbolView
              name="chevron.right"
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
          <WorkRows items={active} ownerId={worker.bot.id} onOpen={onOpen} />
        </Fragment>
      ))}
    </ListSection>
  );
}

function WorkRows(props: {
  readonly items: ReadonlyArray<BotWorkItem>;
  readonly ownerId: BotId;
  readonly onOpen: OpenThread;
}) {
  return props.items.map((item) => (
    <WorkRow key={item.key} item={item} ownerId={props.ownerId} onOpen={props.onOpen} />
  ));
}

function WorkRow(props: {
  readonly item: BotWorkItem;
  readonly ownerId: BotId;
  readonly onOpen: OpenThread;
}) {
  const gt = useGT();
  const m = useMessages();
  const index = useBotsIndex();
  const { item } = props;
  const shell = useQuietThreadShell(
    item.kind === "thread" ? scopeThreadRef(item.environmentId, item.threadId) : null,
  );
  const peerId =
    item.kind !== "peer"
      ? null
      : item.task.requesterBotId === props.ownerId
        ? item.task.targetBotId
        : item.task.requesterBotId;
  const peer = index.bots.find(
    (candidate) => candidate.environmentId === item.environmentId && candidate.bot.id === peerId,
  )?.bot;
  const [label, threadId] =
    item.kind === "peer"
      ? [
          `${peer?.name ?? gt`Another Bot`} · ${botHandoffPreviewLine(item.task.brief)}`,
          peerId === item.task.targetBotId ? item.task.targetThreadId : (peer?.threadId ?? null),
        ]
      : item.kind === "thread"
        ? [shell?.title ?? gt`Thread not loaded`, item.threadId]
        : [item.subagent.title ?? item.subagent.prompt, item.threadId];
  const active = isActiveWork(item);
  const merged =
    !active &&
    (shell?.pullRequests.some((pullRequest) => pullRequest.snapshot?.state === "merged") ?? false);
  const exception =
    item.status === "blocked" || item.status === "cancelled"
      ? m(BOT_TASK_STATUS_LABEL[item.kind === "peer" ? "bot" : "thread"][item.status])
      : null;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={threadId === null}
      onPress={() => threadId !== null && props.onOpen(item.environmentId, threadId)}
      className="h-11 flex-row items-center gap-2.5 px-4 active:opacity-75"
    >
      {merged ? (
        <SymbolView
          name={PullRequestGlyph.merged}
          size={14}
          tintColorClassName="accent-primary-text"
        />
      ) : (
        <View className="size-3.5 items-center justify-center">
          <View
            className={cn("size-2 rounded-full", active ? "bg-primary" : "bg-foreground-muted/40")}
          />
        </View>
      )}
      <Text
        className={cn("flex-1 text-sm", active ? "text-foreground" : "text-foreground-muted")}
        numberOfLines={1}
      >
        {label}
      </Text>
      {exception === null ? null : (
        <Text className="text-xs text-warning-foreground">{exception}</Text>
      )}
      <Text className="text-xs text-foreground-muted">
        <RelativeTime timestamp={item.at} />
      </Text>
    </Pressable>
  );
}
