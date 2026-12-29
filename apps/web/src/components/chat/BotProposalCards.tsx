import {
  botChangeCard,
  botProposalCard,
  botProposalChanges,
  botProposalState,
  type BotProposalItem,
  type BotProposalRow,
} from "@t3tools/client-runtime/bot-proposal";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { SavedCardAnswer } from "@t3tools/client-runtime/state/threads";
import type { ApprovalTextPart } from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ProviderApprovalBotChange, BOT_DEFAULT_COLOR } from "@t3tools/contracts/bot";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, XIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentProviders } from "../../state/environments";
import { threadEnvironment } from "../../state/threads";
import { useWaitingCardAnswer } from "../../state/savedCardAnswers";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { ComposerBanner } from "./ComposerBanner";
import { BotAvatar } from "../bots/BotAvatar";
import { resolveBotAccentColor } from "../bots/botAvatarPaint";
import { Button } from "../ui/button";
import { useRuntimeRequest } from "./RequestCard";
import { SavedCardAnswerNote } from "./SavedCardAnswerNote";

/** The Bots one reply proposed, in a grid that wraps: two per row in a 728 px chat. */
export function BotProposalCards(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | undefined;
  readonly proposals: ReadonlyArray<Pick<BotProposalRow, "item" | "visibility">>;
}) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-2 has-[>*]:pb-2">
      {props.proposals.map(({ item, visibility }) => (
        <BotProposalCard
          key={item.id}
          environmentId={props.environmentId}
          cwd={props.cwd}
          item={item}
          visibility={visibility}
        />
      ))}
    </div>
  );
}

function BotInitial(props: { readonly color: string | undefined; readonly initial: string }) {
  return (
    <span
      aria-hidden
      className="flex size-full items-center justify-center rounded-full font-semibold text-white"
      style={{ backgroundColor: resolveBotAccentColor(props.color ?? BOT_DEFAULT_COLOR) }}
    >
      {props.initial}
    </span>
  );
}

function BotProposalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | undefined;
  readonly item: BotProposalItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { environmentId, item } = props;
  const request = useRuntimeRequest(environmentId, item.threadId, item.requestId);
  const [answered, setAnswered] = useState(false);
  const state = botProposalState(request);
  if (state === null || request === null) return null;
  if (state.type !== "waiting") {
    return <AnsweredBotProposal item={item} created={state.type === "created"} focus={answered} />;
  }
  return (
    <WaitingBotProposal
      environmentId={environmentId}
      cwd={props.cwd}
      item={item}
      request={request}
      recordError={state.error}
      actionable={props.visibility === "local"}
      onAnswered={() => setAnswered(true)}
    />
  );
}

function AnsweredBotProposal(props: {
  readonly item: BotProposalItem;
  readonly created: boolean;
  readonly focus: boolean;
}) {
  const m = useMessages();
  const { design } = props.item;
  const card = botProposalCard(design, m);
  return (
    <div
      tabIndex={-1}
      ref={props.focus ? (node) => node?.focus() : undefined}
      className="flex min-w-0 items-center gap-2.5 self-start rounded-xl border border-border/60 bg-muted/40 px-3 py-2.5 text-sm"
    >
      <span className="size-6 shrink-0 text-xs">
        <BotInitial color={design.color} initial={card.initial} />
      </span>
      <span className="min-w-0 shrink truncate font-semibold text-foreground">{design.name}</span>
      <span className="min-w-0 shrink-2 truncate text-muted-foreground">{card.role}</span>
      <span className="ms-auto flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
        {props.created ? (
          <>
            <CheckIcon aria-hidden className="size-3.5" />
            <T>Created</T>
          </>
        ) : (
          <T>Hidden</T>
        )}
      </span>
    </div>
  );
}

