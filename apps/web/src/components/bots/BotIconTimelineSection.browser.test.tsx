import "~/index.css";
import { type BotIconRulesDraft, botIconRulesDraft } from "@t3tools/client-runtime/bot-form";
import {
  type BotIconImageInput,
  type BotIconRule,
  BotId,
  botAvatarReference,
  DEFAULT_BOT_ICON_RULES,
  EnvironmentId,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  urls: new Map<string, string>(),
  failed: new Set<string>(),
  read: (_file: Blob): Promise<string> => Promise.reject(new Error("unset")),
}));

vi.mock(import("../../state/assets"), async (original) => ({
  ...(await original()),
  botAvatarUrlAtom: ((target: { reference: string }) => ({ urlOf: target.reference })) as never,
  assetEnvironment: {
    createUrl: ((target: { input: { resource: { avatar: string } } }) => ({
      resultOf: target.input.resource.avatar,
    })) as never,
  } as never,
}));
vi.mock(import("@effect/atom-react"), async (original) => {
  const real = await original();
  return {
    ...real,
    useAtomValue: ((atom: { urlOf?: string; resultOf?: string }) => {
      if (atom.urlOf !== undefined) return state.urls.get(atom.urlOf) ?? null;
      if (atom.resultOf !== undefined) {
        return { _tag: state.failed.has(atom.resultOf) ? "Failure" : "Initial" };
      }
      return real.useAtomValue(atom as never);
    }) as never,
  };
});
vi.mock(import("./readAvatarImage"), () => ({
  readAvatarImage: ((file: Blob) => state.read(file)) as never,
}));

import { act, render, stubGlobal } from "../../../test/render";
import { toastManager } from "../ui/toast";
import type { DraftBotIconResolution } from "./BotIconRuleParts";
import { BotIconTimelineSection } from "./BotIconTimelineSection";

function setup(read: (file: Blob) => Promise<string> = (file) => Promise.resolve(upload(file))) {
  state.urls.clear();
  state.failed.clear();
  state.read = read;
}

const owner = { environmentId: EnvironmentId.make("local"), bot: { id: BotId.make("bot") } };
const IMAGE_ICON = botAvatarReference("0".repeat(64), "webp");
const NO_RULE: DraftBotIconResolution = { rule: null, glyph: "default", elapsedMinutes: null };
const stored = (digit: string) => botAvatarReference(digit.repeat(64), "webp");
const upload = (file: Blob | string) =>
  `data:image/webp;base64,${typeof file === "string" ? file : (file as File).name}`;
const png = (name = "face.png", type = "image/png") => new File(["png"], name, { type });

function draft(
  timelines: Partial<Record<BotIconRule, ReadonlyArray<readonly [number, BotIconImageInput]>>>,
): BotIconRulesDraft {
  const entries = (rule: BotIconRule) =>
    (timelines[rule] ?? []).map(([startMinutes, image]) => ({ startMinutes, image }));
  return botIconRulesDraft({
    ...DEFAULT_BOT_ICON_RULES,
    timelines: {
      workDuration: entries("workDuration"),
      leftOnDelivered: entries("leftOnDelivered"),
      lastCalled: entries("lastCalled"),
    },
  } as never);
}

function Timeline(props: {
  readonly initial: BotIconRulesDraft;
  readonly resolution?: DraftBotIconResolution;
  readonly muted?: boolean;
  readonly disabled?: boolean;
  readonly onChange?: (rules: BotIconRulesDraft) => void;
  readonly onOuterEscape?: () => void;
}) {
  const [rules, setRules] = useState(props.initial);
  return (
    <div onKeyDown={(event) => event.key === "Escape" && props.onOuterEscape?.()}>
      <BotIconTimelineSection
        icon={IMAGE_ICON}
        color="#6366f1"
        visualStyle={undefined}
        owner={owner}
        rules={rules}
        onRulesChange={(next) => {
          setRules(next);
          props.onChange?.(next);
        }}
        muted={props.muted ?? false}
        disabled={props.disabled ?? false}
        resolution={props.resolution ?? NO_RULE}
      />
    </div>
  );
}

const fields = (container: HTMLElement, rule: string) => [
  ...container.querySelectorAll<HTMLInputElement>(`input[aria-label$=" of ${rule}"]`),
];
const times = (container: HTMLElement, rule: string) =>
  fields(container, rule).map((field) => field.value);
