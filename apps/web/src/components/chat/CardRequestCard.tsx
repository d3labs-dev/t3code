import {
  cardAnswer,
  cardOutcome,
  emptyCardDraft,
  isCardFieldReady,
  isCardOptionPicked,
  setCardOther,
  setCardText,
  toggleCardChoice,
  type CardDraft,
  type CardRequestItem,
} from "@t3tools/client-runtime/card-request";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { ChoiceIndicator, ChoiceOptionRow } from "./ChoiceOptionRow";
import { RequestCardFrame, RequestCardOutcome, useRuntimeRequest } from "./RequestCard";

export function CardRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: CardRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item, environmentId } = props;
  const messages = useMessages();
  const gt = useGT();
  const request = useRuntimeRequest(environmentId, item.threadId, item.requestId);
  const [draft, setDraft] = useState<CardDraft>(emptyCardDraft);
  const [step, setStep] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId();
  const answer = useAtomCommand(threadEnvironment.answerCard, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissRequest, { reportFailure: false });

  const body =
    item.body === undefined ? null : (
      <ChatMarkdown text={item.body} cwd={undefined} environmentId={environmentId} />
    );
  const open = request?.status === "pending" && props.visibility === "local";
  if (!open) {
    const outcome = request === null ? null : cardOutcome(item, request, messages);
    return (
      <RequestCardFrame
        environmentId={environmentId}
        threadId={item.threadId}
        itemType={item.type}
        title={item.title}
        waiting={null}
      >
        {body}
        {outcome !== null && request?.status !== "pending" ? (
          <RequestCardOutcome answered={outcome.answered}>{outcome.label}</RequestCardOutcome>
        ) : null}
      </RequestCardFrame>
    );
  }

  const run = async (command: Promise<AtomCommandResult<unknown, unknown>>) => {
    setSending(true);
    setError(null);
    const result = await command.finally(() => setSending(false));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt("Could not send your answer."),
      );
    }
  };
  const input = { threadId: item.threadId, requestId: item.requestId };
  const otherLabel = gt("Other", {
    $context: "a choice's row where the user types their own answer",
  });
  const fields = item.fields ?? [];
  const stepped = fields.length > 1;
  const lastStep = !stepped || step === fields.length - 1;
  const shownFields = stepped ? fields.slice(step, step + 1) : fields;
  const progress = stepped ? (
    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
      {step + 1}/{fields.length}
    </span>
  ) : null;
  const pick = (field: (typeof fields)[number], option: string) => {
    const next = toggleCardChoice(draft, field, option);
    setDraft(next);
    const singlePick = field.type === "choice" && field.multiple !== true;
    if (!lastStep && singlePick && isCardOptionPicked(next, field, option)) setStep(step + 1);
  };

  return (
    <RequestCardFrame
      environmentId={environmentId}
      threadId={item.threadId}
      itemType={item.type}
      title={item.title}
      waiting={request.responseCapability.type === "held"}
      hideDisabled={sending}
      onHide={() => void run(dismiss({ environmentId, input }))}
    >
      {body}
      {shownFields.map((field, index) => {
        const id = `${fieldId}-${stepped ? step : index}`;
        if (field.type === "choice") {
          const multiple = field.multiple === true;
          const other = draft.other[field.name] ?? "";
          return (
            <div key={field.name} className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 items-baseline justify-between gap-2">
                <span id={id} className="text-xs font-medium text-muted-foreground">
                  {field.label}
                </span>
                {progress}
              </div>
              <div role="group" aria-labelledby={id} className="-ms-2 sm:-ms-1.5">
                {field.options.map((option) => (
                  <ChoiceOptionRow
                    key={option.label}
                    multiple={multiple}
                    checked={isCardOptionPicked(draft, field, option.label)}
                    disabled={sending}
                    label={option.label}
                    description={option.description}
                    onSelect={() => pick(field, option.label)}
                  />
                ))}
                {field.other === true ? (
                  <label className="flex w-full items-center gap-2.5 py-1 ps-2 sm:ps-1.5">
                    <ChoiceIndicator multiple={multiple} checked={other.trim() !== ""} />
                    <Input
                      size="sm"
                      aria-label={otherLabel}
                      placeholder={otherLabel}
                      value={other}
                      disabled={sending}
                      onChange={(event) => {
                        const text = event.currentTarget.value;
                        setDraft((current) => setCardOther(current, field, text));
                      }}
                    />
                  </label>
                ) : null}
              </div>
            </div>
          );
        }
        const value = draft.values[field.name];
        const setText = (text: string) => setDraft((current) => setCardText(current, field, text));
        return (
          <div key={field.name} className="flex min-w-0 flex-col gap-1.5">
            <div className="flex min-w-0 items-baseline justify-between gap-2">
              <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
                {field.label}
              </label>
              {progress}
            </div>
            {field.multiline === true ? (
              <Textarea
                id={id}
                placeholder={field.placeholder}
                value={typeof value === "string" ? value : ""}
                disabled={sending}
                onChange={(event) => setText(event.currentTarget.value)}
              />
            ) : (
              <Input
                id={id}
                placeholder={field.placeholder}
                value={typeof value === "string" ? value : ""}
                disabled={sending}
                onChange={(event) => setText(event.currentTarget.value)}
              />
            )}
          </div>
        );
      })}
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-wrap justify-end gap-2">
        {stepped && step > 0 ? (
          <Button
            type="button"
            variant="outline"
            disabled={sending}
            onClick={() => setStep(step - 1)}
          >
            {gt("Previous", { $context: "button that goes to the previous question" })}
          </Button>
        ) : null}
        {lastStep ? (
          item.actions.map((action) => {
            const reply = cardAnswer(item, action.id, draft);
            return (
              <Button
                key={action.id}
                type="button"
                variant={action.primary === true ? "default" : "outline"}
                disabled={sending || reply === null}
                onClick={() => {
                  if (reply !== null)
                    void run(answer({ environmentId, input: { ...input, answer: reply } }));
                }}
              >
                {action.label}
              </Button>
            );
          })
        ) : (
          <Button
            type="button"
            disabled={!shownFields.every((field) => isCardFieldReady(field, draft))}
            onClick={() => setStep(step + 1)}
          >
            {gt("Next", { $context: "button that goes to the next question" })}
          </Button>
        )}
      </div>
    </RequestCardFrame>
  );
}
