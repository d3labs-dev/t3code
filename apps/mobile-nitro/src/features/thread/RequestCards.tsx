import { useAtomValue } from "@effect/atom-react";
import { isPendingUserInputOptionSelected } from "@t3tools/client-runtime/state/pending-user-input";
import {
  APPROVAL_KIND_LABEL,
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import { textDirection, withTextDirectionMark } from "@t3tools/shared/textDirection";
import { msg, plural, part as gtPart } from "gt-i18n";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useKeyboardInset,
  View,
  type ViewProps,
  type ViewRef,
} from "nitro-ui-renderer";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/server.ts";
import {
  dismissUserInput,
  respondingRequestsAtom,
  respondToApproval,
  userInputDrafts,
  userInputDraftsAtom,
  useWaitingCardAnswer,
} from "../../state/threadRequests.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { BotChangeCard } from "../bots/BotCards.tsx";
import { RequestAsker } from "../bots/RequestAsker.tsx";
import { useScreenSize } from "./embedWidth.ts";
import { MarkdownImageLayoutContext, MessageMarkdown } from "./MessageMarkdown.tsx";
import { SavedCardAnswerNote } from "./SavedCardAnswerNote.tsx";

/** The record a request card shows; null until the thread's detail has loaded it. */
export function useRuntimeRequest(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) {
  return useAtomValue(
    environmentThreadDetails.threadAtom(scopeThreadRef(environmentId, threadId)),
    (thread) =>
      thread?.projection.runtimeRequests.find((request) => request.id === requestId) ?? null,
  );
}
const NOOP_SELECT = () => {};

const NO_LONGER_AVAILABLE = msg(
  "The provider process for this request is no longer available. Interrupt or restart the run to continue.",
);

/** The first line of the card below: who asks. */
export const CardSourceContext = createContext<ReactNode>(null);

export function Card(props: { readonly children: React.ReactNode }) {
  const theme = useTheme();
  const source = useContext(CardSourceContext);
  return (
    <View
      layout={{ gap: 10, padding: 16, borderWidth: 1 }}
      style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
    >
      {source}
      {props.children}
    </View>
  );
}

/** An answered request: a glyph and its one-line outcome. */
export function RequestOutcome(props: {
  readonly icon: string;
  readonly label: string;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const row = (
    <View
      layout={{
        minHeight: 36,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 4,
        paddingRight: 4,
      }}
    >
      <Icon name={props.icon} size={13} color={theme.iconSubtle} />
      <Text fontSize={14} color={theme.muted} numberOfLines={2} layout={{ flex: 1 }}>
        {props.label}
      </Text>
    </View>
  );
  return props.onPress === undefined ? row : <Pressable onPress={props.onPress}>{row}</Pressable>;
}

// A label aligns to the layout's direction, not its text's; every interface language is left to right.
const textAlignOf = (text: string) => (textDirection(text) === "rtl" ? "end" : undefined);

// Room for the lifted preview's rounded corners, taken back so the card's layout stays the same.
// No more than the 6pt gap under the Open button, whose taps it would take.
const COPY_LINK_LAYOUT = { padding: 6, margin: -6 } as const;

/** Long press copies a link its text shows: Nitro's Text cannot be selected. No links, no menu. */
export function CopyLinkMenu(props: {
  readonly links: () => ReadonlyArray<string>;
  readonly children: React.ReactNode;
}) {
  return (
    <ContextMenu
      items={() =>
        props.links().map((link, _index, links) => ({
          id: link,
          title: mNow(msg("Copy link")),
          systemImage: "link",
          ...(links.length > 1 ? { subtitle: link } : {}),
        }))
      }
      onSelect={copyText}
      layout={COPY_LINK_LAYOUT}
    >
      {props.children}
    </ContextMenu>
  );
}

export function RequestTitle(props: {
  readonly title: string;
  readonly detail?: string;
  /** The links in `detail` that a long press on it offers to copy. */
  readonly detailLinks?: () => ReadonlyArray<string>;
  readonly singleLine?: boolean;
}) {
  const theme = useTheme();
  const detail = props.detail?.trim() ? (
    <Text fontSize={14} lineHeight={20} color={theme.muted} textAlign={textAlignOf(props.detail)}>
      {withTextDirectionMark(props.detail)}
    </Text>
  ) : null;
  return (
    <View layout={{ gap: 4 }}>
      <Text
        fontSize={16}
        fontWeight="bold"
        color={theme.foreground}
        numberOfLines={props.singleLine ? 1 : 0}
        textAlign={textAlignOf(props.title)}
      >
        {withTextDirectionMark(props.title)}
      </Text>
      {detail !== null && props.detailLinks !== undefined ? (
        <CopyLinkMenu links={props.detailLinks}>{detail}</CopyLinkMenu>
      ) : (
        detail
      )}
    </View>
  );
}

export function RequestError(props: { readonly message: string | null }) {
  const theme = useTheme();
  return props.message === null ? null : (
    <Text fontSize={14} color={theme.danger}>
      {props.message}
    </Text>
  );
}

export function RequestNote(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={12} lineHeight={17} color={theme.muted}>
      {props.children}
    </Text>
  );
}

