import {
  type BotOnlySkillRow,
  type BotSkillRow,
  botSkillPicker,
  setBotSkills,
} from "@t3tools/client-runtime/bot-skills";
import type { BotId, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon, SearchIcon, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { useBotSkillLibrary } from "../../state/bots";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotField } from "./botFormControls";

export function BotSkillsField(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly botName: string;
  readonly selected: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onChange: (names: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const library = useBotSkillLibrary(props.environmentId, props.botId);
  const [pinned] = useState(() => new Set(props.selected));
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string | null>>(() => new Set());
  const picker = botSkillPicker({
    library: library.data ?? null,
    enabled: props.selected,
    pinned,
    query,
  });
  const libraryPath = library.data?.libraryPath;
  const searching = query.trim() !== "";
  const localPack = gt("local", { $context: "pack name for skills added by hand" });
  const set = (names: ReadonlyArray<string>, on: boolean) =>
    props.onChange(setBotSkills(props.selected, names, on));
  const toggleExpanded = (pack: string | null) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(pack)) next.add(pack);
      return next;
    });

  const status = {
    loading: library.error ?? gt("Loading skills…"),
    "empty-library": gt("No skills in {folder} on this environment.", { folder: libraryPath }),
    "no-match": gt("No skills match “{query}”.", { query: query.trim() }),
    ready: null,
  }[picker.status];

  return (
    <BotField
      label={gt("Skills")}
      trailing={
        <span className="text-2xs text-muted-foreground tabular-nums">
          {gt("{on} on · {total} in library", {
            on: props.selected.length,
            total: picker.libraryCount,
          })}
        </span>
      }
      hint={
        libraryPath === undefined
          ? undefined
          : gt("From {folder} on this environment. {name} can use only the skills on.", {
              folder: libraryPath,
              name: props.botName,
            })
      }
    >
      <div className="flex flex-col gap-2">
        <InputGroup>
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="text"
            role="searchbox"
            size="sm"
            value={query}
            aria-label={gt("Search skills")}
            placeholder={gt(
              "Search {count, plural, one {{count} skill} other {{count} skills}} by name, description or pack",
              { count: picker.libraryCount },
            )}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || query === "") return;
              // Escape clears the search before it reaches the dialog and closes it.
              event.stopPropagation();
              setQuery("");
            }}
          />
          {query === "" ? null : (
            <InputGroupAddon align="inline-end">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Clear search")}
                onClick={() => setQuery("")}
              >
                <XIcon aria-hidden />
              </Button>
            </InputGroupAddon>
          )}
        </InputGroup>
        <div className="flex max-h-88 flex-col gap-0.5 overflow-y-auto rounded-lg border p-1.5">
          {status === null ? null : (
            <p className="px-1.5 py-1 text-xs text-muted-foreground">{status}</p>
          )}
          {picker.botOnly.length === 0 ? null : (
            <>
              <SkillsSubhead>{gt("Only {name}", { name: props.botName })}</SkillsSubhead>
              {picker.botOnly.map((row) => (
                <BotOnlyRow key={row.skill.name} row={row} />
              ))}
            </>
          )}
          {picker.pinned.length === 0 ? null : (
            <>
              <SkillsSubhead>
                {gt("On for {name} · {count}", {
                  name: props.botName,
                  count: picker.pinned.filter((row) => row.enabled).length,
                })}
              </SkillsSubhead>
              {picker.pinned.map((row) => (
                <SkillRow
                  key={row.name}
                  row={row}
                  trailing={
                    row.listing.kind === "listed"
                      ? (row.listing.skill.pack ?? localPack)
                      : row.listing.kind === "not-in-library"
                        ? gt("Not in library")
                        : undefined
                  }
                  disabled={props.disabled}
                  onCheckedChange={(on) => set([row.name], on)}
                />
              ))}
            </>
          )}
          {picker.packs.length === 0 ? null : (
            <SkillsSubhead>{gt("Library · {count}", { count: picker.libraryCount })}</SkillsSubhead>
          )}
          {picker.packs.map((pack) => {
            const open = searching || expanded.has(pack.pack);
            return (
              <div key={pack.pack ?? ""} className="flex flex-col gap-0.5">
                <div className="flex items-center gap-2 rounded-lg px-1.5 py-1">
                  <button
                    type="button"
                    aria-expanded={open}
                    disabled={searching}
                    onClick={() => toggleExpanded(pack.pack)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-sm disabled:cursor-default"
                  >
                    <ChevronRightIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground transition-transform",
                        open && "rotate-90",
                      )}
                    />
                    <span className="truncate font-medium text-foreground">
                      {pack.pack ?? localPack}
                    </span>
                    <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                      {gt("{on} of {total} on", { on: pack.enabledCount, total: pack.total })}
                    </span>
                  </button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={props.disabled}
                    onClick={() => set(pack.turnAll.names, pack.turnAll.on)}
                  >
                    {pack.turnAll.on ? gt("Turn all on") : gt("Turn all off")}
                  </Button>
                </div>
                {open
                  ? pack.rows.map((row) => (
                      <SkillRow
                        key={row.name}
                        row={row}
                        className="ps-6"
                        disabled={props.disabled}
                        onCheckedChange={(on) => set([row.name], on)}
                      />
                    ))
                  : null}
              </div>
            );
          })}
        </div>
      </div>
    </BotField>
  );
}

