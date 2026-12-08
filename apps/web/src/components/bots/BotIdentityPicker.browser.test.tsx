import "~/index.css";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { BotIdentityPicker } from "./BotIdentityPicker";

it("offers Shape and Upload avatars, not Emoji, even to a Bot whose avatar is an emoji", async () => {
  await using _screen = await render(
    <BotIdentityPicker icon="🦊" color="#4c8de0" onIconChange={() => {}} />,
  );
  const sources = page.getByRole("group", { name: "Avatar source" }).getByRole("button");
  await expect.element(sources.first()).toBeVisible();
  expect(sources.elements().map((element) => element.textContent)).toEqual(["Shape", "Upload"]);
});

it("renders the fork's Bot strings in Spanish from the fork catalog", async () => {
  await using _screen = await render(
    <BotIdentityPicker icon="🦊" color="#4c8de0" onIconChange={() => {}} />,
    { locale: "es" },
  );
  const sources = page.getByRole("group", { name: "Origen del avatar" }).getByRole("button");
  await expect.element(sources.first()).toBeVisible();
  expect(sources.elements().map((element) => element.textContent)).toEqual(["Forma", "Subir"]);
});
