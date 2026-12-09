import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type BotWorkItem,
  type ScopedBotEntry,
  botKey,
  botWorkToday,
  codingThreadWork,
  isActiveWork,
  peerTaskWork,
  splitBotWork,
  subagentWork,
  workExceptionLabel,
} from "@t3tools/client-runtime/state/bots";
import { isLiveSubagentShell, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, ListChecksIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { cn } from "../../lib/utils";
import { useBotTasks, useBotsIndex } from "../../state/bots";
import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadRelationshipShells,
} from "../../state/entities";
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
  const subagents =
    useQuietThreadProjection(scopeThreadRef(environmentId, bot.threadId))?.projection.subagents ??
    [];
  const work = splitBotWork([
    ...codingThreadWork(index.codingThreadsByBotKey.get(botKey(environmentId, bot.id)) ?? []),
    ...peerTaskWork(index.bots, entry, tasks.data?.tasks ?? []),
    ...subagentWork(environmentId, subagents),
  ]);
  const count = work.active.length + work.finished.length;
  if (count === 0) return null;
  return (
    <WorkDisclosure count={count}>
      {work.active.length === 0 ? null : (
        <section aria-label={gt`Active`}>
          <h4 className={WORK_HEADING_CLASS}>
            {gt`Active`} · {work.active.length}
          </h4>
          <WorkRows items={work.active} />
        </section>
      )}
      {work.finished.length === 0 ? null : <FinishedWork items={work.finished} />}
    </WorkDisclosure>
  );
}

function FinishedWork({ items }: { readonly items: ReadonlyArray<BotWorkItem> }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={gt`Finished`}>
      <h4 className={WORK_HEADING_CLASS}>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center gap-1 uppercase pointer-coarse:py-2"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {gt`Finished`} · {items.length}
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
  const openThread = useOpenThreadInMode();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const groups = botWorkToday(index, entry.environmentId, tasks.data?.tasks ?? [], nowMs);
  if (groups.length === 0) return null;
  return (
    <WorkDisclosure count={groups.reduce((sum, group) => sum + group.active.length, 0)}>
      {groups.map(({ entry: worker, active, doneToday }) => (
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
            {active.length > 0 ? (
              <span className="flex items-center gap-1 text-xs text-info-foreground tabular-nums">
                <span className="size-1.5 rounded-full bg-info" aria-hidden />
                {active.length}
              </span>
            ) : null}
            {doneToday > 0 ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                {gt`${{ count: doneToday }} done`}
              </span>
            ) : null}
            <ChevronRightIcon
              className="size-3.5 text-muted-foreground opacity-0 group-hover:opacity-100"
              aria-hidden
            />
          </button>
          <WorkRows items={active} />
        </section>
      ))}
    </WorkDisclosure>
  );
}

function WorkRows({ items }: { readonly items: ReadonlyArray<BotWorkItem> }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
      {items.map((item) => (
        <li key={item.key}>
          {item.kind === "thread" && item.threadId !== null ? (
            <ThreadWorkRow item={item} threadId={item.threadId} />
          ) : (
            <WorkButton item={item} />
          )}
        </li>
      ))}
    </ul>
  );
}

function StatusMark(props: {
  readonly running: boolean;
  readonly merged?: boolean;
  readonly small?: boolean;
}) {
  if (props.merged === true) {
    const { Icon, toneClassName } = PULL_REQUEST_STATE_PRESENTATION.merged;
    return <Icon className={cn("size-3.5 shrink-0", toneClassName)} aria-hidden />;
  }
  return (
    <span className="grid size-3.5 shrink-0 place-items-center" aria-hidden>
      <span
        className={cn(
          "rounded-full",
          props.small === true ? "size-1.5" : "size-2",
          props.running ? "bg-info" : "bg-muted-foreground/40",
          props.running && props.small !== true && "ring-3 ring-info/16",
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

/** A row that opens its own thread: a peer task, a subagent, or a thread with nothing to unfold. */
function WorkButton(props: {
  readonly item: BotWorkItem;
  readonly title?: string;
  readonly merged?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThreadInMode();
  const { item } = props;
  const { threadId } = item;
  const active = isActiveWork(item);
  const exception = workExceptionLabel(item);
  const lead = item.lead ?? (item.kind === "peer" ? gt`Another Bot` : null);
  const title = props.title ?? [lead, item.title].filter(Boolean).join(" · ");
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
      <StatusMark running={active} merged={props.merged ?? false} />
      <WorkTitle active={active}>{title}</WorkTitle>
      {exception === null ? null : (
        <span className="shrink-0 text-xs text-warning-foreground">{m(exception)}</span>
      )}
      <Age at={item.at} />
    </ThreadHoverCardTrigger>
  );
}

/** Unfolds into the subagent threads it started that are still in the shell. */
function ThreadWorkRow({
  item,
  threadId,
}: {
  readonly item: BotWorkItem;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const openThread = useOpenThreadInMode();
  const [open, setOpen] = useState(false);
  const ref = scopeThreadRef(item.environmentId, threadId);
  const shell = useQuietThreadShell(ref);
  const children = useThreadRelationshipShells(ref).filter(
    ({ lineage }) =>
      lineage.parentThreadId === threadId && lineage.relationshipToParent === "subagent",
  );
  const active = isActiveWork(item);
  const merged =
    !active &&
    (shell?.pullRequests.some((pullRequest) => pullRequest.snapshot?.state === "merged") ?? false);
  const title = shell?.title ?? gt`Thread not loaded`;
  if (children.length === 0) return <WorkButton item={item} title={title} merged={merged} />;
  const running = children.filter(isLiveSubagentShell).length;
  return (
    <div className={cn("rounded-lg", open && "bg-black/[0.025] dark:bg-white/[0.035]")}>
      <div className={ROW_CLASS}>
        <ThreadHoverCardTrigger
          card={title}
          side="left"
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
              onClick={() => openThread("threads", item.environmentId, threadId)}
            />
          }
        >
          <StatusMark running={active} merged={merged} />
          <WorkTitle active={active}>{title}</WorkTitle>
        </ThreadHoverCardTrigger>
        {running > 0 ? (
          <span className="shrink-0 text-xs text-info-foreground">
            {gt`${{ count: running }} running`}
          </span>
        ) : null}
        <button
          type="button"
          className="cursor-pointer rounded p-0.5"
          aria-expanded={open}
          aria-label={open ? gt`Hide its threads` : gt`Show its threads`}
          onClick={() => setOpen(!open)}
        >
          <ChevronRightIcon
            className={cn(
              "size-3.5 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
            aria-hidden
          />
        </button>
        <Age at={item.at} />
      </div>
      {open ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 px-1.5 pb-1.5">
          {children.map((child) => (
            <li key={child.id}>
              <ThreadHoverCardTrigger
                card={child.title}
                side="left"
                render={
                  <button
                    type="button"
                    className={cn(ROW_CLASS, "h-7.5 gap-2.5 pl-2.5")}
                    onClick={() => openThread("threads", item.environmentId, child.id)}
                  />
                }
              >
                <StatusMark running={isLiveSubagentShell(child)} small />
                <span className="min-w-0 flex-1 truncate text-xs text-foreground/80">
                  {child.title}
                </span>
                <Age at={DateTime.formatIso(child.createdAt)} />
              </ThreadHoverCardTrigger>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
