import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { WS_METHODS } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithCard,
  threadWithSecret,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

async function renderThread(thread: FakeThread) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  return render(<AppRoot router={router} />, { router: false });
}

it("offers Other on every choice and sends the answer typed there", async () => {
  const thread = threadWithCard("card-other", {
    title: "Which plan fits?",
    fields: [
      {
        type: "choice",
        name: "plan",
        label: "Plan",
        options: [
          { label: "Basic", description: "One seat, community support" },
          { label: "Pro", description: "Five seats and priority support" },
        ],
      },
    ],
    actions: [{ id: "send", label: "Send", primary: true }],
  });
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await renderThread(thread);

  await expect.element(page.getByText("Five seats and priority support")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Basic/ }));
  await expect
    .element(page.getByRole("button", { name: /^Basic/ }))
    .toHaveAttribute("aria-pressed", "true");
  await userEvent.fill(page.getByRole("textbox", { name: "Other" }), "Team of twelve");
  await expect
    .element(page.getByRole("button", { name: /^Basic/ }))
    .toHaveAttribute("aria-pressed", "false");
  await userEvent.click(page.getByRole("button", { name: "Send" }));

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "runtime-request.respond",
        card: { actionId: "send", values: { plan: "Team of twelve" } },
      }),
    ),
  );
});

it("asks a card's fields one at a time, and typed Other answers a required page", async () => {
  const thread = threadWithCard("card-steps", {
    title: "Set up the project",
    fields: [
      {
        type: "choice",
        name: "plan",
        label: "Plan",
        options: [{ label: "Basic" }, { label: "Pro" }],
        required: true,
      },
      { type: "text", name: "team", label: "Team name" },
      {
        type: "choice",
        name: "region",
        label: "Region",
        options: [{ label: "EU" }, { label: "US" }],
        required: true,
      },
    ],
    actions: [{ id: "send", label: "Send", primary: true }],
  });
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await renderThread(thread);

  await expect.element(page.getByText("1/3")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Next" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Send" })).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: /^Pro/ }));

  await expect.element(page.getByText("2/3")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Previous" }));
  await expect
    .element(page.getByRole("button", { name: /^Pro/ }))
    .toHaveAttribute("aria-pressed", "true");
  await userEvent.fill(page.getByRole("textbox", { name: "Other" }), "Team of twelve");
  await expect
    .element(page.getByRole("button", { name: /^Pro/ }))
    .toHaveAttribute("aria-pressed", "false");
  await userEvent.click(page.getByRole("button", { name: "Next" }));

  await userEvent.fill(page.getByRole("textbox", { name: "Team name" }), "Platform");
  await userEvent.click(page.getByRole("button", { name: "Next" }));

  await expect.element(page.getByText("3/3")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Send" })).toBeDisabled();
  await userEvent.fill(page.getByRole("textbox", { name: "Other" }), "APAC");
  await userEvent.click(page.getByRole("button", { name: "Send" }));

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "runtime-request.respond",
        card: {
          actionId: "send",
          values: { plan: "Team of twelve", team: "Platform", region: "APAC" },
        },
      }),
    ),
  );
});

it("opens a file link in the card's body in the side panel", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithCard("card-file-link", {
    title: "Merge it?",
    body: "Proof: [notes.md](./notes.md)",
    fields: [],
    actions: [{ id: "merge", label: "Merge", primary: true }],
  });
  using _environment = installFakeEnvironment([thread]);
  await using _app = await renderThread(thread);

  await userEvent.click(page.getByRole("link", { name: "notes.md" }));

  await expect.element(page.getByRole("button", { name: "notes.md", exact: true })).toBeVisible();
});

it("collapses a docked card to its title line and expands it from there", async () => {
  const thread = threadWithCard("card-collapse", {
    title: "What goes in the follow-up?",
    body: "Seven smaller items came up while I was there.",
    fields: [
      {
        type: "choice",
        name: "items",
        label: "Items",
        multiple: true,
        options: [{ label: "Banner copy" }, { label: "Footer links" }],
      },
    ],
    actions: [{ id: "go", label: "Go", primary: true }],
  });
  using _environment = installFakeEnvironment([thread]);
  await using _app = await renderThread(thread);
  const body = page.getByText("Seven smaller items came up while I was there.");
  await expect.element(body).toBeVisible();

  const collapse = page.getByRole("button", { name: "Collapse the card" });
  // The card is already on screen, so its collapse control has no reason to wait.
  await expect.element(collapse, { timeout: 2_000 }).toBeVisible();
  await userEvent.click(collapse);
  await expect.element(body).not.toBeInTheDocument();

  await userEvent.click(
    page.getByRole("button", { name: /What goes in the follow-up\?/, expanded: false }),
  );
  await expect.element(body).toBeVisible();
});

it("shows an answered secret request as upstream's one line: its label and outcome", async () => {
  const thread = threadWithSecret("secret-saved", "GitHub token", "resolved");
  using _environment = installFakeEnvironment([thread]);
  await using _app = await renderThread(thread);

  await expect.element(page.getByText("Answer 0 for secret-saved.")).toBeVisible();
  await expect
    .element(page.getByText("GitHub token · Saved securely and kept private"), { timeout: 1000 })
    .toBeVisible();
});

it("saves a secret from the composer dock without submitting the page", async () => {
  const thread = threadWithSecret("secret-docked", "GitHub token", "pending");
  using _environment = installFakeEnvironment([thread]);
  const answers: unknown[] = [];
  using _answer = answerRpc(WS_METHODS.secretsAnswerRequest, (input: unknown) => {
    answers.push(input);
    return Effect.void;
  });
  const submits: { readonly defaultPrevented: boolean }[] = [];
  const onSubmit = (event: SubmitEvent) =>
    submits.push({ defaultPrevented: event.defaultPrevented });
  window.addEventListener("submit", onSubmit);
  using _submits = { [Symbol.dispose]: () => window.removeEventListener("submit", onSubmit) };
  await using _app = await renderThread(thread);

  await userEvent.fill(page.getByLabelText("GitHub token"), "ghp_example");
  await userEvent.click(page.getByRole("button", { name: "Save securely" }));

  await vi.waitFor(() =>
    expect(answers).toEqual([
      expect.objectContaining({ answer: { type: "save", secret: "ghp_example" } }),
    ]),
  );
  expect(submits.every((submit) => submit.defaultPrevented)).toBe(true);
});
