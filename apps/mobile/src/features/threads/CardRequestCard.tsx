import {
  cardAnswer,
  cardOutcome,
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
import { Chip } from "../../components/ui/Chip";
import { threadEnvironment } from "../../state/threads";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { RequestCardFrame, RequestCardOutcome, useRuntimeRequest } from "./RequestCard";

export function CardRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const { item, visibility } = props.projectedItem;
  if (item.type !== "card_request") return null;
  return <CardRequest {...props} item={item} visibility={visibility} />;
}

function CardRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: Extract<OrchestrationV2ProjectedTurnItem["item"], { type: "card_request" }>;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly iconColor: ColorValue;
}) {
  const { item, environmentId } = props;
  const m = useMessages();
  const gt = useGT();
  const markdownStyles = useMarkdownPreviewStyles();
  const request = useRuntimeRequest(environmentId, item.threadId, item.requestId);
  const [draft, setDraft] = useState<CardDraft>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useAtomCommand(threadEnvironment.answerCard, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissRequest, { reportFailure: false });

  const body =
    item.body === undefined ? null : (
      <SelectableMarkdownText markdown={item.body} textStyle={markdownStyles.nativeTextStyle} />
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
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt("Could not send your answer."),
      );
    }
  };
  const input = { threadId: item.threadId, requestId: item.requestId };

  return (
    <RequestCardFrame
      {...frame}
      waiting={request.responseCapability.type === "held"}
      hideDisabled={sending}
      onHide={() => void run(dismiss({ environmentId, input }))}
    >
      {body}
      {(item.fields ?? []).map((field) => {
        const value = draft[field.name];
        return (
          <View key={field.name} className="gap-1.5">
            <Text className="font-t3-medium text-sm text-foreground-muted">{field.label}</Text>
            {field.type === "choice" ? (
              <View className="flex-row flex-wrap gap-2">
                {field.options.map((option) => (
                  <Chip
                    key={option}
                    label={option}
                    disabled={sending}
                    selected={Array.isArray(value) ? value.includes(option) : value === option}
                    onPress={() => setDraft((current) => toggleCardChoice(current, field, option))}
                  />
                ))}
              </View>
            ) : (
              <TextInput
                accessibilityLabel={field.label}
                className="min-h-11 rounded-xl border border-border bg-card px-3 py-2 font-sans text-sm text-foreground"
                placeholder={field.placeholder}
                multiline={field.multiline === true}
                editable={!sending}
                value={typeof value === "string" ? value : ""}
                onChangeText={(text) => setDraft((current) => ({ ...current, [field.name]: text }))}
              />
            )}
          </View>
        );
      })}
      {error !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap justify-end gap-2">
        {item.actions.map((action) => {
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
        })}
      </View>
    </RequestCardFrame>
  );
}
