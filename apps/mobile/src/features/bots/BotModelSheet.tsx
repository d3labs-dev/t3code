import { useAtom } from "@effect/atom-react";
import { EnvironmentId, type ModelSelection, type RuntimeMode } from "@t3tools/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";

import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { botModelPicksFamily } from "./botFormHelpers";

/** The composer's model, reasoning and runtime picker, editing a Bot form's picks. */
export function BotModelSheet(
  props: StaticScreenProps<{
    readonly formKey: string;
    readonly environmentId: string;
    readonly modelSelection: ModelSelection | null;
    readonly runtimeMode: RuntimeMode;
  }>,
) {
  const navigation = useNavigation();
  const { formKey, modelSelection, runtimeMode } = props.route.params;
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const [picks, setPicks] = useAtom(botModelPicksFamily(formKey));
  const config = useEnvironmentServerConfig(environmentId);
  const selectedModel = picks.modelSelection ?? modelSelection;
  const models = buildModelOptions(config, selectedModel, undefined, null);
  const selectedOption = models.find(
    (option) =>
      option.selection.instanceId === selectedModel?.instanceId &&
      option.selection.model === selectedModel.model,
  );

  return (
    <ThreadSettingsPickerScreen
      environmentId={environmentId}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(models)}
      selectedModel={selectedModel}
      prompt=""
      onPromptChange={() => undefined}
      onSelectModel={(option) =>
        setPicks((current) => ({ ...current, modelSelection: option.selection }))
      }
      optionDescriptors={resolveProviderOptionDescriptors({
        capabilities: selectedOption?.capabilities,
        selections: selectedModel?.options,
      })}
      onUpdateOptionSelections={(options) => {
        if (selectedModel === null) return;
        setPicks((current) => ({ ...current, modelSelection: { ...selectedModel, options } }));
      }}
      runtimeMode={picks.runtimeMode ?? runtimeMode}
      onUpdateRuntimeMode={(mode) => setPicks((current) => ({ ...current, runtimeMode: mode }))}
      onClose={() => navigation.goBack()}
    />
  );
}