const fileInput = (container: HTMLElement) =>
  page.elementLocator(container.querySelector<HTMLInputElement>("input[type=file]")!);
const focusedLabel = () => document.activeElement?.getAttribute("aria-label");

async function drop(target: Element, ...files: ReadonlyArray<File>) {
  const dataTransfer = new DataTransfer();
  for (const file of files) dataTransfer.items.add(file);
  const event = new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true });
  await act(() => target.dispatchEvent(event));
  return event;
}

it("adds an image by click or drop with a suggested time, focused and selected", async () => {
  const reads = Promise.withResolvers<string>();
  setup(() => reads.promise);
  await using screen = await render(<Timeline initial={draft({})} />);
  const add = screen.getByRole("button", { name: "Add an image to Working" });
  expect(screen.getByText("No images yet. This rule is skipped.").all()).toHaveLength(3);

  await userEvent.click(add);
  await userEvent.upload(fileInput(screen.container), png());
  await expect.element(screen.getByRole("status", { name: "Loading" })).toBeVisible();
  await expect.element(add).toBeDisabled();

  await act(() => reads.resolve(upload("first")));
  await expect.element(add).toBeEnabled();
  const first = fields(screen.container, "Working")[0]!;
  expect(times(screen.container, "Working")).toEqual(["0m"]);
  expect(document.activeElement).toBe(first);
  expect([first.selectionStart, first.selectionEnd]).toEqual([0, 2]);
  expect(screen.container.querySelector("img")?.getAttribute("src")).toBe(upload("first"));

  state.read = (file) => Promise.resolve(upload(file));
  await drop(add.element(), png("second.png"), png("ignored.png"));
  await vi.waitFor(() => expect(times(screen.container, "Working")).toEqual(["0m", "15m"]));
  expect(document.activeElement).toBe(fields(screen.container, "Working")[1]);
  expect(screen.getByText("2/6").element()).toBeTruthy();
});

it("suggests the latest start + 15m, and flags it past 365d without clamping", async () => {
  setup();
  await using screen = await render(
    <Timeline
      initial={draft({
        leftOnDelivered: [[30, stored("a")]],
        lastCalled: [[525_600, stored("b")]],
      })}
    />,
  );

  await drop(screen.getByRole("button", { name: "Add an image to Left for you" }).element(), png());
  await vi.waitFor(() => expect(times(screen.container, "Left for you")).toEqual(["30m", "45m"]));

  await drop(
    screen.getByRole("button", { name: "Add an image to Since last activity" }).element(),
    png(),
  );
  await vi.waitFor(() =>
    expect(times(screen.container, "Since last activity")).toEqual(["365d", "525615m"]),
  );
  const flagged = fields(screen.container, "Since last activity")[1]!;
  expect(flagged.getAttribute("aria-invalid")).toBe("true");
  const message = document.getElementById(flagged.getAttribute("aria-describedby")!);
  expect(message?.textContent).toBe(
    "Use a whole number of minutes, hours or days, like 15m, 16h or 2d.",
  );
});

it("refuses GIFs and other types before reading, by MIME type or else by extension", async () => {
  const read = vi.fn((file: Blob) => Promise.resolve(upload(file)));
  setup(read);
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(<Timeline initial={draft({})} />);
  const add = screen.getByRole("button", { name: "Add an image to Working" }).element();

  await drop(add, new File(["gif"], "spin.png", { type: "image/gif" }));
  await drop(add, new File(["gif"], "spin.GIF", { type: "" }));
  expect(read).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledTimes(2);
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "error",
      title: "Unsupported image",
      description: "Choose a PNG, JPEG or WebP. GIFs can't be used in an icon timeline.",
    }),
  );

  await drop(add, new File(["webp"], "face.WEBP", { type: "" }));
  await vi.waitFor(() => expect(times(screen.container, "Working")).toEqual(["0m"]));
});

it("reports an image it can't read and adds nothing", async () => {
  setup(() => Promise.reject(new Error("Corrupt image")));
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(<Timeline initial={draft({})} />);
  const add = screen.getByRole("button", { name: "Add an image to Working" });

  await drop(add.element(), png());
  await expect.element(add).toBeEnabled();
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Could not read image", description: "Corrupt image" }),
  );
  expect(times(screen.container, "Working")).toEqual([]);
});

