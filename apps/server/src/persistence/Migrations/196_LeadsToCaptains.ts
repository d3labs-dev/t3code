import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/** Fork-only: renames what T3 Leads saved to the names T3 Captains reads. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const renameKey = (table: string, from: string, to: string, rows: Statement.Fragment) => sql`
    UPDATE ${sql(table)}
    SET payload_json = json_remove(
      json_set(payload_json, ${`$.${to}`}, json(payload_json -> ${`$.${from}`})),
      ${`$.${from}`}
    )
    WHERE ${rows} AND json_valid(payload_json)
      AND json_type(payload_json, ${`$.${from}`}) IS NOT NULL
  `;

  for (const [from, to] of [
    ["lead", "captain"],
    ["leadEndedAt", "captainEndedAt"],
  ] as const) {
    yield* renameKey("orchestration_v2_projection_threads", from, to, sql`TRUE`);
    yield* renameKey(
      "orchestration_events",
      from,
      to,
      sql`application_event_version = 2 AND event_type LIKE 'thread.%'`,
    );
  }

  const markers = sql`turn_item_id >= 'turn-item:lead-' AND turn_item_id < 'turn-item:lead.'`;
  const markerEvents = sql`
    event_type = 'turn-item.updated' AND application_event_version = 2
    AND stream_id IN (
      SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE ${markers}
    )
  `;
  const captainId = (id: Statement.Fragment) =>
    sql`replace(${id}, 'turn-item:lead-role:', 'turn-item:captain-role:')`;
  // The events come first: the items' old ids name the threads they belong to.
  yield* renameKey("orchestration_events", "leadThread", "captainThread", markerEvents);
  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_set(payload_json, '$.id', ${captainId(sql`payload_json ->> '$.id'`)})
    WHERE ${markerEvents} AND json_valid(payload_json)
      AND payload_json ->> '$.id' LIKE 'turn-item:lead-role:%'
  `;
  yield* renameKey(
    "orchestration_v2_projection_turn_items",
    "leadThread",
    "captainThread",
    markers,
  );
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET turn_item_id = ${captainId(sql`turn_item_id`)},
      payload_json = json_set(payload_json, '$.id', ${captainId(sql`turn_item_id`)})
    WHERE ${markers} AND json_valid(payload_json) AND turn_item_id LIKE 'turn-item:lead-role:%'
  `;

  // Clients resume saved copies from a cursor and would keep the old names. A cursor from a run
  // this database does not know reloads the copy, as after a restored backup.
  yield* sql`
    UPDATE orchestration_v2_projection_metadata
    SET projection_name = 'event-log-run:' || lower(hex(randomblob(8)))
    WHERE projection_name LIKE 'event-log-run:%'
  `;
});
