import "~/index.css";
import { BOT_AVATAR_SHAPES, DEFAULT_BOT_AVATAR_SHAPE } from "@t3tools/client-runtime/bot-avatar";
import {
  BotId,
  botAvatarReference,
  DEFAULT_BOT_ICON_RULES,
  EnvironmentId,
  type BotIconRules,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import type { BotIconState } from "../../state/bots";

const state = vi.hoisted(() => ({ icon: null as unknown, unresolved: new Set<string>() }));

vi.mock(import("../../state/bots"), async (original) => ({
  ...(await original()),
  useBotIconState: ((owner: unknown) => (owner === null ? null : state.icon)) as never,
}));
vi.mock(import("../../state/assets"), async (original) => ({
  ...(await original()),
  botAvatarUrlAtom: ((target: { reference: string }) => ({
    url: state.unresolved.has(target.reference) ? null : imageUrl(target.reference),
  })) as never,
}));
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: ((atom: { url?: string }) => atom.url ?? null) as never,
}));

import { act, fakeTimers, render } from "../../../test/render";
import { BotAvatar } from "./BotAvatar";

function imageUrl(reference: string) {
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" data-ref="${reference}"/>`,
  )}`;
}

const NOW = Date.UTC(2026, 10, 30, 12);
const owner = { environmentId: EnvironmentId.make("local"), bot: { id: BotId.make("bot") } };
const reference = (digit: string) => botAvatarReference(digit.repeat(64), "webp");
const DEFAULT_IMAGE = reference("0");
const QUIET = reference("a");
const QUIETER = reference("b");

const iconState = (iconRules: BotIconRules, times: Partial<BotIconState["times"]>) => ({
  iconRules,
  times: { workStartMs: null, leftForYouSinceMs: null, lastActionMs: null, ...times },
});

const LAST_CALLED_TIMELINE: BotIconRules = {
  ...DEFAULT_BOT_ICON_RULES,
  timelines: {
    ...DEFAULT_BOT_ICON_RULES.timelines,
    lastCalled: [
      { startMinutes: 0, image: QUIET },
      { startMinutes: 1, image: QUIETER },
    ],
  },
};

const shownImage = (container: HTMLElement) => container.querySelector("img")?.getAttribute("src");

it("swaps to the next timeline image when its minute comes, without a tick", async () => {
  using _timers = fakeTimers({ now: NOW });
  state.icon = iconState(LAST_CALLED_TIMELINE, { lastActionMs: NOW - 30_000 });

  await using screen = await render(<BotAvatar icon={DEFAULT_IMAGE} color="blue" owner={owner} />);
  expect(shownImage(screen.container)).toBe(imageUrl(QUIET));
  expect(vi.getTimerCount()).toBe(1);

  await act(() => vi.advanceTimersByTime(29_999));
  expect(shownImage(screen.container)).toBe(imageUrl(QUIET));

  await act(() => vi.advanceTimersByTime(1));
  expect(shownImage(screen.container)).toBe(imageUrl(QUIETER));
  expect(vi.getTimerCount()).toBe(0);
});

it("shows a rule's shape in place of a shape Default Icon", async () => {
  state.icon = iconState(
    {
      ...DEFAULT_BOT_ICON_RULES,
      ruleShapes: { ...DEFAULT_BOT_ICON_RULES.ruleShapes, workDuration: "star" },
    },
    { workStartMs: NOW },
  );
  const star = BOT_AVATAR_SHAPES.find((shape) => shape.id === "star")!;

  await using screen = await render(
    <BotAvatar icon="squircle" color="blue" owner={owner} status="working" />,
  );
  expect(screen.container.querySelector("path")?.getAttribute("d")).toBe(star.path);
});

it("shows an editor's draft rules against the Bot's live times, new uploads included", async () => {
  state.icon = iconState(LAST_CALLED_TIMELINE, { lastActionMs: NOW });
  const upload = "data:image/png;base64,iVBORw0KGgo=";
  const draft = {
    ...LAST_CALLED_TIMELINE,
    timelines: {
      ...LAST_CALLED_TIMELINE.timelines,
      lastCalled: [{ startMinutes: 0, image: upload }],
    },
  };

  await using screen = await render(
    <BotAvatar icon={DEFAULT_IMAGE} color="blue" owner={owner} iconRules={draft} />,
  );
  expect(shownImage(screen.container)).toBe(upload);
});

it("keeps the Default Icon for a muted Bot, grayed out, and where it is being edited", async () => {
  state.icon = iconState(LAST_CALLED_TIMELINE, { lastActionMs: NOW });

  await using muted = await render(
    <BotAvatar icon={DEFAULT_IMAGE} color="blue" owner={owner} muted />,
  );
  expect(shownImage(muted.container)).toBe(imageUrl(DEFAULT_IMAGE));
  expect(muted.container.querySelector("[data-bot-avatar]")?.classList).toContain("grayscale");

  await using editing = await render(
    <BotAvatar icon={DEFAULT_IMAGE} color="blue" owner={owner} defaultIconOnly />,
  );
  expect(shownImage(editing.container)).toBe(imageUrl(DEFAULT_IMAGE));
});

it("falls back to the default shape when an image's URL resolves to nothing", async () => {
  const gone = reference("c");
  state.icon = iconState(DEFAULT_BOT_ICON_RULES, {});
  state.unresolved = new Set([gone]);

  await using screen = await render(<BotAvatar icon={QUIET} color="blue" owner={owner} />);
  expect(shownImage(screen.container)).toBe(imageUrl(QUIET));

  await screen.rerender(<BotAvatar icon={gone} color="blue" owner={owner} />);
  expect(shownImage(screen.container)).toBeUndefined();
  expect(screen.container.querySelector("path")?.getAttribute("d")).toBe(
    DEFAULT_BOT_AVATAR_SHAPE.path,
  );
});