function SkillsSubhead(props: { readonly children: ReactNode }) {
  return (
    <p className="px-1.5 pt-1.5 pb-0.5 text-2xs font-medium text-muted-foreground">
      {props.children}
    </p>
  );
}

function BotOnlyRow({ row }: { readonly row: BotOnlySkillRow }) {
  const gt = useGT();
  const { description } = row.skill;
  return (
    <div className="flex items-center gap-2 rounded-lg px-1.5 py-1 text-sm">
      <span className="max-w-1/2 shrink-0 truncate text-foreground">{row.skill.name}</span>
      <Badge size="sm" variant="secondary">
        {gt("Bot only", { $context: "tag on a skill in one Bot's own folder" })}
      </Badge>
      {description === undefined ? (
        <span className="flex-1" />
      ) : (
        <SharedTooltipTrigger
          render={<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" />}
          label={description}
          className="max-w-96"
        >
          {description}
        </SharedTooltipTrigger>
      )}
      {row.replacesShared ? (
        <span className="shrink-0 text-2xs text-muted-foreground">{gt("Replaces shared")}</span>
      ) : null}
    </div>
  );
}

function SkillRow(props: {
  readonly row: BotSkillRow;
  readonly trailing?: string | undefined;
  readonly className?: string;
  readonly disabled: boolean;
  readonly onCheckedChange: (on: boolean) => void;
}) {
  const gt = useGT();
  const { row } = props;
  const description = row.listing.kind === "listed" ? row.listing.skill.description : undefined;
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-sm hover:bg-accent has-disabled:cursor-not-allowed has-disabled:opacity-64",
        props.className,
      )}
    >
      <Checkbox
        checked={row.enabled}
        disabled={props.disabled}
        onCheckedChange={(checked) => props.onCheckedChange(checked === true)}
      />
      <span className="max-w-1/2 shrink-0 truncate text-foreground">{row.name}</span>
      {row.userOnlyTag ? (
        <SharedTooltipTrigger
          render={<Badge size="sm" variant="secondary" />}
          label={gt("Runs only when someone types /{name} in the Bot's thread.", {
            name: row.name,
          })}
        >
          {gt("user-only", {
            $context: "tag on a skill only a person can run, by typing its name",
          })}
        </SharedTooltipTrigger>
      ) : null}
      {description === undefined ? (
        <span className="flex-1" />
      ) : (
        <SharedTooltipTrigger
          render={<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" />}
          label={description}
          className="max-w-96"
        >
          {description}
        </SharedTooltipTrigger>
      )}
      {props.trailing === undefined ? null : (
        <span className="shrink-0 text-2xs text-muted-foreground">{props.trailing}</span>
      )}
    </label>
  );
}
