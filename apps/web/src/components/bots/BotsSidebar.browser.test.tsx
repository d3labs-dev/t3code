import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const bot = (name: string, isPrimary: boolean) => ({
  environmentId: "local",
  status: "idle",
  bot: {
    id: name,
    threadId: name,
    name,
    role: "",
    icon: "bot",
    color: "blue",
    isPrimary,
    groupName: null,
    archivedAt: null,
  },
});

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => true) as never,
}));
vi.mock(import("../../state/bots"), async (original) => ({
  ...(await original()),
  useBotsIndex: (() => ({ bots: [bot("Rushu", false), bot("Navani", true)] })) as never,
  useBotAttention: (() => ({})) as never,
  useResolvedBotIcon: (() => null) as never,
}));
vi.mock(import("./botActions"), async (original) => ({
  ...(await original()),
  useCanCreateBot: (() => true) as never,
  useDefaultBotEnvironmentId: (() => "local") as never,
}));
vi.mock(import("../sidebar/SidebarChrome"), () => ({ SidebarChromeFooter: (() => null) as never }));
vi.mock(import("./BotModeSwitcher"), () => ({ BotModeSwitcher: (() => null) as never }));

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { BotsSidebar } from "./BotsSidebar";

it("lists the primary Bot first, with no star", async () => {
  await using _screen = await render(
    <SidebarProvider>
      <BotsSidebar />
    </SidebarProvider>,
  );
  await expect.element(page.getByRole("button", { name: "Rushu", exact: true })).toBeVisible();
  const names = [...document.querySelectorAll("button")].map((row) => row.textContent);
  expect(names.filter((name) => name === "Navani" || name === "Rushu")).toEqual([
    "Navani",
    "Rushu",
  ]);
  expect(page.getByLabelText("Primary Bot").elements()).toHaveLength(0);
});
