import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useBotsIndex } from "../../state/bots";
import { environmentThreadDetails } from "../../state/threads";
import { BotAvatar } from "../bots/BotAvatar";

/** The record a request card shows; null until the thread's detail has loaded it. */
export function useRuntimeRequest(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) {
  return useAtomValue(
    environmentThreadDetails.threadAtom(scopeThreadRef(environmentId, threadId)),
    (thread) =>
      thread?.projection.runtimeRequests.find((request) => request.id === requestId) ?? null,
  );
}

/** The Bot whose thread asks, or the Bot supervising the coding thread that asks. */
function useAskingBot(environmentId: EnvironmentId, threadId: ThreadId) {
  const index = useBotsIndex();
  const key = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  return (
    index.botByThreadKey.get(key) ?? index.supervisorByCodingThreadKey.get(key)?.botEntry ?? null
  );
}

/**
 * The look every request card shares. `waiting` says whether the asker holds for the answer; a
 * closed card passes null and shows its outcome instead of controls.
 */
export function RequestCardFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly waiting: boolean | null;
  readonly iconColor: ColorValue;
  readonly onHide?: (() => void) | undefined;
  readonly hideDisabled?: boolean;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const asker = useAskingBot(props.environmentId, props.threadId);
  const name = asker?.bot.name ?? gt("Agent");
  return (
    <View
      className={cn(
        "mb-3 gap-3 rounded-[20px] border bg-card-alt p-4",
        props.waiting === true ? "border-warning" : "border-border",
      )}
    >
      <View className="flex-row items-center gap-1.5">
        {asker !== null ? (
          <BotAvatar icon={asker.bot.icon} color={asker.bot.color} owner={asker} size="xs" />
        ) : null}
        <Text className="shrink font-sans text-xs text-foreground-muted" numberOfLines={1}>
          {props.waiting === null
            ? name
            : `${name} · ${
                props.waiting
                  ? gt("{name} is waiting for this", { name })
                  : gt("{name} keeps working", { name })
              }`}
        </Text>
        {props.onHide !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Hide", { $context: "verb, hides a card the agent asked" })}
            disabled={props.hideDisabled}
            hitSlop={12}
            className="ml-auto"
            onPress={props.onHide}
          >
            <SymbolView name="xmark" size={13} tintColor={props.iconColor} type="monochrome" />
          </Pressable>
        ) : null}
      </View>
      <Text className="font-t3-bold text-base text-foreground" selectable>
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}

/** A closed card's last line: how it ended, kept after its controls are gone. */
export function RequestCardOutcome(props: {
  readonly answered: boolean;
  readonly label: string;
  readonly iconColor: ColorValue;
}) {
  return (
    <View className="flex-row items-center gap-1.5 border-t border-border pt-2.5">
      {props.answered ? (
        <SymbolView name="checkmark" size={12} tintColor={props.iconColor} type="monochrome" />
      ) : null}
      <Text className="flex-1 font-sans text-xs text-foreground-muted" selectable>
        {props.label}
      </Text>
    </View>
  );
}
