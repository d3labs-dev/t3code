import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type BotWorkItem,
  type OwnedBotWorkItem,
  type ScopedBotEntry,
  botKey,
  botWorkToday,
  codingThreadWork,
  isActiveWork,
  peerTaskWork,
  splitBotWork,
  workExceptionLabel,
} from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Fragment, useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { CollapsibleListSection, ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { useRunningCodingThreadKeys } from "../../state/botActivity";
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
  const running = useRunningCodingThreadKeys();
  const [finishedOpen, setFinishedOpen] = useState(false);
  const work = splitBotWork([
    ...codingThreadWork(
      index.codingThreadsByBotKey.get(botKey(environmentId, bot.id)) ?? [],
      running,
    ),
    ...peerTaskWork(index.bots, entry, tasks.data?.tasks ?? []),
  ]);
  if (work.active.length + work.finished.length === 0) {
    return <Text className="px-4 text-sm text-foreground-muted">{gt`No work yet.`}</Text>;
  }
  return (
    <View className="gap-5">
      {work.active.length === 0 ? null : (
        <ListSection title={`${gt`Active`} · ${work.active.length}`}>
          <WorkRows items={work.active} onOpen={onOpen} />
        </ListSection>
      )}
      {work.finished.length === 0 ? null : (
        <CollapsibleListSection
          title={gt`Finished`}
          count={work.finished.length}
          expanded={finishedOpen}
          onToggle={() => setFinishedOpen(!finishedOpen)}
        >
          <WorkRows items={work.finished} onOpen={onOpen} />
        </CollapsibleListSection>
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
  const running = useRunningCodingThreadKeys();
  const nowMs = useNowMinuteMs();
  const [finishedOpen, setFinishedOpen] = useState(false);
  const work = botWorkToday(index, entry.environmentId, tasks.data?.tasks ?? [], running, nowMs);
  if (work.busy.length === 0 && work.finishedToday.length === 0) {
    return <Text className="px-4 text-sm text-foreground-muted">{gt`No work today.`}</Text>;
  }
  return (
    <View className="gap-5">
      {work.busy.length === 0 ? null : (
        <ListSection>
          {work.busy.map(({ entry: worker, active }, groupIndex) => (
            <Fragment key={worker.bot.id}>
              <Pressable
                accessibilityRole="button"
                onPress={() => onOpen(worker.environmentId, worker.bot.threadId)}
                className={cn(
                  "h-11 flex-row items-center gap-2.5 px-4 active:opacity-75",
                  groupIndex > 0 && "border-t border-border-subtle",
                )}
              >
                <BotAvatar
                  icon={worker.bot.icon}
                  color={worker.bot.color}
                  owner={worker}
                  size="xs"
                />
                <Text className="flex-1 font-t3-medium text-sm text-foreground" numberOfLines={1}>
                  {worker.bot.name}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {gt`${{ count: active.length }} active`}
                </Text>
                <SymbolView
                  name="chevron.right"
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
              <WorkRows items={active} onOpen={onOpen} />
            </Fragment>
          ))}
        </ListSection>
      )}
      {work.finishedToday.length === 0 ? null : (
        <CollapsibleListSection
          title={gt`Finished today`}
          count={work.finishedToday.length}
          expanded={finishedOpen}
          onToggle={() => setFinishedOpen(!finishedOpen)}
        >
          <WorkRows items={work.finishedToday} onOpen={onOpen} />
        </CollapsibleListSection>
      )}
    </View>
  );
}

function WorkRows(props: {
  readonly items: ReadonlyArray<BotWorkItem | OwnedBotWorkItem>;
  readonly onOpen: OpenThread;
}) {
  return props.items.map((item) => <WorkRow key={item.key} item={item} onOpen={props.onOpen} />);
}

function WorkRow({
  item,
  onOpen,
}: {
  readonly item: BotWorkItem | OwnedBotWorkItem;
  readonly onOpen: OpenThread;
}) {
  const gt = useGT();
  const m = useMessages();
  const { threadId } = item;
  const shell = useQuietThreadShell(
    item.kind === "thread" && threadId !== null
      ? scopeThreadRef(item.environmentId, threadId)
      : null,
  );
  const lead = item.lead ?? (item.kind === "peer" ? gt`Another Bot` : null);
  const label =
    item.kind === "thread"
      ? (shell?.title ?? gt`Thread not loaded`)
      : [lead, item.title].filter(Boolean).join(" · ");
  const active = isActiveWork(item);
  const merged =
    !active &&
    (shell?.pullRequests.some((pullRequest) => pullRequest.snapshot?.state === "merged") ?? false);
  const exception = workExceptionLabel(item);
  return (
    <Pressable
      accessibilityRole="button"
      disabled={threadId === null}
      onPress={() => threadId !== null && onOpen(item.environmentId, threadId)}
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
      {"owner" in item ? (
        <BotAvatar
          icon={item.owner.bot.icon}
          color={item.owner.bot.color}
          owner={item.owner}
          size="xs"
        />
      ) : null}
      <Text
        className={cn("flex-1 text-sm", active ? "text-foreground" : "text-foreground-muted")}
        numberOfLines={1}
      >
        {label}
      </Text>
      {exception === null ? null : (
        <Text className="text-xs text-warning-foreground">{m(exception)}</Text>
      )}
      <Text className="text-xs text-foreground-muted">
        <RelativeTime timestamp={item.at} />
      </Text>
    </Pressable>
  );
}
