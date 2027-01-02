import { useAtomValue } from "@effect/atom-react";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  respondingRequestsAtom,
  selectUserInputOption,
  setUserInputCustomAnswer,
  alertUnsentAnswer,
  submitUserInput,
  userInputDrafts,
  userInputDraftsAtom,
} from "../../state/threadRequests.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { useCardMaxHeight } from "./RequestCards.tsx";

const NOOP_SELECT = () => {};

/**
 * A thread's questions as one form with its own submit button: the composer below a captain's
 * chat writes to the captain, so it cannot answer for the thread as it does for its own.
 */
export function CaptainQuestionCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly canOperate: boolean;
  /** What to do about a question nobody can answer any more. */
  readonly staleNote: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { request } = props;
  const drafts = userInputDrafts(useAtomValue(userInputDraftsAtom), props.threadRef, request);
  const responding = useAtomValue(respondingRequestsAtom)[request.requestId] === true;
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const canRespond = request.responseCapability !== "not_resumable";
  const disabled = !canRespond || responding;

  return (
    <ScreenBoundCard>
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        layout={{ flex: undefined, flexShrink: 1 }}
      >
        <ScrollViewContent layout={{ gap: 10 }}>
          {canRespond ? null : (
            <Text fontSize={14} lineHeight={20} color={theme.muted}>
              {props.staleNote}
            </Text>
          )}
          {request.questions.map((question) => {
            const draft = drafts[question.id];
            const hint = question.multiSelect ? m(msg("Select all that apply")) : null;
            return (
              <View key={question.id} layout={{ gap: 8, paddingTop: 4 }}>
                <MessageMarkdown threadRef={props.threadRef} text={question.question} />
                {hint ? (
                  <Text fontSize={14} color={theme.secondary}>
                    {hint}
                  </Text>
                ) : null}
                <GroupedSection>
                  {question.options.map((option) => {
                    const value = option.value ?? option.label.trim();
                    const selected = isPendingUserInputOptionSelected(question, draft, value);
                    const description =
                      option.description !== option.label ? option.description : undefined;
                    const title = [option.label, description].filter(Boolean).join(", ");
                    const selection = selected
                      ? m(msg`${{ title }} (selected)`)
                      : m(msg`${{ title }} (not selected)`);
                    return (
                      <View key={value}>
                        <View
                          layout={{
                            flexDirection: "row",
                            alignItems: "center",
                            minHeight: 56,
                            gap: 12,
                            paddingLeft: 16,
                            paddingRight: 16,
                            paddingTop: 12,
                            paddingBottom: 12,
                          }}
                          style={{ opacity: disabled ? 0.45 : 1 }}
                        >
                          <View layout={{ flex: 1, gap: 2 }}>
                            <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
                              {option.label}
                            </Text>
                            {description ? (
                              <Text
                                fontSize={14}
                                lineHeight={20}
                                color={theme.secondary}
                                numberOfLines={0}
                              >
                                {description}
                              </Text>
                            ) : null}
                          </View>
                          <View layout={{ width: 24, alignItems: "center" }}>
                            {selected ? (
                              <Icon name="checkmark" size={18} color={theme.primaryText} />
                            ) : null}
                          </View>
                          {disabled ? null : (
                            <MenuOverlay
                              items={[]}
                              onSelect={NOOP_SELECT}
                              accessibilityTitle={hint ? [selection, hint].join(". ") : selection}
                              onPress={() =>
                                selectUserInputOption(props.threadRef, request, question, value)
                              }
                            />
                          )}
                        </View>
                        {option.preview ? (
                          <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
                            <MessageMarkdown threadRef={props.threadRef} text={option.preview} />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </GroupedSection>
                {question.allowCustomAnswer !== false ? (
                  <TextInput
                    multiline
                    defaultValue={draft?.customAnswer ?? ""}
                    placeholder={
                      question.options.length === 0
                        ? m(msg("Type your answer"))
                        : m(msg("Or type a custom answer"))
                    }
                    onTextChanged={(change) =>
                      setUserInputCustomAnswer(props.threadRef, request, question, change.text)
                    }
                    layout={{
                      minHeight: 48,
                      maxHeight: 140,
                      height: undefined,
                      paddingLeft: 14,
                      paddingRight: 14,
                      paddingTop: 12,
                      paddingBottom: 12,
                      borderWidth: 1,
                    }}
                    style={{
                      background: theme.inputBackground,
                      cornerRadius: 16,
                      borderColor: theme.inputBorder,
                    }}
                  />
                ) : null}
              </View>
            );
          })}
          <Button
            label={
              request.questions.length === 1 ? m(msg("Submit answer")) : m(msg("Submit answers"))
            }
            fullWidth
            tone={answers ? "primary" : "secondary"}
            disabled={!props.canOperate || disabled || answers === null}
            onPress={() =>
              void submitUserInput(props.threadRef, request).then(
                (result) => result && alertUnsentAnswer(result),
              )
            }
          />
          {props.canOperate ? null : (
            <Text fontSize={12} color={theme.tertiary}>
              {m(msg("This connection cannot submit answers."))}
            </Text>
          )}
        </ScrollViewContent>
      </ScrollView>
    </ScreenBoundCard>
  );
}

// The row with the asker's name above the card, and the gap between them.
const TITLE_ROW_RESERVE = 40;

/** Re-renders on every frame of the nav bar and keyboard animations, so it holds nothing else. */
function ScreenBoundCard(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  const maxHeight = useCardMaxHeight(TITLE_ROW_RESERVE);
  return (
    <View
      layout={{ padding: 16, borderWidth: 1, maxHeight, flexShrink: 1 }}
      style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
    >
      {props.children}
    </View>
  );
}
