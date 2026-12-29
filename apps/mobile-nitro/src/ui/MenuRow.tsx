import { View } from "nitro-ui-renderer";

import { GroupedRow } from "./Grouped.tsx";
import { MenuChevron, MenuOverlay } from "./MenuButton.tsx";

/** A grouped row whose value opens a native menu of choices. */
export function MenuRow<Value extends string | number | null>(props: {
  readonly title: string;
  readonly value: Value;
  readonly choices: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly disabled?: boolean;
  readonly onSelect: (value: Value) => void;
}) {
  const disabled = props.disabled === true;
  const label = props.choices.find(({ value }) => value === props.value)?.label ?? "";
  return (
    <View>
      <GroupedRow
        title={props.title}
        detail={label}
        disabled={disabled}
        accessory={<MenuChevron />}
      />
      {disabled ? null : (
        <MenuOverlay
          accessibilityTitle={`${props.title}, ${label}`}
          items={props.choices.map((choice, index) => ({
            id: String(index),
            title: choice.label,
            group: "",
            on: choice.value === props.value,
          }))}
          onSelect={(id) => {
            const choice = props.choices[Number(id)];
            if (choice !== undefined) props.onSelect(choice.value);
          }}
        />
      )}
    </View>
  );
}
