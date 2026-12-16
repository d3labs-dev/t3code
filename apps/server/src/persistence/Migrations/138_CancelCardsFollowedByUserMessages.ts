import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A card the user wrote past in chat stayed pending and kept its Bot waiting on them. Each such
 * card closes as cancelled, with its waiting item. A user-authored message matches the shell's
 * `latest_user_authored_message_at`; rows whose JSON doesn't parse are left alone.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const passedCards = sql`
    SELECT request.runtime_request_id
    FROM orchestration_v2_projection_runtime_requests request
    WHERE request.kind = 'card' AND request.status = 'pending'
      AND json_valid(request.payload_json)
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages message
        WHERE message.thread_id = request.thread_id
          AND message.role = 'user'
          AND message.created_at > request.created_at
          AND CASE WHEN json_valid(message.payload_json) THEN
            json_extract(message.payload_json, '$.createdBy') = 'user'
            AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
            AND json_extract(message.payload_json, '$.idleCompaction') IS NULL
          END
      )
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET status = 'cancelled', updated_at = ${now}, payload_json = json_set(payload_json,
      '$.status', 'cancelled', '$.completedAt', ${now}, '$.updatedAt', ${now})
    WHERE type = 'card_request' AND status = 'waiting' AND json_valid(payload_json)
      AND turn_item_id IN (${passedCards})
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_runtime_requests
    SET status = 'cancelled', resolved_at = ${now},
      payload_json = json_set(payload_json, '$.status', 'cancelled', '$.resolvedAt', ${now})
    WHERE runtime_request_id IN (${passedCards})
  `;
});
