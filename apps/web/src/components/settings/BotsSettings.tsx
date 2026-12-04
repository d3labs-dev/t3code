import type { EnvironmentId } from "@t3tools/contracts";
import { BotSkillsLibraryFolder } from "@t3tools/contracts/settings";
import { resolvePastedPath } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { useRef, useState } from "react";

import { BotSkillsPicker, useBotSkillsPicker } from "../bots/BotSkillsPicker";
import { Input } from "../ui/input";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const isBotSkillsLibraryFolder = Schema.is(BotSkillsLibraryFolder);
const NO_SHARED_SKILLS: ReadonlyArray<string> = [];

export function BotsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const serverConfig = environment?.serverConfig ?? null;
  const capabilities = serverConfig?.environment.capabilities;
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt("Skills")}>
        {environment === null || serverConfig === null ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to change its Bots' settings.</T>
          </p>
        ) : capabilities?.botSkillsLibrary !== true ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Update T3 Code on <Var>{environment.label}</Var> to change its Bots' settings.
            </T>
          </p>
        ) : (
          <>
            <SkillsLibraryRow />
            {capabilities.botSharedSkills === true ? (
              <SharedSkillsRow
                key={environment.environmentId}
                environmentId={environment.environmentId}
              />
            ) : null}
          </>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function SkillsLibraryRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const edited = useRef(false);
  const draft = useRef("");
  const [invalid, setInvalid] = useState(false);

  return (
    <SettingsRow
      {...setting("bots-skills-library")}
      description={gt(
        "Folder whose skills/ folder Bots pick skills from, such as ~/.agents or ~/.claude. Leave empty to use ~/.agents.",
      )}
      status={
        invalid ? (
          <span className="text-destructive">
            {gt("Use an absolute folder or one starting with ~/, such as ~/.claude.")}
          </span>
        ) : undefined
      }
      serverScoped
      settingKeys={["botSkillsLibrary"]}
      resetAction={
        settings.botSkillsLibrary !== "" ? (
          <SettingResetButton
            ariaLabel={gt("Reset skills library folder to default")}
            onClick={() => {
              setInvalid(false);
              updateSettings({ botSkillsLibrary: "" });
            }}
          />
        ) : null
      }
      control={
        <Input
          key={settings.botSkillsLibrary}
          aria-label={gt("Skills library folder")}
          aria-invalid={invalid}
          autoCapitalize="none"
          spellCheck={false}
          placeholder="~/.agents"
          defaultValue={settings.botSkillsLibrary}
          onFocus={(event) => {
            draft.current = event.target.value;
          }}
          onChange={(event) => {
            edited.current = true;
            draft.current = resolvePastedPath(draft.current, event.target.value);
            event.target.value = draft.current;
          }}
          onBlur={(event) => {
            const value = event.target.value.trim();
            const valid = isBotSkillsLibraryFolder(value);
            setInvalid(!valid);
            if (valid && edited.current && value !== settings.botSkillsLibrary)
              updateSettings({ botSkillsLibrary: value });
            edited.current = false;
          }}
        />
      }
    />
  );
}

function SharedSkillsRow(props: { readonly environmentId: EnvironmentId }) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { scope } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const writable = useScopedSettingsWriteAllowed();
  const state = useBotSkillsPicker({
    environmentId: props.environmentId,
    selected: settings.botSharedSkills,
    shared: NO_SHARED_SKILLS,
  });

  return (
    <SettingsRow
      {...setting("bots-shared-skills")}
      description={gt(
        "Every Bot on this environment has the skills on here. Each Bot's own settings add more for that Bot.",
      )}
      status={gt("{on} on · {total} in library", {
        on: state.picker.enabledCount,
        total: state.picker.libraryCount,
      })}
      serverScoped
      settingKeys={["botSharedSkills"]}
      resetAction={
        settings.botSharedSkills.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt("Turn off the skills for all Bots")}
            onClick={() => updateSettings({ botSharedSkills: [] })}
          />
        ) : null
      }
    >
      <div className="pt-3 pb-2">
        <BotSkillsPicker
          state={state}
          disabled={!writable || scope.kind === "project" || scope.kind === "checkout"}
          onChange={(names) => updateSettings({ botSharedSkills: names })}
        />
      </div>
    </SettingsRow>
  );
}
