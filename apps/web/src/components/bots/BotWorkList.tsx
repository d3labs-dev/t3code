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
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, ListChecksIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { cn } from "../../lib/utils";
import { useRunningCodingThreadKeys } from "../../state/botActivity";
import { useBotTasks, useBotsIndex } from "../../state/bots";
import { useQuietThreadShell } from "../../state/entities";
import { ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { ThreadDetailsDisclosure } from "../chat/ThreadDetailsDisclosure";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import { BotAvatar } from "./BotAvatar";
import { useOpenThreadInMode } from "./botActions";

const ROW_CLASS =
  "flex h-8.5 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-studio hover:bg-black/[0.035] dark:hover:bg-white/[0.06] pointer-coarse:h-11";

const WORK_HEADING_CLASS =
  "px-2 pt-2.5 pb-1 text-2xs font-normal tracking-wide text-muted-foreground uppercase";

export function BotWorkSection({ entry }: { readonly entry: ScopedBotEntry }) {
  return entry.bot.isPrimary ? <EveryBotWork entry={entry} /> : <OwnWork entry={entry} />;
}

function WorkDisclosure(props: { readonly count: number; readonly children: ReactNode }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  return (
    <ThreadDetailsSection headingId="bot-details-work-heading" title={gt`Work`} showHeading={false}>
      <ThreadDetailsDisclosure
        icon={ListChecksIcon}
        label={gt`Work`}
        count={props.count}
        control={{ expanded, onExpandedChange: setExpanded }}
      >
        <div className="px-0.5 pb-1">{props.children}</div>
      </ThreadDetailsDisclosure>
    </ThreadDetailsSection>
  );
}

function OwnWork({ entry }: { readonly entry: ScopedBotEntry }) {
  const gt = useGT();
  const { environmentId, bot } = entry;
  const index = useBotsIndex();
  const tasks = useBotTasks(environmentId, bot.id);
  const running = useRunningCodingThreadKeys();
  const work = splitBotWork([
    ...codingThreadWork(
      index.codingThreadsByBotKey.get(botKey(environmentId, bot.id)) ?? [],
      running,
    ),
    ...peerTaskWork(index.bots, entry, tasks.data?.tasks ?? []),
  ]);
  const count = work.active.length + work.held.length + work.finished.length;
  if (count === 0) return null;
  return (
    <WorkDisclosure count={count}>
      <OpenWork title={gt`Active`} items={work.active} />
      <OpenWork title={gt`On hold`} items={work.held} />
      <FinishedWork title={gt`Finished`} items={work.finished} />
    </WorkDisclosure>
  );
}

interface WorkGroupProps {
  readonly title: string;
  readonly items: ReadonlyArray<BotWorkItem | OwnedBotWorkItem>;
}

function OpenWork({ title, items }: WorkGroupProps) {
  if (items.length === 0) return null;
  return (
    <section aria-label={title}>
      <h4 className={WORK_HEADING_CLASS}>
        {title} · {items.length}
      </h4>
      <WorkRows items={items} />
    </section>
  );
}

function FinishedWork({ title, items }: WorkGroupProps) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  return (
    <section aria-label={title}>
      <h4 className={WORK_HEADING_CLASS}>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center gap-1 uppercase pointer-coarse:py-2"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {title} · {items.length}
          <ChevronRightIcon
            className={cn("size-3.5 transition-transform", open && "rotate-90")}
            aria-hidden
          />
        </button>
      </h4>
      {open ? <WorkRows items={items} /> : null}
    </section>
  );
}