it("replaces by click or drop, and a full rule takes drops only on its tiles", async () => {
  setup();
  const full = Array.from(
    { length: 6 },
    (_, index) => [100 + index * 10, stored(String(index))] as const,
  );
  await using screen = await render(
    <Timeline initial={draft({ workDuration: [[0, stored("a")]], lastCalled: full })} />,
  );
  const images = () => [...screen.container.querySelectorAll("img")].map((image) => image.src);

  await userEvent.click(screen.getByRole("button", { name: "Replace image at 0m" }));
  await userEvent.upload(fileInput(screen.container), png("clicked.png"));
  await vi.waitFor(() => expect(images()).toEqual([upload("clicked.png")]));
  expect(times(screen.container, "Working")).toEqual(["0m"]);

  const addToFull = screen.getByRole("button", { name: "Add an image to Since last activity" });
  await expect.element(addToFull).toBeDisabled();
  expect(addToFull.element().closest("div")?.textContent).toBe("Full");
  expect(screen.getByText("6/6").element().className).toContain("text-warning-foreground");
  const card = screen.getByText("Since last activity").element();
  expect((await drop(addToFull.element(), png("nope.png"))).defaultPrevented).toBe(true);
  expect((await drop(card, png("nope.png"))).defaultPrevented).toBe(true);

  await drop(
    screen.getByRole("button", { name: "Replace image at 150m" }).element(),
    png("dropped.png"),
  );
  await vi.waitFor(() => expect(images()).toEqual([upload("clicked.png"), upload("dropped.png")]));
  expect(times(screen.container, "Since last activity")).toHaveLength(6);
});

