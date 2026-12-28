import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  READ_ALOUD_SPEEDS,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useState, useSyncExternalStore } from "react";

import { type MessageResolver, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import {
  cancelReadAloudModelDownload,
  downloadReadAloudModel,
  readAloudModelsAtom,
  removeReadAloudModel,
  saveReadAloudSettings,
} from "../../state/readAloud.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { voiceConnectionAtom } from "../../state/voice.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuRow } from "../../ui/MenuRow.tsx";
import { readAloudController } from "../readAloud/playback.ts";
import { ActionRow, ChoiceRow, ConfirmRow, Note, SettingsPage } from "./controls.tsx";

type VoiceModel = SpeechSynthesisCatalog["models"][number];

const PREVIEW_ID = "preview";

function changeSettings(patch: Partial<ReadAloudSettings>) {
  readAloudController.stop();
  saveReadAloudSettings(patch);
}

function modelSummary(model: VoiceModel, m: MessageResolver): string {
  const languages = model.languages ?? [];
  return [
    languages.length > 3
      ? m(
          msg`${plural({ count: languages.length }, { one: part`${{ count: languages.length }} language`, other: part`${{ count: languages.length }} languages` })}`,
        )
      : languages.join(", ").toUpperCase(),
    model.description,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function ReadAloudScreen() {
  const m = useMessages();
  const settings = useAtomValue(preferencesAtom, (preferences) => preferences.readAloud);
  const presentations = [...useAtomValue(environmentPresentations.presentationsAtom).values()];
  const environmentId = settings.provider === "local" ? settings.environmentId : null;

  useEffect(
    () => () => {
      if (readAloudController.getSnapshot().id === PREVIEW_ID) readAloudController.stop();
    },
    [],
  );

  return (
    <SettingsPage>
      <GroupedSection
        title={m(msg("Make the voice on"))}
        footer={m(
          msg("The computer you pick makes the voice. Your replies aren’t sent anywhere else."),
        )}
      >
        {presentations.map((presentation) => (
          <EnvironmentRow
            key={presentation.entry.target.environmentId}
            presentation={presentation}
            selected={presentation.entry.target.environmentId === environmentId}
          />
        ))}
      </GroupedSection>
      {environmentId === null ? null : (
        <VoiceSections key={environmentId} environmentId={environmentId} settings={settings} />
      )}
    </SettingsPage>
  );
}

function EnvironmentRow(props: {
  readonly presentation: EnvironmentPresentation;
  readonly selected: boolean;
}) {
  const m = useMessages();
  const { environmentId, label } = props.presentation.entry.target;
  const usable = useAtomValue(voiceConnectionAtom(environmentId)) !== null;
  return (
    <ChoiceRow
      title={label}
      selected={props.selected}
      disabled={!usable}
      {...(usable
        ? {}
        : {
            description:
              props.presentation.connection.phase === "connected"
                ? m(msg("Not available on this environment"))
                : m(msg("Not connected")),
          })}
      onPress={() => {
        if (props.selected) return;
        changeSettings({ provider: "local", environmentId, model: "", voice: "" });
      }}
    />
  );
}

function VoiceSections(props: {
  readonly environmentId: EnvironmentId;
  readonly settings: ReadAloudSettings;
}) {
  const { environmentId, settings } = props;
  const m = useMessages();
  const format = new Intl.NumberFormat(useFormattingLocale());
  const catalogAtom = readAloudModelsAtom(environmentId);
  const result = useAtomValue(catalogAtom);
  const refresh = useAtomRefresh(catalogAtom);
  const catalog = AsyncResult.getOrElse(result, () => null);
  const modelId = settings.model || (catalog?.defaultModel ?? "");
  const model = catalog?.models.find((entry) => entry.id === modelId);

  if (catalog === null || catalog.models.length === 0) {
    const failed = AsyncResult.isFailure(result);
    return (
      <GroupedSection title={m(msg("Voice"))}>
        <ActionRow
          icon="arrow.clockwise"
          title={failed ? m(msg("Could not load models · Retry")) : m(msg("Loading models…"))}
          problem={catalog?.error}
          disabled={!failed && catalog?.error === undefined}
          onPress={refresh}
        />
      </GroupedSection>
    );
  }

  return (
    <>
      <GroupedSection
        title={m(msg("Voice"))}
        {...(model === undefined ? {} : { footer: modelSummary(model, m) })}
      >
        <MenuRow
          title={m(msg({ context: "text-to-speech model setting" })`Model`)}
          value={modelId}
          choices={catalog.models.map(({ id, name }) => ({ value: id, label: name }))}
          onSelect={(id) => changeSettings({ model: id, voice: "" })}
        />
        {model === undefined ? null : (
          <ModelInstallRows
            key={model.id}
            environmentId={environmentId}
            model={model}
            onChanged={refresh}
          />
        )}
      </GroupedSection>
      <GroupedSection>
        <MenuRow
          title={m(msg({ context: "the speaker voice used to read text aloud" })`Voice`)}
          value={settings.voice}
          choices={[
            { value: "", label: m(msg({ context: "default voice" })`Default`) },
            ...(model?.voices ?? []).map((voice) => ({
              value: voice,
              label: model?.voiceNames?.[voice] ?? voice,
            })),
          ]}
          onSelect={(voice) => changeSettings({ voice })}
        />
        <MenuRow
          title={m(msg("Speed"))}
          value={settings.speed}
          choices={READ_ALOUD_SPEEDS.map((speed) => ({
            value: speed,
            label: m(msg`${{ speed: format.format(speed) }}×`),
          }))}
          onSelect={(speed) => changeSettings({ speed })}
        />
        {model?.install === undefined || model.install.state === "installed" ? (
          <PreviewRow settings={settings} />
        ) : null}
      </GroupedSection>
    </>
  );
}

function PreviewRow(props: { readonly settings: ReadAloudSettings }) {
  const m = useMessages();
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const previewing = state.id === PREVIEW_ID && state.status !== "error";
  return (
    <ActionRow
      icon={previewing ? "stop.fill" : "play.fill"}
      title={previewing ? m(msg("Stop preview")) : m(msg("Play preview"))}
      problem={state.id === PREVIEW_ID ? state.error : undefined}
      onPress={() => {
        if (previewing) readAloudController.stop();
        else {
          void readAloudController.start(
            PREVIEW_ID,
            m(msg("This is T3 Code. Your agent’s response is ready to read aloud.")),
            props.settings,
          );
        }
      }}
    />
  );
}

/** Downloads the chosen model to the computer, or deletes it from there. */
function ModelInstallRows(props: {
  readonly environmentId: EnvironmentId;
  readonly model: VoiceModel;
  readonly onChanged: () => void;
}) {
  const { model, onChanged } = props;
  const m = useMessages();
  const connection = useAtomValue(voiceConnectionAtom(props.environmentId));
  const canManage = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const [requested, setRequested] = useState(false);
  const [problem, setProblem] = useState<string>();
  const { install } = model;
  const downloading =
    requested || install?.state === "downloading" || install?.state === "verifying";

  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(onChanged, 1_000);
    return () => clearInterval(timer);
  }, [downloading, onChanged]);

  if (install === undefined || connection === null) return null;

  const run = async <A, E>(
    command: AtomCommand<{ readonly prepared: typeof connection; readonly modelId: string }, A, E>,
  ) => {
    setProblem(undefined);
    const result = await runAtomCommand(appAtomRegistry, command, {
      prepared: connection,
      modelId: model.id,
    });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setProblem(errorDisplayMessage(failure) ?? String(failure));
    }
    onChanged();
  };
  const download = async () => {
    setRequested(true);
    await run(downloadReadAloudModel);
    setRequested(false);
  };

  const row = downloading ? (
    <ActionRow
      icon="xmark.circle"
      title={m(msg("Cancel download"))}
      line={
        install.state === "verifying"
          ? m(msg("Verifying…"))
          : m(
              msg`Downloading ${{ percent: speechModelDownloadPercent(install.downloaded ?? 0, install.size) }}%`,
            )
      }
      disabled={!canManage}
      onPress={() => void run(cancelReadAloudModelDownload)}
    />
  ) : install.state === "installed" ? (
    <ConfirmRow
      icon="trash"
      title={m(msg({ context: "verb" })`Delete`)}
      confirmTitle={m(msg`Delete ${{ model: model.name }}?`)}
      disabled={!canManage}
      destructive
      onConfirm={() => void run(removeReadAloudModel)}
    />
  ) : (
    <ActionRow
      icon="arrow.down.circle"
      title={m(msg`Download ${{ name: model.name }}`)}
      line={formatBytes(install.size)}
      disabled={!canManage}
      onPress={() => void download()}
    />
  );
  return (
    <>
      {row}
      {problem === undefined ? null : <Note tone="danger">{problem}</Note>}
    </>
  );
}
