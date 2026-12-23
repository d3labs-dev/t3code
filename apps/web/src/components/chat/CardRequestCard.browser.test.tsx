import { createMemoryHistory } from "@tanstack/react-router";
import { CARD_QUESTION_ID } from "@t3tools/contracts/cardQuestions";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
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
  threadWithApproval,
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

it("turns the composer into the answer box while a card waits, then sends the answer", async () => {
  const thread = threadWithCard("card-composer", {
    title: "Which plan fits?",
    body: "The trial ends Friday.",
    topic: "plan",
    field: {
      type: "choice",
      name: "plan",
      label: "Plan",
      options: [
        { label: "Basic", description: "One seat, community support" },
        { label: "Pro", description: "Five seats and priority support" },
      ],
    },
    actions: [{ id: "send", label: "Send", primary: true }],
  });
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await renderThread(thread);

  await expect.element(page.getByText("Five seats and priority support")).toBeVisible();
  // The question is already on screen, so the composer has no reason to wait.
  await expect
    .element(
      page.getByText("Type your own answer, or leave this blank to use the selected option"),
      {
        timeout: 2_000,
      },
    )
    .toBeVisible();
  await userEvent.fill(page.getByRole("textbox", { name: /^Message/ }), "Team of twelve");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "runtime-request.respond",
        answers: { [CARD_QUESTION_ID]: "Team of twelve" },
      }),
    ),
  );
});

it("answers a card of buttons with the user's own words", async () => {
  const thread = threadWithCard("card-own-words", {
    title: "Merge the pricing page?",
    body: "The pricing PR is green and reviewed.",
    topic: "merge-pricing",
    actions: [
      { id: "merge", label: "Merge" },
      { id: "wait", label: "Not yet" },
    ],
  });
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await renderThread(thread);

  await expect.element(page.getByRole("button", { name: /^Not yet/ })).toBeVisible();
  await userEvent.fill(page.getByRole("textbox", { name: /^Message/ }), "Merge after the demo");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "runtime-request.respond",
        answers: { [CARD_QUESTION_ID]: "Merge after the demo" },
      }),
    ),
  );
});

it("gives the composer back to chat while a docked card is collapsed", async () => {
  const thread = threadWithCard("card-collapsed", {
    title: "Merge the pricing page?",
    body: "The pricing PR is green and reviewed.",
    topic: "merge-pricing",
    actions: [
      { id: "merge", label: "Merge" },
      { id: "wait", label: "Not yet" },
    ],
  });
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await renderThread(thread);

  await userEvent.click(
    page.getByRole("button", { name: /^Merge the pricing page\?/, expanded: true }),
  );
  await userEvent.fill(page.getByRole("textbox", { name: /^Message/ }), "One question first");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: "One question first" }),
    ),
  );
  expect(dispatchedCommands().map((command) => command.type)).not.toContain(
    "runtime-request.respond",
  );
  await expect
    .element(page.getByRole("button", { name: /^Merge the pricing page\?/, expanded: false }))
    .toBeVisible();
});

it("docks a waiting approval as one card the user answers, with nothing to fold it away", async () => {
  const thread = threadWithApproval("approval-docked", "pnpm install --frozen-lockfile");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await renderThread(thread);

  const card = page.getByRole("group", { name: "Command approval" });
  await expect.element(card.getByText("pnpm install --frozen-lockfile")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Collapse the card" }))
    .not.toBeInTheDocument();

  await card.getByRole("button", { name: "Approve" }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "runtime-request.respond",
        requestId: "approval-docked-approval",
        decision: "accept",
      }),
    ),
  );
});

it("opens a file link in the card's body where the chat's own file links open", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithCard("card-file-link", {
    title: "Merge it?",
    body: "Proof: [notes.md](./notes.md)",
    topic: "merge",
    actions: [{ id: "merge", label: "Merge", primary: true }],
  });
  using _environment = installFakeEnvironment([thread]);
  // A file link checks that its file exists before it opens.
  using _metadata = answerRpc(
    WS_METHODS.filesystemGetMetadata,
    (input: { readonly paths: ReadonlyArray<string> }) =>
      Effect.succeed({ entries: input.paths.map(() => ({ kind: "file" })) }),
  );
  await using _app = await renderThread(thread);

  await userEvent.click(page.getByRole("link", { name: "notes.md" }));

  await expect.element(page.getByRole("dialog", { name: "notes.md" })).toBeVisible();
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
