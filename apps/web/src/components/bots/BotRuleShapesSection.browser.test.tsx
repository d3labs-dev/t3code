import "~/index.css";
import { type BotIconRulesDraft, botIconRulesDraft } from "@t3tools/client-runtime/bot-form";
import {
  BotId,
  type BotIconRules,
  DEFAULT_BOT_ICON_RULES,
  EnvironmentId,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({ icon: null as unknown }));

vi.mock(import("../../state/bots"), async (original) => ({
  ...(await original()),
  useBotIconState: ((owner: unknown) => (owner === null ? null : state.icon)) as never,
}));

import { render } from "../../../test/render";
import { useDraftBotIconResolution } from "./BotIconRuleParts";
import { BotRuleShapesSection } from "./BotRuleShapesSection";

const NOW = Date.UTC(2026, 11, 1, 12);
const owner = { environmentId: EnvironmentId.make("local"), bot: { id: BotId.make("bot") } };
const QUIET = { workStartMs: null, leftForYouSinceMs: null, lastActionMs: NOW };
const WORKING = { ...QUIET, workStartMs: NOW - 5 * 60_000 };

function draft(rules: Partial<BotIconRules> = {}): BotIconRulesDraft {
  return botIconRulesDraft({ ...DEFAULT_BOT_ICON_RULES, ...rules });
}

function Section(props: {
  readonly initial: BotIconRulesDraft;
  readonly onRules?: (rules: BotIconRulesDraft) => void;
  readonly muted?: boolean;
}) {
  const [rules, setRules] = useState(props.initial);
  const muted = props.muted ?? false;
  const resolution = useDraftBotIconResolution(owner, "squircle", rules, muted);
  return (
    <BotRuleShapesSection
      icon="squircle"
      color="#4c8de0"
      visualStyle={undefined}
      owner={owner}
      rules={rules}
      onRulesChange={(next) => {
        setRules(next);
        props.onRules?.(next);
      }}
      muted={muted}
      disabled={false}
      resolution={resolution}
    />
  );
}

const trigger = (name: string) => page.getByRole("button", { name, exact: true });
const afterField = () =>
  page.getByRole("textbox", { name: "Show this shape after the Bot has been quiet for" });

it("shows each rule's shape, or the Default Icon's shape marked (Default) while unset", async () => {
  state.icon = { iconRules: DEFAULT_BOT_ICON_RULES, times: QUIET };
  await using screen = await render(
    <Section
      initial={draft({
        ruleShapes: { ...DEFAULT_BOT_ICON_RULES.ruleShapes, workDuration: "cloud" },
      })}
    />,
  );

  const rows = [...screen.container.querySelectorAll("li")];
  expect(rows.map((row) => row.querySelector(".font-medium")?.textContent)).toEqual([
    "Working",
    "Left for you",
    "Since last activity",
  ]);
  await expect.element(trigger("Shape for Working: Cloud")).toHaveTextContent("Cloud");
  await expect
    .element(trigger("Shape for Left for you: Squircle (Default)"))
    .toHaveTextContent("Squircle (Default)");
  await expect
    .element(trigger("Shape for Since last activity: Squircle (Default)"))
    .toBeInTheDocument();
});

it("offers the (Default) off option, then the grid with the Default Icon's shape disabled", async () => {
  state.icon = { iconRules: DEFAULT_BOT_ICON_RULES, times: QUIET };
  const onRules = vi.fn();
  await using _screen = await render(<Section initial={draft()} onRules={onRules} />);

  await trigger("Shape for Left for you: Squircle (Default)").click();
  const off = page.getByRole("button", { name: "Squircle (Default)", exact: true });
  await expect.element(off).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByText("Off. Follows the Default Icon, even if it changes."))
    .toBeVisible();
  const grid = page.getByRole("group", { name: "Bot shape" });
  expect(grid.getByRole("button").elements()).toHaveLength(14);
  await expect
    .element(page.getByText("Squircle is the Default Icon, so it can't be picked here."))
    .toBeVisible();

  const defaultTile = grid.getByRole("button", { name: "Squircle" });
  await expect.element(defaultTile).toHaveAttribute("aria-disabled", "true");
  await defaultTile.hover();
  await expect.element(page.getByText("This is the Default Icon")).toBeVisible();
  (defaultTile.element() as HTMLElement).click();
  expect(onRules).not.toHaveBeenCalled();
  await expect.element(off).toBeVisible();
});

