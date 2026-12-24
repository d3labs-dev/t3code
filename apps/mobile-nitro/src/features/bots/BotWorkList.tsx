import { useAtomValue } from "@effect/atom-react";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import {
  type BotWorkItem,
  botKey,
  botWorkToday,
  codingThreadWork,
  isActiveWork,
  type OwnedBotWorkItem,
  peerTaskWork,
  type ScopedBotEntry,
  splitBotWork,
  workExceptionLabel,
} from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SETTINGS_SECTION_GAP } from "../settings/controls.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { runningCodingThreadKeysAtom } from "./botActivity.ts";
import { BotAvatar } from "./BotAvatar.tsx";

type OpenThread = (environmentId: EnvironmentId, threadId: ThreadId) => void;

const NO_THREAD = Atom.make(null);

/** The primary Bot's list covers every Bot of its environment today, any other's only its own. */
export function BotWorkList(props: {
  readonly entry: ScopedBotEntry;
  readonly onOpen: OpenThread;
}) {
  const m = useMessages();
  const { entry, onOpen } = props;
  const { environmentId, bot } = entry;
  const index = useAtomValue(botsEnvironment.indexAtom);
  const running = useAtomValue(runningCodingThreadKeysAtom);
  const nowMs = useNowMinuteMs();
  const tasks = AsyncResult.getOrElse(
    useAtomValue(
      botsEnvironment.botTasks({
        environmentId,
        input: bot.isPrimary ? {} : { botId: bot.id },
      }),
    ),
    () => null,
  )?.tasks;
  if (bot.isPrimary) {
    const work = botWorkToday(index, environmentId, tasks ?? [], running, nowMs);
    if (work.busy.length + work.held.length + work.finishedToday.length === 0) {
      return <Note>{m(msg("No work today."))}</Note>;
    }
    return (
      <View layout={{ gap: SETTINGS_SECTION_GAP }}>
        {work.busy.map(({ entry: worker, active }) => (
          <GroupedSection key={worker.bot.id}>
            <GroupedRow
              title={worker.bot.name}
              detail={m(msg`${{ count: active.length }} active`)}
              accessory={
                <BotAvatar environmentId={worker.environmentId} bot={worker.bot} size={24} />
              }
              chevron
              onPress={() => onOpen(worker.environmentId, worker.bot.threadId)}
            />
            <WorkRows items={active} nowMs={nowMs} onOpen={onOpen} />
          </GroupedSection>
        ))}
        <OpenWork title={m(msg("On hold"))} items={work.held} nowMs={nowMs} onOpen={onOpen} />
        <FinishedWork
          title={m(msg("Finished today"))}
          items={work.finishedToday}
          nowMs={nowMs}
          onOpen={onOpen}
        />
      </View>
    );
  }
  const work = splitBotWork([
    ...codingThreadWork(
      index.codingThreadsByBotKey.get(botKey(environmentId, bot.id)) ?? [],
      running,
    ),
    ...peerTaskWork(index.bots, entry, tasks ?? []),
  ]);
  if (work.active.length + work.held.length + work.finished.length === 0) {
    return <Note>{m(msg("No work yet."))}</Note>;
  }
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <OpenWork title={m(msg("Active"))} items={work.active} nowMs={nowMs} onOpen={onOpen} />
      <OpenWork title={m(msg("On hold"))} items={work.held} nowMs={nowMs} onOpen={onOpen} />
      <FinishedWork
        title={m(msg("Finished"))}
        items={work.finished}
        nowMs={nowMs}
        onOpen={onOpen}
      />
    </View>
  );
}

interface WorkRowsProps {
  readonly items: ReadonlyArray<BotWorkItem | OwnedBotWorkItem>;
  readonly nowMs: number;
  readonly onOpen: OpenThread;
}

function OpenWork({ title, ...rows }: WorkRowsProps & { readonly title: string }) {
  if (rows.items.length === 0) return null;
  return (
    <GroupedSection title={`${title} · ${rows.items.length}`}>
      <WorkRows {...rows} />
    </GroupedSection>
  );
}

function FinishedWork(props: WorkRowsProps & { readonly title: string }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  if (props.items.length === 0) return null;
  return (
    <GroupedSection>
      <GroupedRow
        title={props.title}
        detail={String(props.items.length)}
        accessory={
          <Icon name={open ? "chevron.down" : "chevron.right"} size={14} color={theme.chevron} />
        }
        onPress={() => setOpen(!open)}
      />
      {open ? <WorkRows {...props} /> : null}
    </GroupedSection>
  );
}

function WorkRows(props: WorkRowsProps) {
  return props.items.map((item) => <WorkRow key={item.key} {...props} item={item} />);
}

function WorkRow(
  props: Omit<WorkRowsProps, "items"> & { readonly item: WorkRowsProps["items"][number] },
) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const { environmentId, threadId } = item;
  const shell = useAtomValue(
    item.kind === "thread" && threadId !== null
      ? environmentThreadShells.quietThreadShellAtom({ environmentId, threadId })
      : NO_THREAD,
  );
  const lead = item.lead ?? (item.kind === "peer" ? m(msg("Another Bot")) : null);
  const label =
    item.kind === "thread"
      ? (shell?.title ?? m(msg("Thread not loaded")))
      : [lead, item.title].filter(Boolean).join(" · ");
  const active = isActiveWork(item);
  const merged =
    !active && shell?.pullRequests.some(({ snapshot }) => snapshot?.state === "merged") === true;
  const exception = workExceptionLabel(item);
  const [icon, color] = merged
    ? (["arrow.triangle.merge", theme.merged] as const)
    : item.status === "held"
      ? (["pause", theme.iconMuted] as const)
      : active
        ? (["clock", theme.primaryText] as const)
        : exception === null
          ? (["checkmark.circle", theme.iconMuted] as const)
          : (["exclamationmark.triangle", theme.warningForeground] as const);
  const owner = "owner" in item ? item.owner : null;
  return (
    <GroupedRow
      icon={icon}
      iconColor={color}
      title={label}
      {...(active ? {} : { tint: theme.muted })}
      detail={[
        ...(exception === null ? [] : [m(exception)]),
        formatCompactRelativeTime(item.at, m, props.nowMs),
      ].join(" · ")}
      accessory={
        owner === null ? undefined : (
          <BotAvatar environmentId={owner.environmentId} bot={owner.bot} size={20} />
        )
      }
      disabled={threadId === null}
      onPress={() => {
        if (threadId !== null) props.onOpen(environmentId, threadId);
      }}
    />
  );
}
