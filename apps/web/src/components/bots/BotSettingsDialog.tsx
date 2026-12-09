import { useAtomValue } from "@effect/atom-react";
import {
  type BotDocumentDrafts,
  type BotSettingsPatch,
  BOT_DOCUMENT_FIELDS,
  botSettingsForm,
  extraBotTools,
} from "@t3tools/client-runtime/bot-form";
import { type ScopedBotEntry, botKey } from "@t3tools/client-runtime/state/bots";
import {
  BOT_DOCUMENTS,
  botDocumentChars,
  type BotDocumentName,
  type BotDocuments,
  type BotIconRules,
  type BotRecord,
  type BotSystemPromptMode,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useLocale, useMessages, Var, plural, part } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckIcon,
  CopyIcon,
  FolderIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { type ComponentProps, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { botsEnvironment, useBotDetail, useBotIconRules, useBotsIndex } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsRow } from "../settings/settingsLayout";
import { StartTruncatedPath } from "../StartTruncatedPath";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle } from "../ui/toggle";
import { Toggle as SegmentToggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { BotAvatar } from "./BotAvatar";
import { reportBotFailure, useOpenThreadInMode, useUpdateBot } from "./botActions";
import {
  BotCapabilitySwitches,
  BotField,
  BotModelPicker,
  useBotModelChoice,
} from "./botFormControls";
import { BotIconRulesSection } from "./BotIconRulesSection";
import { BotIdentityPicker } from "./BotIdentityPicker";
import { BotSkillsField } from "./BotSkillsField";
import { type BotSettingsTab, useBotsUiStore } from "./botsUiStore";

const TABS = [
  { id: "profile", label: msg("Profile") },
  { id: "soul", label: msg("Soul & Memory") },
  { id: "skills", label: msg("Skills") },
  { id: "apps", label: msg("Apps") },
] as const satisfies ReadonlyArray<{ id: BotSettingsTab; label: string }>;

const SYSTEM_PROMPT_MODES: Record<BotSystemPromptMode, string> = {
  custom: msg("Custom (lightweight)"),
  preset: msg("Claude Code preset"),
};

export function BotSettingsDialog() {
  const target = useBotsUiStore((state) => state.botSettings);
  const index = useBotsIndex();
  const entry =
    target === null
      ? null
      : (index.bots.find(
          (candidate) =>
            candidate.environmentId === target.environmentId && candidate.bot.id === target.botId,
        ) ?? null);
  if (target === null || entry === null) return null;
  return (
    <BotSettingsDialogBody
      key={botKey(entry.environmentId, entry.bot.id)}
      entry={entry}
      initialTab={target.tab}
    />
  );
}

function BotSettingsDialogBody(props: {
  readonly entry: ScopedBotEntry;
  readonly initialTab: BotSettingsTab;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { bot, environmentId } = props.entry;
  const open = useBotsUiStore((state) => state.botSettingsOpen);
  const close = useBotsUiStore((state) => state.closeBotSettings);
  const clear = useBotsUiStore((state) => state.clearBotSettings);
  const canUpdate = useAtomValue(botsEnvironment.updateBot.permissionAtom(environmentId));
  const detail = useBotDetail(environmentId, bot.id);
  const savedIconRules = useBotIconRules(environmentId, bot.id);
  const update = useUpdateBot();
  const [tab, setTab] = useState<BotSettingsTab>(props.initialTab);
  const [patch, setPatch] = useState<BotSettingsPatch>({});
  const [documentDrafts, setDocumentDrafts] = useState<BotDocumentDrafts>({});
  const [busy, setBusy] = useState(false);

  const savedDocuments = detail.data?.documents ?? null;
  const {
    shown,
    nameMissing,
    iconRulesInvalid,
    changeCount,
    dirtyDocuments,
    overBudgetDocument: overBudget,
    pendingDrafts,
    saveInput,
  } = botSettingsForm(bot, patch, savedDocuments, documentDrafts, savedIconRules ?? undefined);
  if (pendingDrafts !== documentDrafts) setDocumentDrafts(pendingDrafts);

  const requestClose = async () => {
    if (changeCount > 0) {
      const discard =
        (await requestConfirmDialog(gt`Discard unsaved changes to ${{ name: bot.name }}?`, {
          variant: "destructive",
        })) ?? true;
      if (!discard) return;
    }
    close();
  };

  const discard = () => {
    setPatch({});
    setDocumentDrafts({});
  };

  const save = async () => {
    if (saveInput === null || busy) return;
    setBusy(true);
    const saved = await update(environmentId, saveInput, gt`Could not save Bot settings`);
    setBusy(false);
    if (saved) setPatch({});
  };

  const editable = canUpdate && !busy;
  const set = (next: BotSettingsPatch) => setPatch((current) => ({ ...current, ...next }));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) void requestClose();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) clear();
      }}
    >
      <WizardPopup size="wide">
        <WizardHeader
          title={gt`${{ name: bot.name }} settings`}
          identity={
            <div className="flex min-w-0 items-center gap-3 pe-8">
              <BotAvatar
                icon={shown.icon}
                color={shown.color}
                owner={props.entry}
                staticPreview
                size="lg"
                status={props.entry.status}
                muted={shown.muted}
              />
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-base font-semibold text-foreground">
                  {shown.name.trim() || bot.name}
                </span>
                {shown.role.trim() !== "" ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {shown.role.trim()}
                  </span>
                ) : null}
              </div>
              {bot.archivedAt !== null ? (
                <Badge size="sm" variant="outline">
                  <T>Archived</T>
                </Badge>
              ) : null}
            </div>
          }
        >
          <ToggleGroup
            aria-label={gt`Bot settings section`}
            className="mt-3 w-full"
            value={[tab]}
            onValueChange={(values) => {
              const next = TABS.find((option) => option.id === values[0]);
              if (next) setTab(next.id);
            }}
          >
            {TABS.map((option) => (
              <SegmentToggle key={option.id} value={option.id} className="flex-1">
                {resolve(option.label)}
                {option.id === "soul" && dirtyDocuments.length > 0 ? (
                  <span className="size-1.5 rounded-full bg-warning" aria-label={gt`Unsaved`} />
                ) : null}
              </SegmentToggle>
            ))}
          </ToggleGroup>
        </WizardHeader>
        <WizardPanel>
          {tab === "profile" ? (
            <ProfileSection
              entry={props.entry}
              shown={shown}
              iconRules={savedIconRules === null ? null : shown.iconRules}
              editable={editable}
              set={set}
            />
          ) : tab === "soul" ? (
            <SoulSection
              folderPath={bot.folderPath}
              saved={savedDocuments}
              loadError={savedDocuments === null ? detail.error : null}
              drafts={documentDrafts}
              dirty={dirtyDocuments}
              editable={editable && savedDocuments !== null}
              onChange={(id, value) =>
                setDocumentDrafts((current) => ({ ...current, [id]: value }))
              }
            />
          ) : tab === "skills" ? (
            <BotSkillsField
              environmentId={environmentId}
              botId={bot.id}
              botName={shown.name}
              selected={shown.skills}
              disabled={!editable}
              onChange={(skills) => set({ skills })}
            />
          ) : (
            <AppsSection entry={props.entry} shown={shown} editable={editable} set={set} />
          )}
        </WizardPanel>
        <WizardFooter
          leading={
            <span className="self-center text-xs text-muted-foreground">
              {nameMissing
                ? gt`A Bot needs a name.`
                : iconRulesInvalid
                  ? gt`Two avatar steps of one state start at the same time.`
                  : overBudget !== undefined
                    ? gt`${{ document: BOT_DOCUMENTS[overBudget].heading }} is over its character limit.`
                    : changeCount === 0
                      ? gt`All changes saved`
                      : gt`${plural({ count: changeCount }, { one: part`${{ count: changeCount }} unsaved change`, other: part`${{ count: changeCount }} unsaved changes` })}`}
            </span>
          }
        >
          {changeCount > 0 ? (
            <Button variant="ghost" disabled={busy} onClick={discard}>
              <T>Discard</T>
            </Button>
          ) : null}
          <Button variant="outline" onClick={() => void requestClose()}>
            <T>Close</T>
          </Button>
          <Button disabled={saveInput === null || !canUpdate || busy} onClick={() => void save()}>
            {busy ? gt`Saving…` : gt`Save`}
          </Button>
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

