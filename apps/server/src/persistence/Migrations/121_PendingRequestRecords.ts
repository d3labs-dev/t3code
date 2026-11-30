import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Secret, link and feedback cards kept their answer on their turn item. Each gets a runtime
 * request record with the same id, the record takes the answer, and the item keeps what was asked.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    WITH card AS (
      SELECT
        item.turn_item_id AS id,
        item.thread_id,
        item.node_id,
        item.provider_turn_id,
        CASE item.type
          WHEN 'secret_request' THEN 'secret'
          WHEN 'link_request' THEN 'link'
          ELSE 'feedback'
        END AS kind,
        COALESCE(
          json_extract(item.payload_json, '$.secretStatus'),
          json_extract(item.payload_json, '$.linkStatus'),
          json_extract(item.payload_json, '$.feedbackStatus')
        ) AS answer,
        COALESCE(json_extract(item.payload_json, '$.startedAt'), item.updated_at) AS created_at,
        json_extract(item.payload_json, '$.completedAt') AS resolved_at,
        item.payload_json
      FROM orchestration_v2_projection_turn_items item
      WHERE item.type IN ('secret_request', 'link_request', 'feedback_request')
        AND item.node_id IS NOT NULL
    ),
    record AS (
      SELECT card.*,
        CASE
          WHEN answer IN ('saved', 'linked', 'failed', 'sent') THEN 'resolved'
          WHEN answer = 'declined' THEN 'dismissed'
          WHEN answer = 'pending' THEN 'pending'
          ELSE 'cancelled'
        END AS status
      FROM card
    )
    INSERT OR IGNORE INTO orchestration_v2_projection_runtime_requests (
      runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
      created_at, resolved_at, payload_json
    )
    SELECT id, thread_id, node_id, provider_turn_id, kind, status, created_at,
      CASE WHEN status = 'pending' THEN NULL ELSE resolved_at END,
      json_patch(
        json_object(
          'id', id,
          'nodeId', node_id,
          'providerTurnId', provider_turn_id,
          'nativeRequestRef', NULL,
          'kind', kind,
          'status', status,
          'responseCapability', json_object('type', CASE kind WHEN 'secret' THEN 'held' ELSE 'message' END),
          'createdAt', created_at,
          'resolvedAt', CASE WHEN status = 'pending' THEN NULL ELSE resolved_at END
        ),
        CASE
          WHEN answer = 'linked' THEN json_object('link', json_patch(
            json_object(
              'type', 'linked',
              'environmentId', json_extract(payload_json, '$.linkedEnvironmentId'),
              'access', COALESCE(json_extract(payload_json, '$.linkedAccess'), 'read-only')
            ),
            json_object('label', json_extract(payload_json, '$.linkedLabel'))
          ))
          WHEN answer = 'failed' THEN json_object('link', json_object(
            'type', 'failed',
            'failure', COALESCE(json_extract(payload_json, '$.failure'), '')
          ))
          ELSE '{}'
        END
      )
    FROM record
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET payload_json = json_set(
      json_remove(
        payload_json,
        '$.secretStatus', '$.linkStatus', '$.linkedEnvironmentId', '$.linkedLabel',
        '$.linkedAccess', '$.failure', '$.feedbackStatus'
      ),
      '$.requestId', turn_item_id
    )
    WHERE type IN ('secret_request', 'link_request', 'feedback_request')
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_waiting_link_idx`;
});
