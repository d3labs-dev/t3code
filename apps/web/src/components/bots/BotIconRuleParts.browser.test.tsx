import "~/index.css";
import { botIconRulesDraft } from "@t3tools/client-runtime/bot-form";
import {
  BOT_ICON_RULE_DEFAULT_ORDER,
  BotId,
  type BotIconRule,
  type BotIconRules,
  botAvatarReference,
  DEFAULT_BOT_ICON_RULES,
  EnvironmentId,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({ icon: null as unknown }));

vi.mock(import("../../state/bots"), async (original) => ({
  ...(await original()),
  useBotIconState: ((owner: unknown) => (owner === null ? null : state.icon)) as never,
}));

import { act, fakeTimers, render } from "../../../test/render";
import {
  BotIconNowBadge,
  BotIconRuleOrderList,
  BotIconTimeField,
  useDraftBotIconResolution,
} from "./BotIconRuleParts";

const NOW = Date.UTC(2026, 11, 1, 12);
const MINUTE = 60_000;
const owner = { environmentId: EnvironmentId.make("local"), bot: { id: BotId.make("bot") } };
const IMAGE_ICON = botAvatarReference("0".repeat(64), "webp");
const LAST_CALLED_AT_0: BotIconRules = {
  ...DEFAULT_BOT_ICON_RULES,
  timelines: {
    ...DEFAULT_BOT_ICON_RULES.timelines,
    lastCalled: [{ startMinutes: 0, image: botAvatarReference("a".repeat(64), "webp") }],
  },
};

function NowBadge() {
  const { rule, elapsedMinutes } = useDraftBotIconResolution(
    owner,
    IMAGE_ICON,
    botIconRulesDraft(LAST_CALLED_AT_0),
    false,
  );
  return rule === null ? null : <BotIconNowBadge elapsedMinutes={elapsedMinutes} />;
}

it("counts the now badge up once a minute while the editor is open", async () => {
  using _timers = fakeTimers({ now: NOW });
  state.icon = {
    iconRules: DEFAULT_BOT_ICON_RULES,
    times: { workStartMs: null, leftForYouSinceMs: null, lastActionMs: NOW - 17.5 * MINUTE },
  };

  await using screen = await render(<NowBadge />);
  expect(screen.container.textContent).toBe("Showing now · 17m");
  expect(vi.getTimerCount()).toBe(1);

  await act(() => vi.advanceTimersByTime(MINUTE / 2 - 1));
  expect(screen.container.textContent).toBe("Showing now · 17m");

  await act(() => vi.advanceTimersByTime(1));
  expect(screen.container.textContent).toBe("Showing now · 18m");
  expect(vi.getTimerCount()).toBe(1);
});

function RuleOrder() {
  const [order, setOrder] = useState<ReadonlyArray<BotIconRule>>(BOT_ICON_RULE_DEFAULT_ORDER);
  return (
    <BotIconRuleOrderList
      label="Icon rules, highest first"
      mode="timeline"
      order={order}
      onOrderChange={setOrder}
      disabled={false}
      renderHeaderAdornment={(rule) => <span>{`${rule} badge`}</span>}
    />
  );
}

const titles = (container: HTMLElement) =>
  [...container.querySelectorAll("li")].map(
    (item) => item.querySelector(".font-medium")?.textContent,
  );
const focusedLabel = () => document.activeElement?.getAttribute("aria-label");

it("moves a rule with its arrows, keeps focus on the pressed arrow and announces the move", async () => {
  await using screen = await render(<RuleOrder />);
  expect(titles(screen.container)).toEqual(["Working", "Left for you", "Since last activity"]);
  expect(screen.getByText("leftOnDelivered badge").element()).toBeTruthy();

  await userEvent.click(screen.getByRole("button", { name: "Move Working down" }));
  expect(titles(screen.container)).toEqual(["Left for you", "Working", "Since last activity"]);
  expect(focusedLabel()).toBe("Move Working down");
  expect(screen.container.querySelector("[aria-live=polite]")?.textContent).toBe(
    "Working moved to position 2",
  );

  await userEvent.keyboard("{Enter}");
  expect(titles(screen.container)).toEqual(["Left for you", "Since last activity", "Working"]);
  expect(screen.container.querySelector("[aria-live=polite]")?.textContent).toBe(
    "Working moved to position 3",
  );
  // Down is disabled at the bottom, so focus stays on the item through its other arrow.
  expect(focusedLabel()).toBe("Move Working up");
});

function TimeField(props: {
  readonly onCommit: (minutes: number | null, text: string) => void;
  readonly min?: number;
}) {
  const [value, setValue] = useState({ minutes: 15, invalidText: null as string | null });
  return (
    <BotIconTimeField
      minutes={value.minutes}
      invalidText={value.invalidText}
      invalid={value.invalidText !== null}
      min={props.min ?? 0}
      aria-label="Start time"
      onCommit={(minutes, text) => {
        props.onCommit(minutes, text);
        setValue((current) =>
          minutes === null ? { ...current, invalidText: text } : { minutes, invalidText: null },
        );
      }}
    />
  );
}

it("commits a time on Enter or blur and shows its short form", async () => {
  const onCommit = vi.fn();
  await using screen = await render(<TimeField onCommit={onCommit} />);
  const field = screen.getByRole("textbox", { name: "Start time" });
  expect(field.element()).toHaveProperty("value", "15m");
  expect(getComputedStyle(field.element()).textAlign).toBe("center");

  await userEvent.fill(field, "120m");
  expect(onCommit).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(onCommit).toHaveBeenLastCalledWith(120, "120m");
  expect(field.element()).toHaveProperty("value", "2h");

  await userEvent.fill(field, "2 D");
  await userEvent.tab();
  expect(onCommit).toHaveBeenLastCalledWith(2_880, "2 D");
  expect(field.element()).toHaveProperty("value", "2d");
  expect(onCommit).toHaveBeenCalledTimes(2);
});

it("keeps unreadable text as typed and marks it invalid until a valid commit", async () => {
  const onCommit = vi.fn();
  await using screen = await render(<TimeField onCommit={onCommit} min={1} />);
  const field = screen.getByRole("textbox", { name: "Start time" });

  await userEvent.fill(field, "1.5h");
  await userEvent.keyboard("{Enter}");
  expect(onCommit).toHaveBeenLastCalledWith(null, "1.5h");
  expect(field.element()).toHaveProperty("value", "1.5h");
  expect(field.element().getAttribute("aria-invalid")).toBe("true");

  await userEvent.fill(field, "0m");
  await userEvent.keyboard("{Enter}");
  expect(onCommit).toHaveBeenLastCalledWith(null, "0m");

  await userEvent.fill(field, "30m");
  await userEvent.keyboard("{Enter}");
  expect(onCommit).toHaveBeenLastCalledWith(30, "30m");
  expect(field.element().hasAttribute("aria-invalid")).toBe(false);
});

it("reverts on Escape without closing what holds it, and passes Escape on when unedited", async () => {
  const onCommit = vi.fn();
  const onOuterEscape = vi.fn();
  await using screen = await render(
    <div onKeyDown={(event) => event.key === "Escape" && onOuterEscape()}>
      <TimeField onCommit={onCommit} />
    </div>,
  );
  const field = screen.getByRole("textbox", { name: "Start time" });

  await userEvent.fill(field, "45m");
  await userEvent.keyboard("{Escape}");
  expect(field.element()).toHaveProperty("value", "15m");
  expect(onOuterEscape).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  expect(onOuterEscape).toHaveBeenCalledOnce();
  await userEvent.tab();
  expect(onCommit).not.toHaveBeenCalled();
});
