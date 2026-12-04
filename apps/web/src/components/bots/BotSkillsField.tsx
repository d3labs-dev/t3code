import type { BotId, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useEnvironment } from "../../state/environments";
import { BotField } from "./botFormControls";
import { BotSkillsPicker, useBotSkillsPicker } from "./BotSkillsPicker";

const NO_SHARED_SKILLS: ReadonlyArray<string> = [];

export function BotSkillsField(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly botName: string;
  readonly selected: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onChange: (names: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const shared =
    useEnvironment(props.environmentId)?.serverConfig?.settings.botSharedSkills ?? NO_SHARED_SKILLS;
  const state = useBotSkillsPicker({
    environmentId: props.environmentId,
    botId: props.botId,
    selected: props.selected,
    shared,
  });
  const libraryPath = state.library.data?.libraryPath;

  return (
    <BotField
      label={gt`Skills`}
      trailing={
        <span className="text-2xs text-muted-foreground tabular-nums">
          {gt`${{ on: state.picker.enabledCount }} on · ${{ total: state.picker.libraryCount }} in library`}
        </span>
      }
      hint={
        libraryPath === undefined
          ? undefined
          : gt`From ${{ folder: libraryPath }} on this environment. ${{ name: props.botName }} can use only the skills on.`
      }
    >
      <BotSkillsPicker
        state={state}
        botName={props.botName}
        disabled={props.disabled}
        onChange={props.onChange}
      />
    </BotField>
  );
}
