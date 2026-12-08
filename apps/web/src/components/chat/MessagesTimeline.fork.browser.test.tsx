import { page } from "vite-plus/test/browser";
import {
  BotId,
  EnvironmentId,
  MessageId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps, type ReactElement } from "react";
import * as DateTime from "effect/DateTime";
import { Atom, type AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { environmentThreadDetails } from "../../state/threads";
import { act, render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import { WorkLogBlock } from "./WorkLog";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import {
  type PendingApproval,
  deriveTimelineEntriesFromVisibleTurnItems,
} from "../../session-logic";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";

const environmentQuery = vi.hoisted(() => ({
  error: "Pull request not found" as string | null,
  data: null as unknown,
  titles: null as Atom.Atom<AsyncResult.AsyncResult<Record<ThreadId, string>, never>> | null,
  titleEnvironments: [] as EnvironmentId[],
}));
vi.mock(import("~/state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadTitles: (target) => {
        if (environmentQuery.titles === null)
          return actual.orchestrationEnvironment.threadTitles(target);
        environmentQuery.titleEnvironments.push(target.environmentId);
        return environmentQuery.titles;
      },
    },
  };
});
vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const paired = Atom.make({ connection: { phase: "connected" } });
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: ((environmentId) =>
        String(environmentId) === "paired-machine"
          ? paired
          : actual.environmentPresentations.presentationAtom(
              environmentId,
            )) as typeof actual.environmentPresentations.presentationAtom,
    },
  };
});
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: environmentQuery.data,
    dataUpdatedAt: 0,
    error: environmentQuery.error,
    failure: null,
    isPending: false,
    isSuccess: false,
    refresh: () => {},
  })) as never,
}));

const stubbedAsset = vi.hoisted(() => ({ url: "", failed: false }));
vi.mock(import("~/assets/assetUrls"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAssetUrlState: ((...args: Parameters<typeof actual.useAssetUrlState>) =>
      args[1] === null
        ? { _tag: "Loading" }
        : stubbedAsset.failed
          ? { _tag: "Failure" }
          : stubbedAsset.url
            ? { _tag: "Success", url: stubbedAsset.url }
            : actual.useAssetUrlState(...args)) as typeof actual.useAssetUrlState,
    useAssetUrls: ((...args: Parameters<typeof actual.useAssetUrls>) =>
      stubbedAsset.url
        ? args[1].map(() => stubbedAsset.url)
        : actual.useAssetUrls(...args)) as typeof actual.useAssetUrls,
  };
});

const previewAccess = vi.hoisted(() => ({ granted: false }));
vi.mock(import("~/browser/previewRuntime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    isPreviewAvailableFor: ((...args) =>
      previewAccess.granted ||
      actual.isPreviewAvailableFor(...args)) as typeof actual.isPreviewAvailableFor,
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readEnvironmentScope: ((...args) =>
      previewAccess.granted ||
      actual.readEnvironmentScope(...args)) as typeof actual.readEnvironmentScope,
  };
});

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

/** Waiting approvals as the composer slot draws them. */
function ApprovalCards(props: {
  pendingApprovals: ReadonlyArray<PendingApproval>;
  canOperateThread?: boolean;
  onRespondToApproval?: ComponentProps<typeof TimelinePendingApprovalRow>["onRespondToApproval"];
  respondingRequestIds?: ReadonlyArray<RuntimeRequestId>;
}) {
  return (
    <WorkLogBlock>
      {props.pendingApprovals.map((approval) => (
        <TimelinePendingApprovalRow
          key={approval.requestId}
          approval={approval}
          environmentId={ENVIRONMENT_ID}
          respondingRequestIds={props.respondingRequestIds ?? []}
          canOperateThread={props.canOperateThread ?? false}
          onRespondToApproval={props.onRespondToApproval}
        />
      ))}
    </WorkLogBlock>
  );
}

// The timeline remembers scroll position and open disclosures per thread key,
// so every render gets a fresh thread.
function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

function message(
  text: string,
  overrides: Partial<Extract<Entry, { kind: "message" }>["message"]> = {},
  id = "message-1",
): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
      ...overrides,
    },
  };
}

function v2Item(type: string, fields: Record<string, unknown>) {
  const id = (fields.id as string | undefined) ?? type;
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: "thread-1",
    sourceItemId: id,
    item: {
      id,
      threadId: "thread-1",
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: {},
      type,
      ...fields,
    },
  } as never;
}

async function renderElement(element: ReactElement, options: { router?: false } = {}) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  const screen = await render(element, { container, ...options });
  const buttons = (name: string | RegExp) =>
    [...container.querySelectorAll<HTMLElement>("button, [role=button]")].filter((button) => {
      const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
      return typeof name === "string" ? label === name : name.test(label);
    });
  return Object.assign(screen, {
    text: () => container.textContent ?? "",
    buttons,
    button: (name: string | RegExp) => {
      const [match] = buttons(name);
      if (!match) throw new Error(`Missing button: ${String(name)}`);
      return match;
    },
  });
}