/** A single-line field in a request card or sheet. Its text is the caller's to keep. */
export function RequestField(props: {
  readonly placeholder: string;
  readonly defaultValue?: string;
  readonly editable: boolean;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  return (
    <TextInput
      placeholder={props.placeholder}
      defaultValue={props.defaultValue ?? ""}
      onTextChanged={(change) => props.onChange(change.text)}
      onBeforeTextChange={(edit) => (props.editable ? edit.proposedText : edit.text)}
      layout={{
        height: 48,
        paddingLeft: 14,
        paddingRight: 14,
        borderWidth: 1,
      }}
      style={{
        background: theme.inputBackground,
        cornerRadius: 16,
        borderColor: theme.inputBorder,
      }}
    />
  );
}

/** apps/mobile's PendingApprovalCard: what the agent asks to do and the provider's choices. */
export function PendingApprovalCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly approval: ThreadPendingApproval;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { approval } = props;
  const canRememberApproval = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthSettingsWriteScope,
  );
  const canOperate = !useEnvironmentScopeDenied(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const responding = useAtomValue(respondingRequestsAtom)[approval.requestId] === true;
  const saved = useWaitingCardAnswer(props.threadRef.environmentId, approval.requestId);
  const [explanationOpen, setExplanationOpen] = useState(false);
  const options: ReadonlyArray<ProviderApprovalOption> = approval.options ?? [
    { decision: "accept", label: m(msg("Allow once")) },
    { decision: "acceptForSession", label: m(msg("Allow session")) },
    {
      decision: "decline",
      label: m(msg({ context: "verb, rejects the approval request" })`Decline`),
    },
  ];
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = approval.responseCapability === "live";
  if (approval.botChange) {
    return (
      <BotChangeCard
        environmentId={props.threadRef.environmentId}
        change={approval.botChange}
        problem={
          !canRespond
            ? m(NO_LONGER_AVAILABLE)
            : canOperate
              ? null
              : m(msg("This connection cannot respond to approvals."))
        }
        busy={responding}
        saved={saved}
        onRespond={(decision) =>
          void respondToApproval(props.threadRef, approval.requestId, decision)
        }
      />
    );
  }
  const { pushHooks } = approval;
  const detail = !pushHooks && approval.detail ? approvalTextParts(approval.detail) : null;
  const detailText = (parts: ReadonlyArray<{ readonly text: string }>) =>
    parts.map((part) => part.text).join("");
  return (
    <Card>
      <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
        {pushHooks
          ? m(PUSH_HOOKS_APPROVAL_QUESTION)
          : (approval.appName ?? m(APPROVAL_KIND_LABEL[approval.requestKind]))}
      </Text>
      {pushHooks ? (
        <View layout={{ gap: 6 }}>
          {pushHooksApprovalRows(pushHooks, m).map((row) => (
            <View key={`${row.label}:${row.code}`} layout={{ gap: 2 }}>
              <Text fontSize={12} color={theme.muted}>
                {row.label}
              </Text>
              <Text fontSize={14} lineHeight={20} color={theme.foreground}>
                {row.name ? `${row.name}  ${row.code}` : row.code}
              </Text>
            </View>
          ))}
        </View>
      ) : detail ? (
        <>
          <ApprovalTextScroll text={detailText(detail.parts)} />
          {detail.hiddenLength > 0 ? (
            <>
              <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
                {m(
                  msg`${plural({ count: detail.hiddenLength }, { one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`, other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.` })} The text ends with:`,
                )}
              </Text>
              <ApprovalTextScroll text={detailText(detail.tail)} />
            </>
          ) : null}
        </>
      ) : null}
      {approval.reason ? (
        <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
          {approval.reason}
        </Text>
      ) : null}
      {approval.fullAccessOverride ? (
        <Pressable onPress={() => setExplanationOpen((open) => !open)} layout={{ gap: 4 }}>
          <Text fontSize={12} fontWeight="bold" color={theme.secondary}>
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </Text>
          {explanationOpen ? (
            <Text fontSize={12} lineHeight={18} color={theme.muted}>
              {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {canRespond ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {m(NO_LONGER_AVAILABLE)}
        </Text>
      )}
      {warning ? (
        <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
          {warning}
        </Text>
      ) : null}
      <SavedCardAnswerNote saved={saved} />
      <View layout={{ gap: 8 }}>
        {options
          .filter((option) => option.scope !== "project" || canRememberApproval)
          .map((option) => (
            <Button
              key={option.decision}
              label={option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
              tone={
                option.decision === "accept"
                  ? "primary"
                  : option.decision === "decline"
                    ? "danger"
                    : "secondary"
              }
              disabled={!canRespond || responding || !canOperate}
              onPress={() =>
                void respondToApproval(props.threadRef, approval.requestId, option.decision)
              }
              fullWidth
            />
          ))}
      </View>
      {canOperate ? null : (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("This connection cannot respond to approvals."))}
        </Text>
      )}
    </Card>
  );
}

function ApprovalTextScroll(props: { readonly text: string }) {
  const theme = useTheme();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ flex: undefined, maxHeight: 160 }}
    >
      <ScrollViewContent>
        <Text fontSize={14} lineHeight={20} color={theme.secondary}>
          {props.text}
        </Text>
      </ScrollViewContent>
    </ScrollView>
  );
}

