import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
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
  dispatchedCommands,
  installFakeEnvironment,
  threadWithCard,
  type FakeDriver,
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

it("shows each option's description and sends the answer typed in Other", async () => {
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
        other: true,
      },
    ],
    actions: [{ id: "send", label: "Send", primary: true }],
  });
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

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
