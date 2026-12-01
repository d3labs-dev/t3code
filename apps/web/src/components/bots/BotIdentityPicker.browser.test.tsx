import "~/index.css";
import { botIconRulesDraft } from "@t3tools/client-runtime/bot-form";
import { DEFAULT_BOT_ICON_RULES } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

vi.mock(import("../../state/bots"), async (original) => ({
  ...(await original()),
  useBotIconState: (() => null) as never,
}));

import { render } from "../../../test/render";
import { BotIdentityPicker, type BotIdentityPickerIconRules } from "./BotIdentityPicker";

const UPLOAD = "data:image/png;base64,iVBORw0KGgo=";
const iconRules: BotIdentityPickerIconRules = {
  value: botIconRulesDraft(DEFAULT_BOT_ICON_RULES),
  onChange: () => {},
  muted: false,
};

const picker = (icon: string, rules?: BotIdentityPickerIconRules) => (
  <BotIdentityPicker
    icon={icon}
    color="#6366f1"
    onIconChange={() => {}}
    onColorChange={() => {}}
    {...(rules ? { iconRules: rules } : {})}
  />
);

it("adds the icon timeline under an uploaded Default Icon, only from Bot settings", async () => {
  await using settings = await render(picker(UPLOAD, iconRules));
  expect(settings.getByText("Icon timeline").element()).toBeTruthy();
  expect(settings.container.textContent).not.toContain("Shapes by rule");

  await using newBot = await render(picker(UPLOAD));
  expect(newBot.container.textContent).not.toContain("Icon timeline");
});

it("points to the timeline from Upload while the Default Icon isn't an image", async () => {
  await using screen = await render(picker("squircle", iconRules));
  await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  expect(screen.getByText("Choose an image to add an icon timeline.").element()).toBeTruthy();
  expect(screen.container.textContent).not.toContain("Icon timeline");

  await using newBot = await render(picker("squircle"));
  await userEvent.click(newBot.getByRole("button", { name: "Upload" }));
  expect(newBot.container.textContent).not.toContain("icon timeline");
});

it("adds shapes by rule under a built-in shape Default Icon, only from Bot settings", async () => {
  await using settings = await render(picker("squircle", iconRules));
  expect(settings.getByText("Shapes by rule").element()).toBeTruthy();

  await using emoji = await render(picker("🦊", iconRules));
  await userEvent.click(emoji.getByRole("button", { name: "Shape", exact: true }));
  expect(emoji.container.textContent).not.toContain("Shapes by rule");

  await using newBot = await render(picker("squircle"));
  expect(newBot.container.textContent).not.toContain("Shapes by rule");
});