function WaitingBotProposal(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | undefined;
  readonly item: BotProposalItem;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly recordError: string | null;
  readonly actionable: boolean;
  readonly onAnswered: () => void;
}) {
  const { environmentId, item, request } = props;
  const m = useMessages();
  const gt = useGT();
  const [sending, setSending] = useState(false);
  // The ack can arrive before the record update, so Create stays busy until the record changes.
  const [createdFrom, setCreatedFrom] = useState<{
    readonly outcome: OrchestrationV2RuntimeRequest["botDesign"];
  } | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const answerCard = useAtomCommand(threadEnvironment.answerCard, { reportFailure: false });
  const saved = useWaitingCardAnswer(environmentId, item.requestId);
  const { design } = item;
  const providers = useEnvironmentProviders().get(props.environmentId);
  const card = botProposalCard(design, m, providers);
  const changes = botProposalChanges(item.changedFields, m);
  const creating = createdFrom !== null && createdFrom.outcome === request.botDesign;
  const busy = sending || creating || saved !== null;
  const error = sendError ?? (creating ? null : props.recordError);

  const send = async (action: "create" | "hide") => {
    setSending(true);
    setSendError(null);
    const result = await answerCard({
      environmentId,
      input: {
        threadId: item.threadId,
        answer: {
          type: action === "create" ? "create-bot" : "dismiss",
          requestId: item.requestId,
        },
      },
    }).finally(() => setSending(false));
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setSendError(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not send your answer.`,
        );
      }
      return;
    }
    if (result.value.savedOnDevice) return;
    if (action === "create") setCreatedFrom({ outcome: request.botDesign });
    props.onAnswered();
  };

  return (
    <BotCard
      avatar={<BotInitial color={design.color} initial={card.initial} />}
      name={design.name}
      role={card.role}
      lead={card.job}
      error={error}
      saved={saved}
      facts={card.facts}
      changes={changes}
      busy={busy}
      dismiss={
        props.actionable
          ? {
              label: gt({ context: "verb, hides a card the agent asked" })`Hide`,
              onClick: () => void send("hide"),
            }
          : undefined
      }
      primary={
        props.actionable ? { label: <T>Create</T>, onClick: () => void send("create") } : undefined
      }
      note={
        card.replacesPrimary ? (
          <p className="text-xs text-foreground">
            <T>Replaces your primary Bot.</T>
          </p>
        ) : null
      }
      details={
        <>
          {card.soul !== "" ? (
            <div className="min-w-0 text-sm">
              <ChatMarkdown
                text={card.soul}
                cwd={props.cwd}
                threadRef={{ environmentId, threadId: item.threadId }}
              />
            </div>
          ) : null}
        </>
      }
    />
  );
}

/** A Bot's card: who it is, what it does, and the one answer it waits on. */
function BotCard(props: {
  readonly avatar: ReactNode;
  readonly name: string;
  readonly role: string;
  readonly lead?: string;
  readonly error: ReactNode;
  readonly saved: SavedCardAnswer | null;
  readonly facts: ReadonlyArray<{ readonly label: string; readonly value: ReactNode }>;
  readonly changes: string | null;
  readonly note?: ReactNode;
  readonly busy: boolean;
  readonly dismiss: { readonly label: string; readonly onClick: () => void } | undefined;
  readonly primary: { readonly label: ReactNode; readonly onClick: () => void } | undefined;
  readonly details: ReactNode;
  /** Details start open when the answer rests on them. */
  readonly detailsOpen?: boolean;
}) {
  const nameId = useId();
  const [open, setOpen] = useState(props.detailsOpen === true);
  return (
    <section
      role="group"
      aria-labelledby={nameId}
      className={cn(
        "flex min-h-0 min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4",
        open && "col-span-full",
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="size-9 shrink-0 text-sm">{props.avatar}</span>
        <div className="min-w-0 flex-1">
          <p id={nameId} className="truncate text-sm font-semibold text-foreground">
            {props.name}
          </p>
          <p className="truncate text-sm text-muted-foreground">{props.role}</p>
        </div>
        {props.dismiss ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={props.dismiss.label}
            disabled={props.busy}
            onClick={props.dismiss.onClick}
          >
            <XIcon aria-hidden />
          </Button>
        ) : null}
      </div>
      {props.lead === undefined ? null : (
        <p className={cn("text-sm text-foreground/85", !open && "line-clamp-3")}>{props.lead}</p>
      )}
      {props.error ? (
        <p role="alert" className="text-xs wrap-anywhere text-destructive">
          {props.error}
        </p>
      ) : null}
      <SavedCardAnswerNote saved={props.saved} />
      {props.facts.length === 0 ? null : (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
          {props.facts.map((fact) => (
            <div key={fact.label} className="contents">
              <dt className="text-muted-foreground">{fact.label}</dt>
              <dd className="wrap-anywhere whitespace-pre-wrap text-foreground">{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {props.note}
      {props.changes !== null ? <p className="text-xs text-primary">{props.changes}</p> : null}
      <div className="mt-auto flex min-w-0 items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => setOpen((value) => !value)}
        >
          <T>Details</T>
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", open && "rotate-180")}
          />
        </button>
        {props.primary ? (
          <Button type="button" size="sm" disabled={props.busy} onClick={props.primary.onClick}>
            {props.primary.label}
          </Button>
        ) : null}
      </div>
      {open ? (
        <div className="flex min-h-0 min-w-0 flex-col gap-2 border-t border-border/60 pt-3 select-text">
          {props.details}
        </div>
      ) : null}
    </section>
  );
}

/** A `bot_update` waiting on the user, drawn as the card of the Bot it changes. */
export function BotChangeApprovalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly change: ProviderApprovalBotChange;
  readonly busy: boolean;
  /** Absent when this client cannot answer. */
  readonly onRespond: ((decision: "accept" | "decline") => void) | undefined;
  readonly error: ReactNode;
  readonly saved: SavedCardAnswer | null;
}) {
  const m = useMessages();
  const gt = useGT();
  const card = botChangeCard(props.change, m);
  const { onRespond } = props;
  return (
    <div className="grid min-h-0 auto-rows-[minmax(0,1fr)] grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-2">
      <BotCard
        avatar={
          card.avatar === null ? (
            <BotInitial color={undefined} initial={card.name.charAt(0)} />
          ) : (
            <BotAvatar
              icon={card.avatar.icon}
              color={card.avatar.color}
              owner={{ environmentId: props.environmentId, bot: { id: card.avatar.id } }}
              size="lg"
            />
          )
        }
        name={card.name}
        role={card.role}
        error={props.error}
        facts={card.facts.map((fact) => ({
          label: fact.label,
          value: <ShownParts parts={fact.parts} />,
        }))}
        changes={card.changes}
        busy={props.busy}
        saved={props.saved}
        detailsOpen={card.documents.length > 0}
        dismiss={
          onRespond
            ? {
                label: gt({ context: "verb, rejects the approval request" })`Decline`,
                onClick: () => onRespond("decline"),
              }
            : undefined
        }
        primary={
          onRespond ? { label: <T>Approve</T>, onClick: () => onRespond("accept") } : undefined
        }
        details={
          <ComposerBanner.Scroll>
            <div className="flex min-w-0 flex-col gap-2">
              {card.documents.map((document) => (
                <div key={document.label} className="flex min-w-0 flex-col gap-1">
                  <p className="text-xs text-muted-foreground">{document.label}</p>
                  <BotDocumentDiff hunks={document.hunks} />
                </div>
              ))}
            </div>
          </ComposerBanner.Scroll>
        }
      />
    </div>
  );
}

const DIFF_LINE_CLASS = {
  kept: "text-muted-foreground",
  added: "bg-diff-addition/15 text-diff-addition-foreground",
  removed: "bg-diff-deletion/15 text-diff-deletion-foreground",
} as const;

function BotDocumentDiff(props: {
  readonly hunks: ReturnType<typeof botChangeCard>["documents"][number]["hunks"];
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2 font-mono text-xs leading-5">
      {props.hunks.map((hunk, hunkIndex) => (
        // oxlint-disable-next-line react/no-array-index-key -- hunks never reorder
        <div key={hunkIndex} className="min-w-0 rounded-md border border-border/60 py-1">
          {hunk.map((line, lineIndex) => (
            <p
              // oxlint-disable-next-line react/no-array-index-key -- lines never reorder and two may read alike
              key={lineIndex}
              data-diff-line={line.type}
              className={cn("px-2 whitespace-pre-wrap wrap-anywhere", DIFF_LINE_CLASS[line.type])}
            >
              <span aria-hidden className="select-none">
                {line.type === "added" ? "+ " : line.type === "removed" ? "- " : "  "}
              </span>
              <ShownParts parts={line.parts} />
            </p>
          ))}
        </div>
      ))}
    </div>
  );
}

function ShownParts(props: { readonly parts: ReadonlyArray<ApprovalTextPart> }) {
  return props.parts.map((part, index) =>
    part.named ? (
      // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
      <span key={index} className="rounded-xs bg-warning-surface text-warning-foreground">
        {part.text}
      </span>
    ) : (
      part.text
    ),
  );
}
