import "~/index.css";
import { BOT_ICON_RULE_DEFAULT_ORDER, type BotIconRule } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { BotIconRuleOrderList, BotIconTimeField } from "./BotIconRuleParts";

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
