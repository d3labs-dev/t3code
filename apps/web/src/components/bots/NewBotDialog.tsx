import { BOT_THEME_COLOR, DEFAULT_BOT_AVATAR_SHAPE } from "@t3tools/client-runtime/bot-avatar";
import { botGroupSuggestions, shuffleBotIdentity } from "@t3tools/client-runtime/bot-form";
import {
  AuthOrchestrationOperateScope,
  BOT_DEFAULT_TOOLS,
  BOT_DOCUMENTS,
  type BotCreateInput,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, ShuffleIcon } from "lucide-react";
import { useRef, useState } from "react";

import { botsEnvironment, useBotsIndex } from "../../state/bots";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { BotAvatar } from "./BotAvatar";
import {
  reportBotFailure,
  useCanCreateBot,
  useDefaultBotEnvironmentId,
  useOpenThreadInMode,
} from "./botActions";
import {
  BotCapabilitySwitches,
  BotField,
  BotMcpServerChecklist,
  BotModelPicker,
  useBotModelChoice,
} from "./botFormControls";
import { BotIdentityPicker } from "./BotIdentityPicker";
import { useBotsUiStore } from "./botsUiStore";

interface NewBotDraft {
  readonly name: string;
  readonly role: string;
  readonly groupName: string;
  readonly icon: string;
  readonly color: string;
  readonly model: ModelSelection | null;
  readonly tools: ReadonlyArray<string>;
  readonly mcpServerNames: ReadonlyArray<string>;
  readonly soul: string;
}

const EMPTY_DRAFT: NewBotDraft = {
  name: "",
  role: "",
  groupName: "",
  icon: DEFAULT_BOT_AVATAR_SHAPE.id,
  color: BOT_THEME_COLOR,
  model: null,
  tools: BOT_DEFAULT_TOOLS,
  mcpServerNames: [],
  soul: "",
};

export function NewBotDialog() {
  const gt = useGT();
  const open = useBotsUiStore((state) => state.newBotDialogOpen);
  const close = useBotsUiStore((state) => state.closeNewBotDialog);
  const defaultEnvironmentId = useDefaultBotEnvironmentId();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <WizardPopup>
        {defaultEnvironmentId === null ? (
          <>
            <WizardHeader
              title={gt("New Bot")}
              description={gt("Connect an environment to create a Bot.")}
            />
            <WizardFooter>
              <Button variant="outline" onClick={close}>
                <T>Close</T>
              </Button>
            </WizardFooter>
          </>
        ) : (
          <NewBotForm defaultEnvironmentId={defaultEnvironmentId} onClose={close} />
        )}
      </WizardPopup>
    </Dialog>
  );
}

