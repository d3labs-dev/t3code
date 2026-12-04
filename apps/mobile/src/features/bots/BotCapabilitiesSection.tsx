import {
  BOT_CAPABILITIES,
  hasBotCapability,
  withBotCapability,
} from "@t3tools/client-runtime/bot-form";
import { useGT, useMessages } from "gt-react-native";
import { Fragment } from "react";
import { View } from "react-native";

import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";

export function BotCapabilitiesSection(props: {
  readonly tools: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onChange: (tools: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  return (
    <ListSection title={gt("Capabilities")}>
      {BOT_CAPABILITIES.map((capability, index) => (
        <Fragment key={capability.id}>
          {index > 0 ? <View className="h-px bg-border-subtle" /> : null}
          <ListToggleRow
            label={resolve(capability.label)}
            description={resolve(capability.description)}
            value={hasBotCapability(props.tools, capability)}
            disabled={props.disabled}
            onValueChange={(on) => props.onChange(withBotCapability(props.tools, capability, on))}
          />
        </Fragment>
      ))}
    </ListSection>
  );
}
