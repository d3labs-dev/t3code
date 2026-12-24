import { useAtomValue } from "@effect/atom-react";
import { noteReviewOutcome, shownNoteReviews } from "@t3tools/client-runtime/bot-form";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOT_DOCUMENTS, type BotNoteReview, type NoteEdit } from "@t3tools/contracts/bot";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText } from "../../ui/uikit.ts";
import { ActionRow, TextBlock } from "../settings/controls.tsx";
import { formatMessageTime } from "../thread/Timeline.tsx";
import { runBotCommand } from "./botCommands.ts";

/** When a Bot's notes were checked, and each line that changed. */
export function BotNoteReviews(props: {
  readonly environmentId: EnvironmentId;
  readonly reviews: ReadonlyArray<BotNoteReview>;
}) {
  const m = useMessages();
  return (
    <GroupedSection title={m(msg("Checks of NOW and MEMORY"))} separated>
      {shownNoteReviews(props.reviews).map((review) => (
        <NoteReviewRow key={review.at} environmentId={props.environmentId} review={review} />
      ))}
    </GroupedSection>
  );
}

function NoteReviewRow(props: {
  readonly environmentId: EnvironmentId;
  readonly review: BotNoteReview;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, review } = props;
  const canUndo = useAtomValue(botsEnvironment.undoNoteReview.permissionAtom(environmentId));
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const time = formatMessageTime(review.at);
  const title = m(msg`Checked ${{ time }}`);
  const subtitle = m(noteReviewOutcome(review));
  if (review.edits.length === 0) return <GroupedRow title={title} subtitle={subtitle} />;

  const undo = async () => {
    setBusy(true);
    await runBotCommand(
      botsEnvironment.undoNoteReview,
      { environmentId, input: { botId: review.botId, at: review.at } },
      mNow(msg("Could not undo the changes")),
    );
    setBusy(false);
  };

  return (
    <View>
      <GroupedRow
        title={title}
        subtitle={subtitle}
        accessory={
          <Icon name={open ? "chevron.down" : "chevron.right"} size={14} color={theme.chevron} />
        }
        onPress={() => setOpen(!open)}
      />
      {open ? (
        <View>
          {review.edits.map((edit) => (
            <NoteEditBlock
              key={`${edit.note}:${edit.old}:${edit.new}`}
              edit={edit}
              copyable={!review.canUndo && review.undoneAt === null}
            />
          ))}
          {review.canUndo ? (
            <ActionRow
              icon="arrow.uturn.backward"
              title={m(msg({ context: "verb, puts a Bot's notes back" })`Undo`)}
              disabled={!canUndo}
              busy={busy}
              onPress={() => void undo()}
            />
          ) : review.undoneAt === null ? (
            <TextBlock
              lines={[
                m(
                  msg(
                    "The notes have changed since, so this can't be undone. You can copy the old text.",
                  ),
                ),
              ]}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function NoteEditBlock({
  edit,
  copyable,
}: {
  readonly edit: NoteEdit;
  readonly copyable: boolean;
}) {
  const m = useMessages();
  return (
    <View>
      <TextBlock
        title={edit.why}
        lines={[
          BOT_DOCUMENTS[edit.note].heading,
          edit.old === "" ? null : m(msg`Old: ${{ text: edit.old }}`),
          edit.new === "" ? null : m(msg`New: ${{ text: edit.new }}`),
        ]}
      />
      {copyable && edit.old !== "" ? (
        <ActionRow
          icon="doc.on.doc"
          title={m(msg("Copy old text"))}
          onPress={() => copyText(edit.old)}
        />
      ) : null}
    </View>
  );
}