function NewBotForm(props: {
  readonly defaultEnvironmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const openThread = useOpenThreadInMode();
  const visualStyle = useBotsUiStore((state) => state.visualStyle);
  const setVisualStyle = useBotsUiStore((state) => state.setVisualStyle);
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const index = useBotsIndex();
  const [chosenEnvironmentId, setChosenEnvironmentId] = useState<EnvironmentId | null>(null);
  const environmentId =
    chosenEnvironmentId !== null && connectedIds.includes(chosenEnvironmentId)
      ? chosenEnvironmentId
      : props.defaultEnvironmentId;
  const [draft, setDraft] = useState<NewBotDraft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const canCreate = useCanCreateBot(environmentId);
  const createBot = useAtomCommand(botsEnvironment.createBot, {
    label: "bot create",
    reportFailure: false,
  });
  const model = useBotModelChoice(environmentId, draft.model);
  const availableMcpServers = index.availableMcpServersByEnvironment.get(environmentId) ?? [];
  const groupSuggestions = botGroupSuggestions(index.bots, environmentId);
  const name = draft.name.trim();
  const update = (patch: Partial<NewBotDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const mcpCount = draft.mcpServerNames.length;
  const optionsSummary = [
    model.label,
    mcpCount === 0
      ? null
      : gt("{count, plural, one {{count} MCP} other {{count} MCPs}}", { count: mcpCount }),
  ]
    .filter((part) => part !== null)
    .join(" · ");

  const randomize = () => update(shuffleBotIdentity(draft, Math.random));

  const submit = async () => {
    if (
      submitting.current ||
      name === "" ||
      model.selection === null ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const soul = draft.soul.trim();
    const groupName = draft.groupName.trim();
    const input: BotCreateInput = {
      name,
      modelSelection: model.selection,
      role: draft.role.trim(),
      groupName: groupName === "" ? null : groupName,
      icon: draft.icon,
      color: draft.color,
      tools: draft.tools,
      mcpServerNames: draft.mcpServerNames,
      ...(soul === "" ? {} : { documents: { soul: draft.soul } }),
    };
    submitting.current = true;
    setSaving(true);
    const result = await createBot({ environmentId, input });
    submitting.current = false;
    setSaving(false);
    if (result._tag === "Failure") {
      reportBotFailure(gt("Could not create Bot"), result);
      return;
    }
    props.onClose();
    openThread("bots", environmentId, result.value.bot.threadId);
  };

  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <WizardHeader
        title={gt("New Bot")}
        description={gt("A long-lived agent with its own folder, memory and thread.")}
      />
      <WizardPanel>
        <div className="flex flex-col gap-5">
          <div className="flex flex-col items-center gap-1.5">
            <div className="relative flex w-full justify-center rounded-2xl bg-muted/30 py-7">
              <BotAvatar icon={draft.icon} color={draft.color} size="xl" />
              <div className="absolute end-2 bottom-2">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt("Randomize look")}
                        onClick={randomize}
                      />
                    }
                  >
                    <ShuffleIcon aria-hidden />
                  </TooltipTrigger>
                  <TooltipPopup>
                    <T>Randomize</T>
                  </TooltipPopup>
                </Tooltip>
              </div>
            </div>
            <div className="flex w-full max-w-xs flex-col items-center gap-0.5 pt-1">
              <input
                autoFocus
                aria-label={gt("Bot name")}
                placeholder={gt("Name your Bot")}
                value={draft.name}
                onChange={(event) => update({ name: event.currentTarget.value })}
                className="h-9 w-full rounded-lg bg-transparent px-3 text-center text-lg font-semibold text-foreground outline-none transition-colors placeholder:font-medium placeholder:text-muted-foreground/60 hover:bg-accent/40 focus-visible:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 motion-reduce:transition-none"
              />
              <input
                aria-label={gt("Bot role")}
                placeholder={gt("Role (e.g. Chief of Staff, Designer)")}
                value={draft.role}
                onChange={(event) => update({ role: event.currentTarget.value })}
                className="h-7 w-full rounded-md bg-transparent px-3 text-center text-xs text-muted-foreground outline-none transition-colors placeholder:text-muted-foreground/55 hover:bg-accent/40 focus-visible:bg-accent/40 focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 motion-reduce:transition-none"
              />
            </div>
          </div>
          <BotIdentityPicker
            icon={draft.icon}
            color={draft.color}
            visualStyle={visualStyle}
            onVisualStyleChange={setVisualStyle}
            disabled={saving}
            onIconChange={(icon) => update({ icon })}
            onColorChange={(color) => update({ color })}
          />
          <Collapsible>
            <CollapsibleTrigger className="group/more flex w-full items-center gap-2 rounded-xl border border-border/60 px-3 py-2.5 text-left outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none">
              <span className="shrink-0 text-sm font-medium text-foreground">
                <T>Model, group & tools</T>
              </span>
              <span className="ms-auto min-w-0 truncate text-xs text-muted-foreground">
                {optionsSummary}
              </span>
              <ChevronRightIcon
                className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open/more:rotate-90 motion-reduce:transition-none"
                aria-hidden
              />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="flex flex-col gap-4 px-0.5 pt-4">
                <BotField label={gt("Group", { $context: "Bot group" })} htmlFor="new-bot-group">
                  <Input
                    id="new-bot-group"
                    placeholder={gt("Ungrouped")}
                    value={draft.groupName}
                    onChange={(event) => update({ groupName: event.currentTarget.value })}
                  />
                  <div className="flex flex-wrap gap-1">
                    {groupSuggestions.map((group) => (
                      <Button
                        key={group}
                        type="button"
                        size="micro"
                        variant={draft.groupName.trim() === group ? "secondary" : "ghost-muted"}
                        onClick={() =>
                          update({ groupName: draft.groupName.trim() === group ? "" : group })
                        }
                      >
                        {group}
                      </Button>
                    ))}
                  </div>
                </BotField>
                {connectedIds.length > 1 ? (
                  <BotField label={gt("Environment")}>
                    <Select
                      value={environmentId}
                      onValueChange={(value) => {
                        const next = connectedIds.find((id) => id === value);
                        if (next) setChosenEnvironmentId(next);
                      }}
                    >
                      <SelectTrigger aria-label={gt("Environment")}>
                        <SelectValue>
                          {environments.find((entry) => entry.environmentId === environmentId)
                            ?.label ?? environmentId}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {connectedIds.map((id) => (
                          <SelectItem key={id} value={id}>
                            {environments.find((entry) => entry.environmentId === id)?.label ?? id}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </BotField>
                ) : null}
                <BotField label={gt("Model")}>
                  <BotModelPicker
                    environmentId={environmentId}
                    selection={model.selection}
                    instanceEntries={model.instanceEntries}
                    modelOptionsByInstance={model.modelOptionsByInstance}
                    disabled={saving}
                    onChange={(selection) => update({ model: selection })}
                  />
                </BotField>
                <BotField label={gt("Capabilities")}>
                  <BotCapabilitySwitches
                    tools={draft.tools}
                    disabled={saving}
                    onChange={(tools) => update({ tools })}
                  />
                </BotField>
                <BotField label={gt("MCP servers")}>
                  <BotMcpServerChecklist
                    available={availableMcpServers}
                    selected={draft.mcpServerNames}
                    disabled={saving}
                    onChange={(mcpServerNames) => update({ mcpServerNames })}
                  />
                </BotField>
                <BotField
                  label={gt("Starter {fileName}", { fileName: BOT_DOCUMENTS.soul.heading })}
                  htmlFor="new-bot-soul"
                  hint={gt("Optional.")}
                >
                  <Textarea
                    id="new-bot-soul"
                    placeholder={gt("Who is this Bot? How should it think, talk and decide?")}
                    rows={5}
                    value={draft.soul}
                    onChange={(event) => update({ soul: event.currentTarget.value })}
                  />
                </BotField>
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      </WizardPanel>
      <WizardFooter>
        <Button type="button" variant="outline" onClick={props.onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          disabled={!canCreate || saving || name === "" || model.selection === null}
        >
          {saving ? gt("Creating…") : gt("Create Bot")}
        </Button>
      </WizardFooter>
    </form>
  );
}
