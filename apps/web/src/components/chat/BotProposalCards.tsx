import {
  botProposalCard,
  botProposalChanges,
  botProposalState,
  type BotProposalItem,
  type BotProposalRow,
} from "@t3tools/client-runtime/bot-proposal";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BOT_DEFAULT_COLOR } from "@t3tools/contracts";
import { CheckIcon, ChevronDownIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentProviders } from "../../state/environments";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { resolveBotAccentColor } from "../bots/botAvatarPaint";
import { Button } from "../ui/button";
import { useRuntimeRequest } from "./RequestCard";

/** The Bots one reply proposed, in a grid that wraps: two per row in a 728 px chat. */
export function BotProposalCards(props: {
  readonly environmentId: EnvironmentId;
  readonly proposals: ReadonlyArray<BotProposalRow>;
}) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-2 has-[>*]:pb-2">
      {props.proposals.map(({ item, visibility }) => (
        <BotProposalCard
          key={item.id}
          environmentId={props.environmentId}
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

const SOUL_CLAMP_CHARACTERS = 700;

function WaitingBotProposal(props: {
  readonly environmentId: EnvironmentId;
  readonly item: BotProposalItem;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly recordError: string | null;
  readonly actionable: boolean;
  readonly onAnswered: () => void;
}) {
  const { environmentId, item, request } = props;
  const m = useMessages();
  const gt = useGT();
  const nameId = useId();
  const [open, setOpen] = useState(false);
  const [fullSoul, setFullSoul] = useState(false);
  const [sending, setSending] = useState(false);
  // The ack can arrive before the record update, so Create stays busy until the record changes.
  const [createdFrom, setCreatedFrom] = useState<{
    readonly outcome: OrchestrationV2RuntimeRequest["botDesign"];
  } | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const create = useAtomCommand(threadEnvironment.createProposedBot, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissRequest, { reportFailure: false });
  const { design } = item;
  const providers = useEnvironmentProviders().get(props.environmentId);
  const card = botProposalCard(design, m, providers);
  const changes = botProposalChanges(item.changedFields, m);
  const creating = createdFrom !== null && createdFrom.outcome === request.botDesign;
  const busy = sending || creating;
  const error = sendError ?? (creating ? null : props.recordError);
  const soulClamped = !fullSoul && card.soul.length > SOUL_CLAMP_CHARACTERS;
  const input = { threadId: item.threadId, requestId: item.requestId };

  const send = async (action: "create" | "hide") => {
    setSending(true);
    setSendError(null);
    const result = await (action === "create" ? create : dismiss)({ environmentId, input }).finally(
      () => setSending(false),
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setSendError(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not send your answer.`,
        );
      }
      return;
    }
    if (action === "create") setCreatedFrom({ outcome: request.botDesign });
    props.onAnswered();
  };

  return (
    <section
      role="group"
      aria-labelledby={nameId}
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4",
        open && "col-span-full",
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="size-9 shrink-0 text-sm">
          <BotInitial color={design.color} initial={card.initial} />
        </span>
        <div className="min-w-0 flex-1">
          <p id={nameId} className="truncate text-sm font-semibold text-foreground">
            {design.name}
          </p>
          <p className="truncate text-sm text-muted-foreground">{card.role}</p>
        </div>
        {props.actionable ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt({ context: "verb, hides a card the agent asked" })`Hide`}
            disabled={busy}
            onClick={() => void send("hide")}
          >
            <XIcon aria-hidden />
          </Button>
        ) : null}
      </div>
      <p className={cn("text-sm text-foreground/85", !open && "line-clamp-3")}>{card.job}</p>
      {error !== null ? (
        <p role="alert" className="text-xs wrap-anywhere text-destructive">
          {error}
        </p>
      ) : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        {card.facts.map((fact) => (
          <div key={fact.label} className="contents">
            <dt className="text-muted-foreground">{fact.label}</dt>
            <dd className="wrap-anywhere text-foreground">{fact.value}</dd>
          </div>
        ))}
      </dl>
      {card.replacesPrimary ? (
        <p className="text-xs text-foreground">
          <T>Replaces your primary Bot.</T>
        </p>
      ) : null}
      {changes !== null ? <p className="text-xs text-primary">{changes}</p> : null}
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
        {props.actionable ? (
          <Button type="button" size="sm" disabled={busy} onClick={() => void send("create")}>
            <T>Create</T>
          </Button>
        ) : null}
      </div>
      {open ? (
        <div className="flex min-w-0 flex-col gap-2 border-t border-border/60 pt-3 select-text">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-xs">
            <dt className="text-muted-foreground">{card.tools.label}</dt>
            <dd className="wrap-anywhere text-foreground">{card.tools.value}</dd>
          </dl>
          {card.soul !== "" ? (
            <>
              <div
                className={cn(
                  "min-w-0 text-sm",
                  soulClamped && "max-h-60 overflow-hidden mask-b-from-70%",
                )}
              >
                <ChatMarkdown
                  text={card.soul}
                  cwd={undefined}
                  threadRef={{ environmentId, threadId: item.threadId }}
                />
              </div>
              {soulClamped ? (
                <button
                  type="button"
                  className="self-start text-xs text-primary hover:underline"
                  onClick={() => setFullSoul(true)}
                >
                  <T>Show full SOUL</T>
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
