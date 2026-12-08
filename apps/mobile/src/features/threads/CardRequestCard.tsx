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
} from "@t3tools/client-runtime/card-request";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View, type ColorValue } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { threadEnvironment } from "../../state/threads";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/cn";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { ChoiceOptionRow } from "./ChoiceOptionRow";
import type { MarkdownLinkHandlers } from "./ThreadFeed";
import { RequestCardFrame, RequestCardOutcome, useRuntimeRequest } from "./RequestCard";

export function CardRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: Extract<OrchestrationV2ProjectedTurnItem["item"], { type: "card_request" }>;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly iconColor: ColorValue;
  readonly linkHandlers: MarkdownLinkHandlers | undefined;
}) {
  const { item, environmentId } = props;
  const m = useMessages();
  const gt = useGT();
  const markdownStyles = useMarkdownPreviewStyles();
  const request = useRuntimeRequest(environmentId, item.threadId, item.requestId);
  const [draft, setDraft] = useState<CardDraft>(emptyCardDraft);
  const [step, setStep] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useAtomCommand(threadEnvironment.answerCard, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissRequest, { reportFailure: false });

  const body =
    item.body === undefined ? null : (
      <SelectableMarkdownText
        markdown={item.body}
        textStyle={markdownStyles.nativeTextStyle}
        {...props.linkHandlers}
      />
    );
  const frame = {
    environmentId,
    threadId: item.threadId,
    title: item.title ?? "",
    iconColor: props.iconColor,
  };
  if (request?.status !== "pending" || props.visibility !== "local") {
    const outcome =
      request === null || request.status === "pending" ? null : cardOutcome(item, request, m);
    return (
      <RequestCardFrame {...frame} waiting={null}>
        {body}
        {outcome !== null ? (
          <RequestCardOutcome
            answered={outcome.answered}
            label={outcome.label}
            iconColor={props.iconColor}
          />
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
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not send your answer.`,
      );
    }
  };
  const input = { threadId: item.threadId, requestId: item.requestId };
  const otherLabel = gt({ context: "a choice's row where the user types their own answer" })`Other`;
  const fields = item.fields ?? [];
  const stepped = fields.length > 1;
  const lastStep = !stepped || step === fields.length - 1;
  const shownFields = stepped ? fields.slice(step, step + 1) : fields;
  const fieldHeader = (label: string) => (
    <View className="flex-row items-baseline justify-between gap-2">
      <Text className="shrink font-t3-medium text-sm text-foreground-muted">{label}</Text>
      {stepped ? (
        <Text className="font-sans text-xs tabular-nums text-foreground-muted">
          {step + 1}/{fields.length}
        </Text>
      ) : null}
    </View>
  );
  const pick = (field: (typeof fields)[number], option: string) => {
    const next = toggleCardChoice(draft, field, option);
    setDraft(next);
    const singlePick = field.type === "choice" && field.multiple !== true;
    if (!lastStep && singlePick && isCardOptionPicked(next, field, option)) setStep(step + 1);
  };

  return (
    <RequestCardFrame
      {...frame}
      waiting={request.responseCapability.type === "held"}
      hideDisabled={sending}
      onHide={() => void run(dismiss({ environmentId, input }))}
    >
      {body}
      {shownFields.map((field) => {
        if (field.type === "choice") {
          const other = draft.other[field.name] ?? "";
          return (
            <View key={field.name} className="gap-1.5">
              {fieldHeader(field.label)}
              <View accessibilityLabel={field.label} className="gap-2">
                {field.options.map((option) => (
                  <ChoiceOptionRow
                    key={option.label}
                    multiple={field.multiple === true}
                    selected={isCardOptionPicked(draft, field, option.label)}
                    disabled={sending}
                    label={option.label}
                    description={option.description}
                    onPress={() => pick(field, option.label)}
                  />
                ))}
                <TextInput
                  accessibilityLabel={otherLabel}
                  className={cn(
                    "min-h-12 font-sans text-sm",
                    other.trim() === "" ? "border-border" : "border-primary bg-primary/10",
                  )}
                  placeholder={otherLabel}
                  editable={!sending}
                  value={other}
                  onChangeText={(text) => setDraft((current) => setCardOther(current, field, text))}
                />
              </View>
            </View>
          );
        }
        const value = draft.values[field.name];
        return (
          <View key={field.name} className="gap-1.5">
            {fieldHeader(field.label)}
            <TextInput
              accessibilityLabel={field.label}
              className="min-h-11 rounded-xl border border-border bg-card px-3 py-2 font-sans text-sm text-foreground"
              placeholder={field.placeholder}
              multiline={field.multiline === true}
              editable={!sending}
              value={typeof value === "string" ? value : ""}
              onChangeText={(text) => setDraft((current) => setCardText(current, field, text))}
            />
          </View>
        );
      })}
      {error !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap justify-end gap-2">
        {stepped && step > 0 ? (
          <Button
            label={gt({ context: "button that goes to the previous question" })`Previous`}
            size="compact"
            tone="secondary"
            disabled={sending}
            onPress={() => setStep(step - 1)}
          />
        ) : null}
        {lastStep ? (
          item.actions.map((action) => {
            const reply = cardAnswer(item, action.id, draft);
            return (
              <Button
                key={action.id}
                label={action.label}
                size="compact"
                tone={action.primary === true ? "primary" : "secondary"}
                disabled={sending || reply === null}
                onPress={() => {
                  if (reply !== null) {
                    void run(answer({ environmentId, input: { ...input, answer: reply } }));
                  }
                }}
              />
            );
          })
        ) : (
          <Button
            label={gt({ context: "button that goes to the next question" })`Next`}
            size="compact"
            tone="primary"
            disabled={!shownFields.every((field) => isCardFieldReady(field, draft))}
            onPress={() => setStep(step + 1)}
          />
        )}
      </View>
    </RequestCardFrame>
  );
}
