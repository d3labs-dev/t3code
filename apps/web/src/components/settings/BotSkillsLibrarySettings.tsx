import { BotSkillsLibraryFolder } from "@t3tools/contracts/settings";
import { resolvePastedPath } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useRef, useState } from "react";

import { Input } from "../ui/input";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const isBotSkillsLibraryFolder = Schema.is(BotSkillsLibraryFolder);

export function BotSkillsLibrarySection() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { scope, connectedEnvironments, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["botSkillsLibrary"]);
  const edited = useRef(false);
  const draft = useRef("");
  const [invalid, setInvalid] = useState(false);
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.botSkillsLibrary !== true,
    )
  )
    return null;
  const scopeKey = targets.map((target) => target.environmentId).join(",");

  return (
    <SettingsSection id="bots" title={gt("Bots")}>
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
          mixed || settings.botSkillsLibrary !== "" ? (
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
            key={`${scopeKey}:${mixed}:${settings.botSkillsLibrary}`}
            aria-label={gt("Skills library folder")}
            aria-invalid={invalid}
            autoCapitalize="none"
            spellCheck={false}
            placeholder={mixed ? gt("Mixed") : "~/.agents"}
            defaultValue={mixed ? "" : settings.botSkillsLibrary}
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
              if (valid && edited.current && (mixed || value !== settings.botSkillsLibrary))
                updateSettings({ botSkillsLibrary: value });
              edited.current = false;
            }}
          />
        }
      />
    </SettingsSection>
  );
}