function ProfileSection(props: {
  readonly entry: ScopedBotEntry;
  readonly shown: BotRecord;
  /** Null until the saved rules load. */
  readonly iconRules: BotIconRules | null;
  readonly editable: boolean;
  readonly set: (patch: BotSettingsPatch) => void;
}) {
  const gt = useGT();
  const { shown, editable, set } = props;
  const resolve = useMessages();
  const { environmentId } = props.entry;
  const model = useBotModelChoice(environmentId, shown.modelSelection);
  const visualStyle = useBotsUiStore((state) => state.visualStyle);
  const setVisualStyle = useBotsUiStore((state) => state.setVisualStyle);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={gt`Change avatar`}
                className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-xl outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          >
            <BotAvatar
              icon={shown.icon}
              color={shown.color}
              owner={props.entry}
              staticPreview
              size="lg"
              muted={shown.muted}
            />
          </PopoverTrigger>
          <PopoverPopup side="bottom" align="start" className="w-[min(24rem,calc(100vw-2rem))]">
            <BotIdentityPicker
              icon={shown.icon}
              color={shown.color}
              owner={props.entry}
              disabled={!editable}
              onIconChange={(icon) => set({ icon })}
              onColorChange={(color) => set({ color })}
              visualStyle={visualStyle}
              onVisualStyleChange={setVisualStyle}
            />
          </PopoverPopup>
        </Popover>
        <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
          <ProfileField
            id="bot-settings-name"
            label={gt`Name`}
            disabled={!editable}
            aria-invalid={shown.name.trim() === "" || undefined}
            value={shown.name}
            onChange={(event) => set({ name: event.currentTarget.value })}
          />
          <ProfileField
            id="bot-settings-role"
            label={gt({ context: "Bot job title" })`Role`}
            placeholder={gt`Chief of Staff, Designer, Engineering Lead`}
            disabled={!editable}
            value={shown.role}
            onChange={(event) => set({ role: event.currentTarget.value })}
          />
          <ProfileField
            id="bot-settings-group"
            label={gt({ context: "Bot group" })`Group`}
            className="sm:col-span-2"
            placeholder={gt`Ungrouped`}
            disabled={!editable}
            value={shown.groupName ?? ""}
            onChange={(event) =>
              set({
                groupName: event.currentTarget.value === "" ? null : event.currentTarget.value,
              })
            }
          />
        </div>
      </div>
      <SettingsGroup>
        <SettingsRow
          title={gt`Model`}
          description={gt`Runs every turn of this Bot.`}
          control={
            <BotModelPicker
              environmentId={environmentId}
              selection={model.selection}
              instanceEntries={model.instanceEntries}
              modelOptionsByInstance={model.modelOptionsByInstance}
              disabled={!editable}
              onChange={(modelSelection) => set({ modelSelection })}
            />
          }
        />
        <SettingsRow
          title={gt`Runtime permissions`}
          description={gt`What the Bot may do without asking.`}
          control={
            <Select
              value={shown.runtimeMode}
              disabled={!editable}
              onValueChange={(value) => {
                const runtimeMode = runtimeModeOptions.find((mode) => mode === value);
                if (runtimeMode) set({ runtimeMode });
              }}
            >
              <SelectTrigger aria-label={gt`Runtime permissions`}>
                <SelectValue>{resolve(runtimeModeConfig[shown.runtimeMode].label)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {runtimeModeOptions.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {resolve(runtimeModeConfig[mode].label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          title={gt`System prompt`}
          description={gt`Custom keeps turns light. The preset adds Claude Code's full instructions.`}
          control={
            <Select
              value={shown.systemPromptMode}
              disabled={!editable}
              onValueChange={(value) => {
                if (value === "custom" || value === "preset") set({ systemPromptMode: value });
              }}
            >
              <SelectTrigger aria-label={gt`System prompt`}>
                <SelectValue>{resolve(SYSTEM_PROMPT_MODES[shown.systemPromptMode])}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {Object.entries(SYSTEM_PROMPT_MODES).map(([mode, label]) => (
                  <SelectItem key={mode} value={mode}>
                    {resolve(label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          title={gt`Primary Bot`}
          description={gt`Pinned to the top of the Bots sidebar.`}
          control={
            <Switch
              aria-label={gt`Primary Bot`}
              checked={shown.isPrimary}
              disabled={!editable}
              onCheckedChange={(isPrimary) => set({ isPrimary })}
            />
          }
        />
        <SettingsRow
          title={gt({ context: "Bot notifications are off" })`Muted`}
          description={gt`Shown asleep and dimmed in the sidebar.`}
          control={
            <Switch
              aria-label={gt({ context: "Bot notifications are off" })`Muted`}
              checked={shown.muted}
              disabled={!editable}
              onCheckedChange={(muted) => set({ muted })}
            />
          }
        />
      </SettingsGroup>
      <BotIconRulesSection
        rules={props.iconRules}
        baseIcon={shown.icon}
        color={shown.color}
        owner={props.entry}
        editable={editable}
        onChange={(iconRules) => set({ iconRules })}
      />
      <BotDangerZone entry={props.entry} />
    </div>
  );
}

function ProfileField({
  label,
  className,
  ...input
}: Omit<ComponentProps<typeof InputGroupInput>, "className"> & {
  readonly id: string;
  readonly label: string;
  readonly className?: string;
}) {
  return (
    <InputGroup className={className}>
      <InputGroupAddon>
        <label htmlFor={input.id} className="text-xs text-muted-foreground">
          {label}
        </label>
      </InputGroupAddon>
      <InputGroupInput size="sm" {...input} />
    </InputGroup>
  );
}

function BotDangerZone({ entry }: { readonly entry: ScopedBotEntry }) {
  const gt = useGT();
  const { bot, environmentId } = entry;
  const index = useBotsIndex();
  const canUpdate = useAtomValue(botsEnvironment.updateBot.permissionAtom(environmentId));
  const canDelete = useAtomValue(botsEnvironment.deleteBot.permissionAtom(environmentId));
  const update = useUpdateBot();
  const deleteBot = useAtomCommand(botsEnvironment.deleteBot, {
    label: "bot delete",
    reportFailure: false,
  });
  const close = useBotsUiStore((state) => state.closeBotSettings);
  const openThread = useOpenThreadInMode();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const archived = bot.archivedAt !== null;

  const setArchived = async (next: boolean) => {
    if (busy) return;
    setBusy(true);
    const changed = await update(
      environmentId,
      { botId: bot.id, archived: next },
      next ? gt`Could not archive Bot` : gt`Could not restore Bot`,
    );
    setBusy(false);
    if (!changed || !next) return;
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Archived ${{ name: bot.name }}`,
        actionProps: {
          children: gt`Undo`,
          onClick: () => {
            void update(
              environmentId,
              { botId: bot.id, archived: false },
              gt`Could not restore Bot`,
            );
          },
        },
      }),
    );
  };

  const remove = async () => {
    if (busy) return;
    const confirmed =
      (await requestConfirmDialog(
        gt`Delete ${{ name: bot.name }}? Its chat is deleted and it stops watching its coding threads. Its folder stays on disk.`,
        { variant: "destructive" },
      )) ?? false;
    if (!confirmed) return;
    setBusy(true);
    const result = await deleteBot({ environmentId, input: { botId: bot.id } });
    setBusy(false);
    if (result._tag === "Failure") {
      reportBotFailure(gt`Could not delete Bot`, result);
      return;
    }
    close();
    const nextPrimary = index.bots.find(
      (candidate) =>
        candidate.bot.isPrimary && candidate.bot.archivedAt === null && candidate.bot.id !== bot.id,
    );
    if (nextPrimary) openThread("bots", nextPrimary.environmentId, nextPrimary.bot.threadId);
    else void navigate({ to: "/" });
  };

  return (
    <SettingsGroup>
      <SettingsRow
        title={archived ? gt`Restore Bot` : gt`Archive Bot`}
        description={
          archived
            ? gt`Brings this Bot back to the sidebar.`
            : gt`Hides this Bot from the sidebar. You can restore it later.`
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!canUpdate || busy}
            onClick={() => void setArchived(!archived)}
          >
            {archived ? <ArchiveRestoreIcon aria-hidden /> : <ArchiveIcon aria-hidden />}
            {archived ? gt`Restore` : gt`Archive`}
          </Button>
        }
      />
      <SettingsRow
        title={gt`Delete Bot`}
        description={gt`Deletes its chat and stops its watches. Its folder stays on disk.`}
        control={
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={!canDelete || busy}
            onClick={() => void remove()}
          >
            <Trash2Icon aria-hidden />
            <T>Delete</T>
          </Button>
        }
      />
    </SettingsGroup>
  );
}

function SoulSection(props: {
  readonly folderPath: string;
  readonly saved: BotDocuments | null;
  readonly loadError: string | null;
  readonly drafts: BotDocumentDrafts;
  readonly dirty: ReadonlyArray<BotDocumentName>;
  readonly editable: boolean;
  readonly onChange: (id: BotDocumentName, value: string) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  return (
    <div className="flex flex-col gap-5">
      <BotFolderPath path={props.folderPath} />
      {BOT_DOCUMENT_FIELDS.map((document) => {
        const value = props.drafts[document.id] ?? props.saved?.[document.id] ?? "";
        const chars = botDocumentChars(value);
        return (
          <div key={document.id} className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <label
                htmlFor={`bot-settings-${document.id}`}
                className="font-mono text-xs font-medium text-muted-foreground"
              >
                {document.heading}
              </label>
              {document.shared ? (
                <span className="text-2xs text-muted-foreground">
                  <T>Shared by every Bot</T>
                </span>
              ) : null}
              {props.dirty.includes(document.id) ? (
                <span className="flex items-center gap-1 text-2xs text-warning-foreground">
                  <span className="size-1.5 rounded-full bg-warning" aria-hidden />
                  <T>Unsaved</T>
                </span>
              ) : null}
              {document.charBudget !== null && props.saved !== null ? (
                <span
                  className={cn(
                    "ms-auto font-mono text-2xs tabular-nums",
                    chars > document.charBudget
                      ? "text-warning-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {gt`${{ used: chars.toLocaleString(locale) }} / ${{ limit: document.charBudget.toLocaleString(locale) }} characters`}
                </span>
              ) : null}
            </div>
            {props.loadError !== null ? (
              <p className="text-xs text-destructive">
                <T>
                  Could not load <Var>{document.heading}</Var>: <Var>{props.loadError}</Var>
                </T>
              </p>
            ) : (
              <Textarea
                id={`bot-settings-${document.id}`}
                rows={document.id === "soul" ? 12 : 8}
                placeholder={props.saved === null ? gt`Loading…` : resolve(document.placeholder)}
                disabled={!props.editable}
                value={value}
                onChange={(event) => props.onChange(document.id, event.currentTarget.value)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function BotFolderPath({ path }: { readonly path: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(gt`Bot folder path`),
  });
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-xl border border-border/60 bg-muted/30 py-1 ps-3 pe-1">
      <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <StartTruncatedPath path={path} className="min-w-0 flex-1 font-mono text-xs" />
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Copy folder path`}
              onClick={() => copyToClipboard(path)}
            />
          }
        >
          {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
        </TooltipTrigger>
        <TooltipPopup>{isCopied ? gt`Copied` : gt`Copy path`}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

function ChipInput(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly onAdd: (value: string) => void;
}) {
  const [value, setValue] = useState("");
  const add = () => {
    const trimmed = value.trim();
    if (trimmed === "") return;
    props.onAdd(trimmed);
    setValue("");
  };
  return (
    <div className="flex max-w-sm items-center gap-1">
      <Input
        size="sm"
        aria-label={props.label}
        placeholder={props.placeholder}
        disabled={props.disabled}
        value={value}
        onChange={(event) => setValue(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          add();
        }}
      />
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={props.label}
        disabled={props.disabled || value.trim() === ""}
        onClick={add}
      >
        <PlusIcon aria-hidden />
      </Button>
    </div>
  );
}

function AppsSection(props: {
  readonly entry: ScopedBotEntry;
  readonly shown: BotRecord;
  readonly editable: boolean;
  readonly set: (patch: BotSettingsPatch) => void;
}) {
  const gt = useGT();
  const { shown, editable, set } = props;
  const extraTools = extraBotTools([...new Set([...props.entry.bot.tools, ...shown.tools])]);
  return (
    <div className="flex flex-col gap-5">
      <BotCapabilitySwitches
        tools={shown.tools}
        disabled={!editable}
        onChange={(tools) => set({ tools })}
      />
      <BotField label={gt`Other tools`}>
        <div className="flex flex-col gap-2">
          {extraTools.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {extraTools.map((tool) => (
                <Toggle
                  key={tool}
                  size="xs"
                  variant="outline"
                  disabled={!editable}
                  pressed={shown.tools.includes(tool)}
                  onPressedChange={(pressed) =>
                    set({
                      tools: pressed
                        ? [...shown.tools.filter((name) => name !== tool), tool]
                        : shown.tools.filter((name) => name !== tool),
                    })
                  }
                >
                  {tool}
                </Toggle>
              ))}
            </div>
          ) : null}
          <ChipInput
            label={gt`Add tool`}
            placeholder={gt`Add a tool, like ${{ example: "NotebookEdit" }}`}
            disabled={!editable}
            onAdd={(tool) => set({ tools: [...shown.tools.filter((name) => name !== tool), tool] })}
          />
        </div>
      </BotField>
    </div>
  );
}
