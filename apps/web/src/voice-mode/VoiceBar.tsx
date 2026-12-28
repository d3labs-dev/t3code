import { voiceMic, type VoiceTalkView } from "@t3tools/client-runtime/voice-bar";
import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { HandIcon, MicIcon, MicOffIcon, SquareIcon, XIcon } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { BotAvatar } from "../components/bots/BotAvatar";
import { composerMainSurfaceClassName } from "../components/chat/ComposerSurface";
import {
  ComposerDictationLevel,
  resolveSpeechPresentation,
} from "../components/chat/ComposerSpeechButton";
import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { VoiceWaveform } from "../components/chat/VoiceInputPill";
import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import type { ProviderInstanceEntry } from "../providerInstances";
import { readAloudController } from "../speech/readAloud";
import { useBotForThread } from "../state/bots";
import { rememberMicMode } from "./micMode";
import { pressToTalk, releaseToSend } from "./useVoiceBar";
import {
  disableVoiceMode,
  dispatch,
  toggleVoiceMode,
  voiceModeTakesEscape,
} from "./voiceModeStore";

function statusText(
  gt: ReturnType<typeof useGT>,
  view: VoiceTalkView,
  speech: VoiceInputState["phase"],
  reading: "loading" | "playing" | null,
) {
  if (reading === "loading") return gt`Preparing to speak`;
  if (reading === "playing") return gt({ context: "voice bar status" })`Speaking`;
  if (speech === "recording") return gt({ context: "voice bar status" })`Listening`;
  if (speech === "transcribing" || speech === "post-processing" || view.phase === "sending")
    return gt({ context: "voice bar status" })`Sending`;
  if (view.held || speech === "preparing") return gt`Opening the microphone`;
  switch (view.phase) {
    case "working":
      return gt({ context: "voice bar status, the agent is working" })`Working`;
    case "speaking":
      return gt`Preparing to speak`;
    case "paused":
      switch (view.reason) {
        case "approval":
          return gt`Waiting for your permission on the screen`;
        case "input":
          return gt`Waiting for your answer`;
        case "failed":
          return gt`The turn failed`;
        case "interrupted":
          return gt`The turn stopped`;
      }
    default:
      return view.mic.mode === "open" && view.mic.muted
        ? gt({ context: "voice bar status, the microphone is off" })`Muted`
        : gt({ context: "voice bar status, waiting for the person to talk" })`Ready`;
  }
}

function HoldToTalk(props: {
  readonly held: boolean;
  readonly recording: boolean;
  readonly disabled: boolean;
  readonly shortcutLabel: string | null;
}) {
  const gt = useGT();
  const button = useRef<HTMLButtonElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the bar takes the message box's place, so its key takes the focus the box had
  useEffect(() => button.current?.focus({ preventScroll: true }), []);
  return (
    <SharedTooltipTrigger
      render={
        <Button
          ref={button}
          type="button"
          size="sm-pill"
          variant={props.held ? "secondary" : "default"}
          aria-pressed={props.held}
          disabled={props.disabled}
          onPointerDown={(event: PointerEvent<HTMLButtonElement>) => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            pressToTalk();
          }}
          onLostPointerCapture={releaseToSend}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key !== " ") return;
            event.preventDefault();
            if (!event.repeat) pressToTalk();
          }}
          onKeyUp={(event: KeyboardEvent) => {
            if (event.key === " ") releaseToSend();
          }}
          onBlur={() => {
            if (props.held) releaseToSend();
          }}
          onContextMenu={(event) => event.preventDefault()}
        />
      }
      label={
        props.shortcutLabel
          ? gt`Hold this button, Space, or ${{ shortcut: props.shortcutLabel }}. Let go to send.`
          : gt`Hold this button or Space. Let go to send.`
      }
    >
      <HandIcon />
      {props.held && props.recording ? gt`Let go to send` : gt`Hold to talk`}
    </SharedTooltipTrigger>
  );
}

function BarAction(props: {
  readonly label: string;
  /** The words on the button; without them it shows only its icon. */
  readonly text?: string;
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size={props.text ? "sm-pill" : "icon-sm-pill"}
          variant={props.text ? "outline" : props.pressed ? "secondary" : "ghost"}
          aria-label={props.text ? undefined : props.label}
          aria-pressed={props.pressed}
          disabled={props.disabled}
          onClick={props.onClick}
        />
      }
      label={props.label}
    >
      {props.children}
      {props.text}
    </SharedTooltipTrigger>
  );
}

function SpeakingLevel() {
  const [level, setLevel] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the playing audio's loudness, which only the player reports
  useEffect(() => readAloudController.subscribeLevel(setLevel), []);
  return <VoiceWaveform level={level} />;
}

