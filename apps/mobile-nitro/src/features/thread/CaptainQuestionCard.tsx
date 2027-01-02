import { useAtomValue } from "@effect/atom-react";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  View,
  type ViewRef,
} from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  respondingRequestsAtom,
  selectUserInputOption,
  setUserInputCustomAnswer,
  submitUserInput,
  userInputDrafts,
  userInputDraftsAtom,
} from "../../state/threadRequests.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { useScreenSize } from "./embedWidth.ts";
import { MarkdownImageLayoutContext, MessageMarkdown } from "./MessageMarkdown.tsx";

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
  const footer = useRef<ViewRef>(null);
  const drafts = userInputDrafts(useAtomValue(userInputDraftsAtom), props.threadRef, request);
  const responding = useAtomValue(respondingRequestsAtom)[request.requestId] === true;
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const canRespond = request.responseCapability !== "not_resumable";
  const disabled = !canRespond || responding;

  return (
    <ScreenBoundCard>
      {canRespond ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {props.staleNote}
        </Text>
      )}
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        layout={{ flex: undefined, flexShrink: 1 }}
      >
        <ScrollViewContent layout={{ gap: 10 }}>
          {request.questions.map((question, index) => {
            const draft = drafts[question.id];
            const hint = question.multiSelect ? m(msg("Select all that apply")) : null;
            return (
              <QuestionLayout
                key={question.id}
                footer={footer}
                hasNext={index < request.questions.length - 1}
                text={<MessageMarkdown threadRef={props.threadRef} text={question.question} />}
              >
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
              </QuestionLayout>
            );
          })}
        </ScrollViewContent>
      </ScrollView>
      <View ref={footer} layout={{ gap: 10 }}>
        <Button
          label={
            request.questions.length === 1 ? m(msg("Submit answer")) : m(msg("Submit answers"))
          }
          fullWidth
          tone={answers ? "primary" : "secondary"}
          disabled={!props.canOperate || disabled || answers === null}
          onPress={() => void submitUserInput(props.threadRef, request)}
        />
        {props.canOperate ? null : (
          <Text fontSize={12} color={theme.tertiary}>
            {m(msg("This connection cannot submit answers."))}
          </Text>
        )}
      </View>
    </ScreenBoundCard>
  );
}

// The composer pill at its largest, the header above the card and some of the chat.
const CARD_RESERVE = 260;
const MIN_CARD_HEIGHT = 200;
// Card padding, border and the gaps around the question text and the footer.
const QUESTION_CARD_SPACING = 56;
const QUESTION_TEXT_MIN_HEIGHT = 80;
const NEXT_QUESTION_PEEK = 40;

const CardMaxHeightContext = createContext(0);

/** A long question scrolls in the room its answers leave, so they stay in view. */
function QuestionLayout(props: {
  readonly text: React.ReactNode;
  readonly footer: React.RefObject<ViewRef | null>;
  readonly hasNext: boolean;
  readonly children: React.ReactNode;
}) {
  const { footer } = props;
  const cardMaxHeight = useContext(CardMaxHeightContext);
  const answers = useRef<ViewRef>(null);
  const [reserved, setReserved] = useState(0);
  // Nitro views report no layout events, so read the native frames after each commit.
  const measure = useCallback(() => {
    const frame = requestAnimationFrame(() => {
      if (answers.current === null || footer.current === null) return;
      setReserved(answers.current.getFrame().height + footer.current.getFrame().height);
    });
    return () => cancelAnimationFrame(frame);
  }, [footer]);
  useEffect(() => measure());
  return (
    <View layout={{ gap: 8, paddingTop: 4 }}>
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        layout={{
          flex: undefined,
          maxHeight: Math.max(
            QUESTION_TEXT_MIN_HEIGHT,
            cardMaxHeight -
              reserved -
              QUESTION_CARD_SPACING -
              (props.hasNext ? NEXT_QUESTION_PEEK : 0),
          ),
        }}
      >
        <ScrollViewContent>{props.text}</ScrollViewContent>
      </ScrollView>
      <View ref={answers} layout={{ gap: 8 }}>
        <MarkdownImageLayoutContext value={measure}>{props.children}</MarkdownImageLayoutContext>
      </View>
    </View>
  );
}

/**
 * A Card that stops below the navigation bar instead of growing under it. Reads the top inset
 * here so the nav bar's per-frame minimize animation re-renders only this wrapper.
 */
function ScreenBoundCard(props: { readonly children: React.ReactNode }) {
  const theme = useTheme();
  const { height } = useScreenSize();
  const insets = useSafeArea("top");
  const bottomInset = useBottomInset();
  const maxHeight = Math.max(MIN_CARD_HEIGHT, height - insets.top - bottomInset - CARD_RESERVE);
  return (
    <View
      layout={{ gap: 10, padding: 16, borderWidth: 1, maxHeight }}
      style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
    >
      <CardMaxHeightContext value={maxHeight}>{props.children}</CardMaxHeightContext>
    </View>
  );
}
