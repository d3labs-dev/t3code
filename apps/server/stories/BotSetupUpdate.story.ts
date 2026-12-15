import { describe, it } from "@effect/vitest";
import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const NOTICE = "<bot-update>\nYour Bot setup changed.\n</bot-update>";

/** A Bot whose setup changes after its first turn and stays seen once a turn delivers it. */
const changedAfterFirstTurn = () => {
  let asked = 0;
  let seen = false;
  return BotHarnessResolver.BotHarnessResolver.of({
    resolve: Effect.fn("BotSetupUpdateStory.resolve")(() => Effect.succeedNone),
    pendingUpdate: Effect.fn("BotSetupUpdateStory.pendingUpdate")(() =>
      Effect.sync(() => {
        asked += 1;
        return asked < 2 || seen
          ? Option.none()
          : Option.some({
              text: NOTICE,
              record: () => Effect.sync(() => void (seen = true)),
            });
      }),
    ),
  });
};

describe("Spec: Bot setup updates", () => {
  it.effect(
    "tells a Bot's session once what changed in its setup, ahead of the user's message",
    () => {
      const bot = Thread.ref("bot-setup-update");
      const turn = (text: string, sent: string | RegExp) => [
        Story.when(Thread.send(bot, text)),
        ...Story.turnStarts(bot, sent),
        Story.emit(Provider.turnCompleted(bot)),
      ];
      return Story.make({ name: "bot-setup-update" })(
        Story.when(Thread.create(bot)),
        turn("First", "First"),
        turn("Second", `${NOTICE}\n\nUser message:\nSecond`),
        turn("Third", "Third"),
      ).pipe(Effect.provideService(BotHarnessResolver.BotHarnessResolver, changedAfterFirstTurn()));
    },
  );
});
