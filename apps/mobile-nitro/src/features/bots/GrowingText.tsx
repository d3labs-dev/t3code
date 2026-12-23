import { useRef, useState } from "react";
import { Text } from "nitro-ui-renderer";

import { ComposerEditor, type ComposerEditorHandle } from "../../ui/ComposerEditor.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const LINE_HEIGHT = 21;

/** As tall as its text: a List takes the scrolling from a text field that has to scroll itself. */
export function GrowingText(props: {
  readonly defaultValue: string;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  const { uiFonts } = useAppearanceTypography();
  const [height, setHeight] = useState(LINE_HEIGHT);
  const [empty, setEmpty] = useState(props.defaultValue === "");
  const editor = useRef<ComposerEditorHandle | null>(null);
  return (
    <Pressable
      disabled={props.disabled}
      onPress={() => editor.current?.focus()}
      layout={{ minHeight: 120, padding: 12, paddingLeft: 18, paddingRight: 18 }}
    >
      {/* The editor's own placeholder is cut off at the height of the empty text. */}
      {empty ? (
        <Text
          fontSize={15}
          lineHeight={LINE_HEIGHT}
          color={theme.muted}
          numberOfLines={0}
          layout={{ position: "absolute", top: 12, left: 18, right: 18 }}
        >
          {props.placeholder}
        </Text>
      ) : null}
      <ComposerEditor
        layout={{ height }}
        style={{ opacity: props.disabled ? 0.5 : 1 }}
        placeholder=""
        textColor={theme.foreground}
        placeholderColor={theme.muted}
        fontSize={15}
        font={uiFonts.regular}
        lineHeight={LINE_HEIGHT}
        contentInsetVertical={0}
        editable={!props.disabled}
        scrollEnabled={false}
        enterBehavior="newline"
        submitTitle=""
        alternateSubmitTitle=""
        textPasteThresholdBytes={0}
        maxInputChars={0}
        onAttach={(handle) => {
          editor.current = handle;
          const end = props.defaultValue.length;
          handle.setDocument(
            { text: props.defaultValue, selectionStart: end, selectionEnd: end },
            [],
          );
        }}
        onChange={({ text }) => {
          setEmpty(text === "");
          props.onChange(text);
        }}
        onSelectionChange={() => {}}
        onContentSizeChange={(_width, content) => setHeight(Math.max(LINE_HEIGHT, content))}
      />
    </Pressable>
  );
}