it("removes without asking and moves focus to the next tile, or to Add", async () => {
  setup();
  await using screen = await render(
    <Timeline
      initial={draft({
        workDuration: [
          [0, stored("a")],
          [15, stored("b")],
        ],
      })}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Remove image at 0m" }));
  expect(times(screen.container, "Working")).toEqual(["15m"]);
  expect(focusedLabel()).toBe("Replace image at 15m");

  await userEvent.click(screen.getByRole("button", { name: "Remove image at 15m" }));
  expect(times(screen.container, "Working")).toEqual([]);
  expect(focusedLabel()).toBe("Add an image to Working");
});

it("re-sorts on commit with a 150ms slide, keeping focus in the moved field after Enter", async () => {
  setup();
  using animate = vi.spyOn(Element.prototype, "animate");
  await using screen = await render(
    <Timeline
      initial={draft({
        workDuration: [
          [0, stored("a")],
          [15, stored("b")],
          [30, stored("c")],
        ],
      })}
    />,
  );

  const moved = fields(screen.container, "Working")[0]!;
  await userEvent.fill(page.elementLocator(moved), "1h");
  await userEvent.keyboard("{Enter}");
  expect(times(screen.container, "Working")).toEqual(["15m", "30m", "1h"]);
  expect(document.activeElement).toBe(moved);
  expect(fields(screen.container, "Working")[2]).toBe(moved);
  expect(animate).toHaveBeenCalledWith(expect.anything(), { duration: 150, easing: "ease-out" });

  animate.mockClear();
  using _reducedMotion = stubGlobal(
    "matchMedia",
    (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" }) as never,
  );
  await userEvent.fill(page.elementLocator(moved), "5m");
  await userEvent.tab();
  expect(times(screen.container, "Working")).toEqual(["5m", "15m", "30m"]);
  expect(animate).not.toHaveBeenCalled();
  expect(document.activeElement).not.toBe(moved);
});

it("flags unreadable and repeated times under the track, and Escape restores the last good time", async () => {
  setup();
  const onChange = vi.fn();
  const onOuterEscape = vi.fn();
  await using screen = await render(
    <Timeline
      initial={draft({
        workDuration: [
          [0, stored("a")],
          [15, stored("b")],
          [30, stored("c")],
        ],
        leftOnDelivered: [[15, stored("d")]],
      })}
      onChange={onChange}
      onOuterEscape={onOuterEscape}
    />,
  );
  const [, second, third] = fields(screen.container, "Working");
  const message = () =>
    document.getElementById(second!.getAttribute("aria-describedby") ?? "")?.textContent ??
    document.getElementById(third!.getAttribute("aria-describedby") ?? "")?.textContent;

  await userEvent.fill(page.elementLocator(third!), "0m");
  await userEvent.keyboard("{Enter}");
  expect(times(screen.container, "Working")).toEqual(["0m", "15m", "0m"]);
  expect(third!.getAttribute("aria-invalid")).toBe("true");
  expect(message()).toBe("Another image in this rule already starts at 0m.");
  expect(fields(screen.container, "Left for you")[0]!.hasAttribute("aria-invalid")).toBe(false);

  await userEvent.fill(page.elementLocator(second!), "15s");
  await userEvent.keyboard("{Enter}");
  expect(second!.value).toBe("15s");
  expect(message()).toBe("Use a whole number of minutes, hours or days, like 15m, 16h or 2d.");
  expect(screen.container.querySelectorAll("p.text-destructive")).toHaveLength(1);

  onChange.mockClear();
  await userEvent.keyboard("{Escape}");
  expect(second!.value).toBe("15m");
  expect(second!.hasAttribute("aria-invalid")).toBe(false);
  expect(message()).toBe("Another image in this rule already starts at 0m.");
  expect(onOuterEscape).not.toHaveBeenCalled();
  expect(onChange).toHaveBeenCalledOnce();
  expect(onChange.mock.lastCall?.[0].timelines.workDuration[1]).toMatchObject({
    startMinutes: 15,
    invalidText: null,
  });
});

it("shows loading and missing saved images, and keeps their entries", async () => {
  setup();
  state.failed.add(stored("b"));
  state.urls.set(stored("c"), "data:image/png;base64,broken");
  await using screen = await render(
    <Timeline
      initial={draft({
        workDuration: [
          [0, stored("a")],
          [15, stored("b")],
          [30, stored("c")],
        ],
      })}
    />,
  );
  const tile = (time: string) => screen.getByRole("button", { name: `Replace image at ${time}` });

  expect(tile("0m").element().querySelector("[class*=animate-skeleton]")).not.toBe(null);
  expect(tile("15m").element().querySelector("svg.lucide-image-off")).not.toBe(null);
  expect(tile("15m").element().parentElement?.className).toContain("ring-warning/70");
  await vi.waitFor(() =>
    expect(tile("30m").element().querySelector("svg.lucide-image-off")).not.toBe(null),
  );

  await userEvent.hover(tile("15m"));
  await expect
    .element(page.getByText("Couldn't load this image. Replace or remove it."))
    .toBeVisible();
  expect(times(screen.container, "Working")).toEqual(["0m", "15m", "30m"]);
});

it("marks the rule and entry showing now, and nothing while muted", async () => {
  setup();
  const initial = draft({
    workDuration: [
      [0, upload("a")],
      [15, upload("b")],
      [30, upload("c")],
    ],
  });
  const holding: DraftBotIconResolution = {
    rule: "workDuration",
    glyph: { kind: "image", reference: stored("b") },
    elapsedMinutes: 17,
  };
  const ringed = (container: HTMLElement) =>
    [...container.querySelectorAll(".ring-success")].map((ring) =>
      ring.querySelector("button")?.getAttribute("aria-label"),
    );

  await using showing = await render(<Timeline initial={initial} resolution={holding} />);
  expect(showing.getByText("Showing now · 17m").element()).toBeTruthy();
  expect(ringed(showing.container)).toEqual(["Replace image at 15m"]);
  expect(showing.container.textContent).not.toContain("Showing the Default Icon now");

  await using muted = await render(<Timeline initial={initial} resolution={holding} muted />);
  expect(muted.getByText("Muted: only the Default Icon shows").element()).toBeTruthy();
  expect(muted.container.textContent).not.toContain("Showing now");
  expect(ringed(muted.container)).toEqual([]);

  await using idle = await render(<Timeline initial={initial} />);
  expect(idle.getByText("Showing the Default Icon now").element()).toBeTruthy();
  expect(ringed(idle.container)).toEqual([]);
});

it("disables every control and drop while read-only", async () => {
  const read = vi.fn((file: Blob) => Promise.resolve(upload(file)));
  setup(read);
  await using screen = await render(
    <Timeline initial={draft({ workDuration: [[0, stored("a")]] })} disabled />,
  );

  for (const control of screen.container.querySelectorAll("button, input:not([type=file])")) {
    expect(control).toHaveProperty("disabled", true);
  }
  await drop(screen.getByRole("button", { name: "Add an image to Working" }).element(), png());
  await drop(screen.getByRole("button", { name: "Replace image at 0m" }).element(), png());
  expect(read).not.toHaveBeenCalled();
});