it("sets a shape, closes the popover and returns focus to the trigger; off clears it", async () => {
  state.icon = { iconRules: DEFAULT_BOT_ICON_RULES, times: QUIET };
  const onRules = vi.fn();
  await using _screen = await render(<Section initial={draft()} onRules={onRules} />);

  await trigger("Shape for Left for you: Squircle (Default)").click();
  await page
    .getByRole("group", { name: "Bot shape" })
    .getByRole("button", { name: "Star" })
    .click();
  expect(onRules).toHaveBeenLastCalledWith(
    expect.objectContaining({
      ruleShapes: { workDuration: null, leftOnDelivered: "star", lastCalled: null },
    }),
  );
  await expect.element(page.getByRole("group", { name: "Bot shape" })).not.toBeInTheDocument();
  const star = trigger("Shape for Left for you: Star");
  await expect.element(star).toHaveFocus();

  await star.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("group", { name: "Bot shape" })).not.toBeInTheDocument();
  await expect.element(star).toHaveFocus();
  expect(onRules).toHaveBeenCalledOnce();

  await star.click();
  await page.getByRole("button", { name: "Squircle (Default)", exact: true }).click();
  expect(onRules).toHaveBeenLastCalledWith(
    expect.objectContaining({
      ruleShapes: { workDuration: null, leftOnDelivered: null, lastCalled: null },
    }),
  );
  await expect.element(trigger("Shape for Left for you: Squircle (Default)")).toHaveFocus();
});

it("enables the after time once Since last activity has a shape, starting at 2h", async () => {
  state.icon = { iconRules: DEFAULT_BOT_ICON_RULES, times: QUIET };
  const onRules = vi.fn();
  await using _screen = await render(
    <Section initial={draft({ lastCalledShapeAfterMinutes: 0 })} onRules={onRules} />,
  );
  await expect.element(afterField()).toBeDisabled();

  await trigger("Shape for Since last activity: Squircle (Default)").click();
  await page
    .getByRole("group", { name: "Bot shape" })
    .getByRole("button", { name: "Clover" })
    .click();
  await expect.element(afterField()).toBeEnabled();
  await expect.element(afterField()).toHaveValue("2h");
  expect(onRules).toHaveBeenLastCalledWith(
    expect.objectContaining({ lastCalledShapeAfterMinutes: 120, lastCalledInvalidText: null }),
  );
});

it("rejects an after time under 1m with a message, and keeps the text in the draft", async () => {
  state.icon = { iconRules: DEFAULT_BOT_ICON_RULES, times: QUIET };
  const onRules = vi.fn();
  const clover = { ...DEFAULT_BOT_ICON_RULES.ruleShapes, lastCalled: "clover" as const };
  await using _screen = await render(
    <Section initial={draft({ ruleShapes: clover })} onRules={onRules} />,
  );
  const message = "Use at least 1m, in minutes, hours or days, like 15m, 16h or 2d.";

  await userEvent.fill(afterField(), "0m");
  await userEvent.keyboard("{Enter}");
  expect(onRules).toHaveBeenLastCalledWith(
    expect.objectContaining({ lastCalledShapeAfterMinutes: 120, lastCalledInvalidText: "0m" }),
  );
  await expect.element(afterField()).toHaveAttribute("aria-invalid", "true");
  await expect.element(afterField()).toHaveAccessibleDescription(message);

  await userEvent.fill(afterField(), "45m");
  await userEvent.keyboard("{Enter}");
  expect(onRules).toHaveBeenLastCalledWith(
    expect.objectContaining({ lastCalledShapeAfterMinutes: 45, lastCalledInvalidText: null }),
  );
  await expect.element(afterField()).not.toHaveAttribute("aria-invalid");
  await expect.element(page.getByText(message)).not.toBeInTheDocument();
});

it("marks the rule showing now, without an elapsed time", async () => {
  const cloud = { ...DEFAULT_BOT_ICON_RULES.ruleShapes, workDuration: "cloud" as const };
  state.icon = { iconRules: DEFAULT_BOT_ICON_RULES, times: WORKING };
  await using screen = await render(<Section initial={draft({ ruleShapes: cloud })} />);

  const working = screen.container.querySelectorAll("li")[0]!;
  await expect.element(page.getByText("Showing now", { exact: true })).toBeVisible();
  expect(working.textContent).toContain("Showing now");
  expect(screen.container.textContent).not.toContain("Showing now ·");
  expect(screen.container.textContent).not.toContain("Showing the Default Icon now");
});

it("marks no rule while muted and says only the Default Icon shows", async () => {
  const cloud = { ...DEFAULT_BOT_ICON_RULES.ruleShapes, workDuration: "cloud" as const };
  state.icon = { iconRules: DEFAULT_BOT_ICON_RULES, times: WORKING };
  await using screen = await render(<Section initial={draft({ ruleShapes: cloud })} muted />);

  await expect.element(page.getByText("Muted: only the Default Icon shows")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Showing now");
  await expect.element(trigger("Shape for Working: Cloud")).toBeEnabled();
});
