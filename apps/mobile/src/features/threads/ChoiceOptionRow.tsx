import { textDirection, type TextDirection } from "@t3tools/shared/textDirection";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

/** One option of a choice: a pressable row with its label and description. */
export function ChoiceOptionRow(props: {
  readonly multiple: boolean;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly description?: string | undefined;
  readonly setDirection?: TextDirection | undefined;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole={props.multiple ? "checkbox" : "radio"}
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      className={cn(
        "min-h-12 w-full rounded-2xl border px-3.5 py-3",
        props.selected ? "border-primary bg-primary/10" : "border-border bg-input",
      )}
      onPress={props.onPress}
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text
          className={cn(
            "font-t3-bold text-sm",
            props.selected ? "text-foreground" : "text-foreground-secondary",
          )}
          style={proseDirectionStyle(props.label, props.setDirection)}
        >
          {props.label}
        </Text>
        {props.description ? (
          <Text
            className="font-sans text-sm leading-5 text-foreground-muted"
            style={proseDirectionStyle(props.description, props.setDirection)}
          >
            {props.description}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}