export function StopOverlay(props: { readonly onStop: () => void }) {
  const m = useMessages();
  return (
    <MenuOverlay
      items={[]}
      onSelect={NOOP_SELECT}
      accessibilityTitle={m(msg({ context: "verb, button" })`Stop`)}
      onPress={props.onStop}
    />
  );
}

/**
 * The question the composer answers: its options, an arrow that folds it to one line and gives the
 * composer back to messages, and a dismiss button. A tap on an option only selects it.
 */
export function PendingUserInputCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly questionIndex: number;
  readonly folded: boolean;
  readonly optionsDisabled: boolean;
  /** Without it the card stays as it is. */
  readonly onFoldedChange: ((folded: boolean) => void) | undefined;
  readonly onPreviousQuestion: () => void;
  readonly onSelectOption: (question: ThreadUserInputQuestion, value: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { request, questionIndex, folded, onFoldedChange } = props;
  const headerRef = useRef<ViewRef>(null);
  const drafts = userInputDrafts(useAtomValue(userInputDraftsAtom), props.threadRef, request);
  const canOperate = !useEnvironmentScopeDenied(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const responding = useAtomValue(respondingRequestsAtom)[request.requestId] === true;
  const saved = useWaitingCardAnswer(props.threadRef.environmentId, request.requestId);
  const canRespond = request.responseCapability !== "not_resumable";
  const disabled = !canRespond || responding || props.optionsDisabled;
  const count = request.questions.length;
  const question = request.questions[questionIndex];
  if (question === undefined) return null;
  const heading = question.header.trim();
  const asked = question.question.trim().split("\n").at(-1) || heading;
  const showsPrevious = !folded && questionIndex > 0;
  const header = (
    <View
      ref={headerRef}
      layout={{ flexDirection: "row", alignItems: "center", paddingLeft: showsPrevious ? 0 : 16 }}
    >
      {showsPrevious ? (
        <CardHeaderButton
          icon="chevron.left"
          label={m(msg("Previous question"))}
          disabled={responding}
          onPress={props.onPreviousQuestion}
        />
      ) : null}
      {folded ? <RequestAsker threadRef={props.threadRef} /> : null}
      <Text
        fontSize={13}
        color={folded ? theme.foreground : theme.muted}
        numberOfLines={1}
        layout={{ flex: 1, paddingLeft: folded ? 8 : 0 }}
      >
        {folded ? asked : heading}
      </Text>
      {count > 1 ? (
        <Text fontSize={12} color={theme.muted} layout={{ paddingLeft: 8 }}>
          {`${questionIndex + 1}/${count}`}
        </Text>
      ) : null}
      {onFoldedChange ? (
        <CardHeaderButton
          icon={folded ? "chevron.up" : "chevron.down"}
          label={
            folded
              ? m(
                  msg`${plural({ count }, { one: gtPart`Expand user input, ${{ count }} question`, other: gtPart`Expand user input, ${{ count }} questions` })}`,
                )
              : m(msg("Collapse user input"))
          }
          onPress={() => onFoldedChange(!folded)}
        />
      ) : null}
      {request.dismissible ? (
        <CardHeaderButton
          icon="xmark"
          label={m(msg("Dismiss without answering"))}
          disabled={responding}
          onPress={() => void dismissUserInput(props.threadRef, request)}
        />
      ) : null}
    </View>
  );
  const cardStyle = { background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border };
  if (folded) {
    return (
      <View layout={{ borderWidth: 1 }} style={cardStyle}>
        {header}
      </View>
    );
  }

  const hint = question.multiSelect ? m(msg("Select all that apply")) : null;
  return (
    <ScreenBoundCard style={cardStyle}>
      {header}
      <ScrollView
        key={question.id}
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        layout={{ flex: undefined, flexShrink: 1 }}
      >
        <ScrollViewContent layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 8 }}>
          <QuestionLayout
            header={headerRef}
            text={<MessageMarkdown threadRef={props.threadRef} text={question.question} />}
          >
            {canRespond ? null : (
              <Text fontSize={14} lineHeight={20} color={theme.muted}>
                {m(NO_LONGER_AVAILABLE)}
              </Text>
            )}
            {hint ? (
              <Text fontSize={13} color={theme.secondary}>
                {hint}
              </Text>
            ) : null}
            {question.options.map((option) => {
              const value = option.value ?? option.label.trim();
              const selected = isPendingUserInputOptionSelected(
                question,
                drafts[question.id],
                value,
              );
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
                      minHeight: 44,
                      gap: 12,
                      paddingTop: 6,
                      paddingBottom: 6,
                    }}
                    style={{ opacity: disabled ? 0.45 : 1 }}
                  >
                    <OptionMark selected={selected} multiSelect={question.multiSelect} />
                    <View layout={{ flex: 1, gap: 2 }}>
                      <Text
                        fontSize={16}
                        fontWeight="medium"
                        color={theme.foreground}
                        numberOfLines={0}
                      >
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
                    {disabled ? null : (
                      <MenuOverlay
                        items={[]}
                        onSelect={NOOP_SELECT}
                        accessibilityTitle={hint ? [selection, hint].join(". ") : selection}
                        onPress={() => props.onSelectOption(question, value)}
                      />
                    )}
                  </View>
                  {option.preview ? (
                    <View layout={{ paddingLeft: 32, paddingBottom: 8 }}>
                      <MessageMarkdown threadRef={props.threadRef} text={option.preview} />
                    </View>
                  ) : null}
                </View>
              );
            })}
            {canOperate ? null : (
              <Text fontSize={12} color={theme.tertiary}>
                {m(msg("This connection cannot submit answers."))}
              </Text>
            )}
          </QuestionLayout>
        </ScrollViewContent>
      </ScrollView>
      {saved === null ? null : (
        <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 4 }}>
          <SavedCardAnswerNote saved={saved} />
        </View>
      )}
    </ScreenBoundCard>
  );
}