function EveryBotWork({ entry }: { readonly entry: ScopedBotEntry }) {
  const gt = useGT();
  const index = useBotsIndex();
  const tasks = useBotTasks(entry.environmentId);
  const running = useRunningCodingThreadKeys();
  const openThread = useOpenThreadInMode();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const work = botWorkToday(index, entry.environmentId, tasks.data?.tasks ?? [], running, nowMs);
  const count = work.busy.reduce(
    (sum, group) => sum + group.active.length,
    work.held.length + work.finishedToday.length,
  );
  if (count === 0) return null;
  return (
    <WorkDisclosure count={count}>
      {work.busy.map(({ entry: worker, active }) => (
        <section key={worker.bot.id} aria-label={worker.bot.name} className="mt-2 first:mt-0.5">
          <button
            type="button"
            className={cn(ROW_CLASS, "group")}
            onClick={() => openThread("bots", worker.environmentId, worker.bot.threadId)}
          >
            <BotAvatar icon={worker.bot.icon} color={worker.bot.color} owner={worker} size="xs" />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {worker.bot.name}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {gt`${{ count: active.length }} active`}
            </span>
            <ChevronRightIcon
              className="size-3.5 text-muted-foreground opacity-0 group-hover:opacity-100"
              aria-hidden
            />
          </button>
          <WorkRows items={active} />
        </section>
      ))}
      <OpenWork title={gt`On hold`} items={work.held} />
      <FinishedWork title={gt`Finished today`} items={work.finishedToday} />
    </WorkDisclosure>
  );
}

function WorkRows({ items }: { readonly items: ReadonlyArray<BotWorkItem | OwnedBotWorkItem> }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
      {items.map((item) => (
        <li key={item.key}>
          <WorkButton item={item} />
        </li>
      ))}
    </ul>
  );
}

function StatusMark(props: { readonly running: boolean; readonly merged: boolean }) {
  if (props.merged) {
    const { Icon, toneClassName } = PULL_REQUEST_STATE_PRESENTATION.merged;
    return <Icon className={cn("size-3.5 shrink-0", toneClassName)} aria-hidden />;
  }
  return (
    <span className="grid size-3.5 shrink-0 place-items-center" aria-hidden>
      <span
        className={cn(
          "size-2 rounded-full",
          props.running ? "bg-info ring-3 ring-info/16" : "bg-muted-foreground/40",
        )}
      />
    </span>
  );
}

function Age({ at }: { readonly at: string }) {
  const age = useRelativeTimeState(at);
  return (
    <span className="min-w-6 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
      {age.status === "relative" ? age.value : null}
    </span>
  );
}

function WorkTitle(props: { readonly active: boolean; readonly children: ReactNode }) {
  return (
    <span
      className={cn(
        "min-w-0 flex-1 truncate",
        props.active ? "text-foreground" : "text-foreground/75",
      )}
    >
      {props.children}
    </span>
  );
}

function WorkButton({ item }: { readonly item: BotWorkItem | OwnedBotWorkItem }) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThreadInMode();
  const { threadId } = item;
  const shell = useQuietThreadShell(
    item.kind === "thread" && threadId !== null
      ? scopeThreadRef(item.environmentId, threadId)
      : null,
  );
  const active = isActiveWork(item);
  const merged =
    !active &&
    (shell?.pullRequests.some((pullRequest) => pullRequest.snapshot?.state === "merged") ?? false);
  const exception = workExceptionLabel(item);
  const owner = "owner" in item ? item.owner : null;
  const lead = item.lead ?? (item.kind === "peer" ? gt`Another Bot` : null);
  const title =
    item.kind === "thread"
      ? (shell?.title ?? gt`Thread not loaded`)
      : [lead, item.title].filter(Boolean).join(" · ");
  return (
    <ThreadHoverCardTrigger
      card={title}
      side="left"
      render={
        <button
          type="button"
          className={ROW_CLASS}
          disabled={threadId === null}
          onClick={() =>
            threadId !== null &&
            openThread(item.kind === "thread" ? "threads" : "bots", item.environmentId, threadId)
          }
        />
      }
    >
      <StatusMark running={active} merged={merged} />
      {owner === null ? null : (
        <BotAvatar icon={owner.bot.icon} color={owner.bot.color} owner={owner} size="xs" />
      )}
      <WorkTitle active={active}>{title}</WorkTitle>
      {exception === null ? null : (
        <span className="shrink-0 text-xs text-warning-foreground">{m(exception)}</span>
      )}
      <Age at={item.at} />
    </ThreadHoverCardTrigger>
  );
}
