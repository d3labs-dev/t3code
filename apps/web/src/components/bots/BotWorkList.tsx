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
  subagentWork,
} from "@t3tools/client-runtime/state/bots";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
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
import { ThreadDetailsDisclosure } from "../chat/ThreadDetailsDisclosure";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import { BotAvatar } from "./BotAvatar";
import { useOpenThreadInMode } from "./botActions";

const ROW_CLASS =
  "flex h-8.5 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-studio hover:bg-black/[0.035] dark:hover:bg-white/[0.06] pointer-coarse:h-11";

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
    ...peerTaskWork(environmentId, tasks.data?.tasks ?? []),
    ...subagentWork(environmentId, subagents),
  ]);
  const count = work.active.length + work.finished.length;
  if (count === 0) return null;
  return (
    <WorkDisclosure count={count}>
      {[
        { label: gt`Active`, items: work.active },
        { label: gt`Finished`, items: work.finished },
      ].map(({ label, items }) =>
        items.length === 0 ? null : (
          <section key={label} aria-label={label}>
            <h4 className="px-2 pt-2.5 pb-1 text-2xs font-normal tracking-wide text-muted-foreground uppercase">
              {label} · {items.length}
            </h4>
            <WorkRows items={items} ownerId={bot.id} />
          </section>
        ),
      )}
    </WorkDisclosure>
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
          <WorkRows items={active} ownerId={worker.bot.id} />
        </section>
      ))}
    </WorkDisclosure>
  );
}

function WorkRows(props: {
  readonly items: ReadonlyArray<BotWorkItem>;
  readonly ownerId: ScopedBotEntry["bot"]["id"];
}) {
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
      {props.items.map((item) => (
        <li key={item.key}>
          {item.kind === "thread" ? (
            <ThreadWorkRow item={item} />
          ) : (
            <LeafWorkRow item={item} ownerId={props.ownerId} />
          )}
        </li>
      ))}
    </ul>
  );
}

function StatusMark(props: { readonly running: boolean; readonly merged?: boolean }) {
  if (props.merged === true) {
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

function WorkTail(props: { readonly item: BotWorkItem }) {
  const m = useMessages();
  const { item } = props;
  const age = useRelativeTimeState(item.at);
  const exception =
    item.status === "blocked" || item.status === "cancelled"
      ? m(BOT_TASK_STATUS_LABEL[item.kind === "peer" ? "bot" : "thread"][item.status])
      : null;
  return (
    <>
      {exception === null ? null : (
        <span className="shrink-0 text-xs text-warning-foreground">{exception}</span>
      )}
      <span className="min-w-6 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
        {age.status === "relative" ? age.value : null}
      </span>
    </>
  );
}

function LeafWorkRow(props: {
  readonly item: Exclude<BotWorkItem, { readonly kind: "thread" }>;
  readonly ownerId: ScopedBotEntry["bot"]["id"];
}) {
  const gt = useGT();
  const index = useBotsIndex();
  const openThread = useOpenThreadInMode();
  const { item } = props;
  const peerId =
    item.kind === "peer"
      ? item.task.requesterBotId === props.ownerId
        ? item.task.targetBotId
        : item.task.requesterBotId
      : null;
  const peer = index.bots.find(
    (candidate) => candidate.environmentId === item.environmentId && candidate.bot.id === peerId,
  )?.bot;
  const [label, threadId] =
    item.kind === "peer"
      ? [
          `${peer?.name ?? gt`Another Bot`} · ${botHandoffPreviewLine(item.task.brief)}`,
          peerId === item.task.targetBotId ? item.task.targetThreadId : (peer?.threadId ?? null),
        ]
      : [
          [
            item.subagent.model,
            formatSubagentDisplayTitle(item.subagent.title ?? item.subagent.prompt),
          ]
            .filter((part) => part !== null && part !== "")
            .join(" · "),
          item.threadId,
        ];
  return (
    <button
      type="button"
      className={ROW_CLASS}
      disabled={threadId === null}
      onClick={() => threadId !== null && openThread("bots", item.environmentId, threadId)}
    >
      <StatusMark running={isActiveWork(item)} />
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          isActiveWork(item) ? "text-foreground" : "text-foreground/75",
        )}
      >
        {label}
      </span>
      <WorkTail item={item} />
    </button>
  );
}

const isRunningShell = (thread: OrchestrationV2ThreadShell) => thread.activityRunStatus != null;

/** Unfolds into the subagent threads it started that are still in the shell. */
function ThreadWorkRow(props: {
  readonly item: Extract<BotWorkItem, { readonly kind: "thread" }>;
}) {
  const gt = useGT();
  const openThread = useOpenThreadInMode();
  const { item } = props;
  const ref = scopeThreadRef(item.environmentId, item.threadId);
  const shell = useQuietThreadShell(ref);
  const children = useThreadRelationshipShells(ref).filter(
    ({ lineage }) =>
      lineage.parentThreadId === item.threadId && lineage.relationshipToParent === "subagent",
  );
  const [open, setOpen] = useState(false);
  const running = children.filter(isRunningShell).length;
  const merged =
    !isActiveWork(item) &&
    (shell?.pullRequests.some((pullRequest) => pullRequest.snapshot?.state === "merged") ?? false);
  const title = (
    <span
      className={cn(
        "min-w-0 flex-1 truncate",
        isActiveWork(item) ? "text-foreground" : "text-foreground/75",
      )}
    >
      {shell?.title ?? gt`Thread not loaded`}
    </span>
  );
  const openSelf = () => openThread("threads", item.environmentId, item.threadId);
  if (children.length === 0) {
    return (
      <button type="button" className={ROW_CLASS} onClick={openSelf}>
        <StatusMark running={isActiveWork(item)} merged={merged} />
        {title}
        <WorkTail item={item} />
      </button>
    );
  }
  return (
    <div className={cn("rounded-lg", open && "bg-black/[0.025] dark:bg-white/[0.035]")}>
      <div className={ROW_CLASS}>
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          onClick={openSelf}
        >
          <StatusMark running={isActiveWork(item)} merged={merged} />
          {title}
        </button>
        {running > 0 ? (
          <span className="shrink-0 text-xs text-info-foreground">{gt`${{ count: running }} running`}</span>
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
        <WorkTail item={item} />
      </div>
      {open ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 px-1.5 pb-1.5">
          {children.map((child) => (
            <li key={child.id}>
              <button
                type="button"
                className={cn(ROW_CLASS, "h-7.5 gap-2.5 pl-2.5")}
                onClick={() => openThread("threads", item.environmentId, child.id)}
              >
                <span className="grid size-3.5 shrink-0 place-items-center" aria-hidden>
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      isRunningShell(child) ? "bg-info" : "bg-muted-foreground/40",
                    )}
                  />
                </span>
                <span className="min-w-0 flex-1 truncate text-xs text-foreground/80">
                  {child.title}
                </span>
                <ChildAge at={DateTime.formatIso(child.createdAt)} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ChildAge(props: { readonly at: string }) {
  const age = useRelativeTimeState(props.at);
  return (
    <span className="min-w-6 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
      {age.status === "relative" ? age.value : null}
    </span>
  );
}