function renderTimeline(entries: ReadonlyArray<Entry>, props: Partial<TimelineProps> = {}) {
  return renderElement(
    <MessagesTimeline {...baseProps()} timelineEntries={entries as Entry[]} {...props} />,
  );
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
}

function setup({ scheduledTasks = [] as ReadonlyArray<{ id: string; title: string }> } = {}) {
  environmentQuery.error = "Pull request not found";
  environmentQuery.data = { tasks: scheduledTasks };
}

describe("MessagesTimeline shared pages", () => {
  it("shows a Bot's share_page call as a card that opens the page beside the chat", async () => {
    const path = "/home/user/.t3/userdata/bots/b1/pages/vendor-comparison.html";
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        v2Item("dynamic_tool", {
          toolName: "mcp__t3-code__share_page",
          input: { path, title: "Vendor comparison" },
          output: { shared: true },
          updatedAt: DateTime.makeUnsafe(CREATED_AT),
        }),
      ],
      optimisticMessages: [],
    });
    const props = baseProps();
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    await expect
      .element(
        page.getByRole("group", { name: "Vendor comparison" }).getByText("vendor-comparison.html"),
      )
      .toBeVisible();
    await click(screen.button("Open Vendor comparison"));
    const threadRef = parseScopedThreadKey(props.routeThreadKey)!;
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef),
    ).toMatchObject({ kind: "file", relativePath: path });
  });
});

it("shows a Bot's SOUL change as the Bot's card with a diff, and Approve answers it", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const respond = vi.fn(async () => {});
  await using screen = await renderElement(
    <ApprovalCards
      pendingApprovals={[
        {
          requestId: RuntimeRequestId.make("soul"),
          requestKind: "mcp-elicitation",
          createdAt: fixture.time(6),
          detail: 'Change the SOUL of the Bot "Navani" (@navani):',
          botChange: {
            bot: {
              id: BotId.make("bot-navani"),
              name: "Navani",
              slug: "navani",
              role: "Researcher",
              icon: "squircle",
              color: "#2563eb",
            },
            grants: [],
            soul: [
              [
                { type: "kept", text: "# Navani" },
                { type: "removed", text: "I guess." },
                { type: "added", text: "I cite sources." },
              ],
            ],
          },
          responseCapability: "live",
        },
      ]}
      canOperateThread
      onRespondToApproval={respond}
    />,
  );
  const card = screen.getByRole("group", { name: "Navani" });
  await expect.element(card.getByText("Researcher")).toBeVisible();
  await expect.element(card.getByText("Changed: SOUL")).toBeVisible();
  await expect
    .element(card.getByText(/I cite sources\./))
    .toHaveAttribute("data-diff-line", "added");
  await card.getByRole("button", { name: "Approve" }).click();
  expect(respond).toHaveBeenCalledWith(RuntimeRequestId.make("soul"), "accept");
});

describe("MessagesTimeline Bot proposals", () => {
  it("draws a waiting proposal's card, and nothing for one a user message withdrew", async () => {
    setup();
    const soul = `Keeps the crew honest.\n\n${"Reviews every change before it ships. ".repeat(80)}Ends here.`;
    const proposal = (name: string, role: string) =>
      v2Item("bot_design_request", {
        id: `proposal-${name}`,
        status: "waiting",
        requestId: RuntimeRequestId.make(`request-${name}`),
        proposerBotId: "bot-eilrich",
        design: {
          name,
          role,
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
          runtimeMode: "approval-required",
          tools: ["Read"],
          mcpServerNames: [],
          documents: { soul },
        },
        updatedAt: DateTime.makeUnsafe(CREATED_AT),
      });
    using _threadAtom = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(
      Atom.make({
        projection: {
          runtimeRequests: [
            {
              id: RuntimeRequestId.make("request-Writer"),
              status: "cancelled",
              botDesign: { type: "superseded" },
            },
            { id: RuntimeRequestId.make("request-Warden"), status: "pending" },
            { id: RuntimeRequestId.make("request-Scout"), status: "pending" },
          ],
        },
      }) as never,
    );
    await using screen = await renderTimeline([
      ...deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [proposal("Writer", "Guild Scribe"), proposal("Warden", "Reviewer")],
        optimisticMessages: [],
      }),
      message(
        "Here's the crew I'd start with.",
        { role: "assistant", runId: RunId.make("run-1") },
        "reply",
      ),
      message("Make the Warden stricter.", { runId: RunId.make("run-1") }, "steer"),
      ...deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [proposal("Scout", "Researcher")],
        optimisticMessages: [],
      }),
    ]);
    await expect.element(screen.getByText("Warden")).toBeVisible();
    expect(screen.buttons("Create")).toHaveLength(2);
    expect(screen.text()).not.toContain("Writer");
    expect(screen.text()).not.toContain("Guild Scribe");
    await screen.getByRole("button", { name: "Details" }).first().click();
    const box = (locator: { element: () => Element }) => locator.element().getBoundingClientRect();
    const soulEnd = box(screen.getByText(/Ends here\./).first());
    expect(soulEnd.bottom).toBeLessThanOrEqual(
      box(screen.getByRole("group", { name: "Warden" })).bottom,
    );
  });
});