/** The message box while voice mode is on: who is talking, what they are doing, and the controls. */
export function VoiceBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly view: VoiceTalkView;
  /** Who answers in a thread that is not a Bot's chat. */
  readonly provider: ProviderInstanceEntry | null;
  readonly speech: VoiceInputState;
  /** Which draft the microphone level belongs to. */
  readonly ownerKey: string;
  /** Text already in the message box, which goes out with the next spoken words. */
  readonly draft: string;
  /** The request on screen takes no words of one's own, or nothing can be sent now. */
  readonly talkDisabled: boolean;
  readonly shortcutLabel: string | null;
  readonly onEnded: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { view, speech, provider } = props;
  const bot = useBotForThread(props.threadRef);
  const readAloud = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const reading =
    readAloud.status === "loading" || readAloud.status === "playing" ? readAloud.status : null;
  const waitingForAnswer = view.phase === "paused" && view.reason === "input";
  const waitingForPermission = view.phase === "paused" && view.reason === "approval";
  const resumable =
    view.phase === "paused" && (view.reason === "failed" || view.reason === "interrupted");
  const { mic } = view;
  const muted = mic.mode === "open" && mic.muted;
  const recording = speech.phase === "recording";
  return (
    <div
      role="group"
      aria-label={gt`Voice mode`}
      data-voice-bar={view.phase}
      className={composerMainSurfaceClassName()}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
          {bot ? (
            <BotAvatar icon={bot.bot.icon} color={bot.bot.color} owner={bot} size="lg" />
          ) : provider ? (
            <ProviderInstanceIcon
              driverKind={provider.driverKind}
              displayName={provider.displayName}
              acpRegistryAgentId={provider.acpRegistryAgentId}
              acpRegistryIconUrl={provider.acpRegistryIconUrl}
              className="size-7 shrink-0"
              iconClassName="size-6"
            />
          ) : null}
          <div className="flex min-w-0 flex-col">
            <span dir="auto" className="truncate text-sm font-medium text-foreground">
              {bot?.bot.name ?? provider?.displayName ?? gt`Agent`}
            </span>
            <span role="status" className="truncate text-xs text-muted-foreground">
              {speech.phase === "error"
                ? resolveSpeechPresentation(speech, null, m).status
                : statusText(gt, view, speech.phase, reading)}
            </span>
          </div>
          <div className="flex h-5 min-w-12 flex-1 items-center">
            {recording ? (
              <ComposerDictationLevel size="compact" ownerKey={props.ownerKey} live />
            ) : reading ? (
              <SpeakingLevel />
            ) : null}
          </div>
        </div>
        <div className="ms-auto flex items-center gap-2">
          <ToggleGroup
            aria-label={gt`Microphone`}
            value={[mic.mode]}
            onValueChange={(value) => {
              const mode = value[0];
              if (mode !== "hold" && mode !== "open") return;
              rememberMicMode(mode);
              dispatch({ type: "mic", at: Date.now(), mic: voiceMic(mode) });
            }}
          >
            <Toggle value="hold">{gt({ context: "hold to talk, a mode" })`Hold`}</Toggle>
            <Toggle value="open">{gt`Open mic`}</Toggle>
          </ToggleGroup>
          {resumable ? (
            <Button
              type="button"
              size="sm-pill"
              variant="secondary"
              onClick={() => toggleVoiceMode(props.threadRef)}
            >
              {gt({ context: "verb, resumes voice mode" })`Resume`}
            </Button>
          ) : null}
          {mic.mode === "hold" || waitingForAnswer ? (
            <HoldToTalk
              held={view.held}
              recording={recording}
              disabled={props.talkDisabled || waitingForPermission}
              shortcutLabel={props.shortcutLabel}
            />
          ) : (
            <BarAction
              label={muted ? gt`Unmute the microphone` : gt`Mute the microphone`}
              pressed={muted}
              onClick={() =>
                dispatch({ type: "mic", at: Date.now(), mic: { mode: "open", muted: !muted } })
              }
            >
              {muted ? <MicOffIcon /> : <MicIcon />}
            </BarAction>
          )}
          <BarAction
            label={gt`Stop the voice. The work goes on.`}
            text={gt({ context: "verb, stops the voice" })`Interrupt`}
            disabled={reading === null}
            onClick={() => {
              if (!voiceModeTakesEscape(props.threadRef)) readAloudController.stop();
            }}
          >
            <SquareIcon className="fill-current" />
          </BarAction>
          <BarAction
            label={gt`End voice mode. The work goes on.`}
            text={gt({ context: "verb, ends voice mode" })`End`}
            onClick={() => {
              disableVoiceMode(props.threadRef);
              props.onEnded();
            }}
          >
            <XIcon />
          </BarAction>
        </div>
        {props.draft.trim() ? (
          <p dir="auto" className="w-full truncate text-sm text-foreground">
            {props.draft}
          </p>
        ) : null}
      </div>
    </div>
  );
}