function CardHeaderButton(props: {
  readonly icon: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
      <Icon name={props.icon} size={14} color={props.disabled ? theme.tertiary : theme.icon} />
      {props.disabled ? null : (
        <MenuOverlay
          items={[]}
          onSelect={NOOP_SELECT}
          accessibilityTitle={props.label}
          onPress={props.onPress}
        />
      )}
    </View>
  );
}

function OptionMark(props: { readonly selected: boolean; readonly multiSelect: boolean }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        width: 20,
        height: 20,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: props.selected ? 0 : 1.5,
      }}
      style={{
        cornerRadius: props.multiSelect ? 6 : 10,
        borderColor: theme.iconMuted,
        ...(props.selected ? { background: theme.primary } : {}),
      }}
    >
      {props.selected ? <Icon name="checkmark" size={12} color={theme.primaryForeground} /> : null}
    </View>
  );
}

// The composer pill at its largest, its bottom gutter, and the gaps around the card.
const COMPOSER_RESERVE = 96;
const MIN_CARD_HEIGHT = 200;
// Card padding, border and the gaps around the question text and its answers.
const QUESTION_CARD_SPACING = 24;
const QUESTION_TEXT_MIN_HEIGHT = 80;

const CardMaxHeightContext = createContext(0);

/** A long question scrolls in the room its answers leave, so they stay in view. */
function QuestionLayout(props: {
  readonly text: React.ReactNode;
  readonly header: React.RefObject<ViewRef | null>;
  readonly children: React.ReactNode;
}) {
  const { header } = props;
  const cardMaxHeight = useContext(CardMaxHeightContext);
  const answers = useRef<ViewRef>(null);
  const [reserved, setReserved] = useState(0);
  // Nitro views report no layout events, so read the native frames after each commit.
  const measure = useCallback(() => {
    const frame = requestAnimationFrame(() => {
      if (answers.current === null || header.current === null) return;
      setReserved(answers.current.getFrame().height + header.current.getFrame().height);
    });
    return () => cancelAnimationFrame(frame);
  }, [header]);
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
            cardMaxHeight - reserved - QUESTION_CARD_SPACING,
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

/** Re-renders on every frame of the nav bar and keyboard animations, so call it from a thin wrapper. */
export function useCardMaxHeight() {
  const { height } = useScreenSize();
  const insets = useSafeArea("top");
  const covered = useBottomInset() + useKeyboardInset();
  return Math.max(MIN_CARD_HEIGHT, height - insets.top - covered - COMPOSER_RESERVE);
}

/**
 * A Card that stops below the navigation bar instead of growing under it. Reads the top inset
 * here so the nav bar's per-frame minimize animation re-renders only this wrapper.
 */
function ScreenBoundCard(props: {
  readonly style: ViewProps["style"];
  readonly children: React.ReactNode;
}) {
  const maxHeight = useCardMaxHeight();
  return (
    <View layout={{ borderWidth: 1, maxHeight }} style={props.style}>
      <CardMaxHeightContext value={maxHeight}>{props.children}</CardMaxHeightContext>
    </View>
  );
}
