import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const at = "2026-12-31T00:00:00.000Z";

it.effect("turns saved leads, their chat markers and their events into captains", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 195 });
    const threads = {
      bot: { lead: { promotedAt: at, status: "Reading", bot: true } },
      ordinary: { lead: { promotedAt: at } },
      ended: { lead: null, leadEndedAt: at },
      plain: { title: "lead" },
    };
    const marker = {
      id: "turn-item:lead-role:command:worker",
      type: "system_notice",
      leadThread: { threadId: "worker", title: "Worker", taken: true, told: false },
    };
    const addEvent = (id: string, threadId: string, type: string, payload: object) => sql`
      INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
        event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
      VALUES (${id}, 'thread', ${threadId}, ${id === "marker" ? 2 : 1}, ${type}, ${at}, 'user',
        ${JSON.stringify(payload)}, '{}', 2)
    `;
    for (const [id, payload] of Object.entries(threads)) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title,
          default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${id}, 'project', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
          ${JSON.stringify(payload)})
      `;
      yield* addEvent(id, id, "thread.tags-updated", payload);
    }
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, ordinal, type,
        status, updated_at, payload_json)
      VALUES (${marker.id}, 'ordinary', 1, 'system_notice', 'completed', ${at},
        ${JSON.stringify(marker)})
    `;
    yield* addEvent("marker", "ordinary", "turn-item.updated", marker);
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata
        (projection_name, schema_version, last_sequence, updated_at)
      VALUES ('event-log-run:known-to-clients', 1, 5, ${at})
    `;

    yield* runMigrations();

    const captainMarker = {
      id: "turn-item:captain-role:command:worker",
      type: "system_notice",
      captainThread: marker.leadThread,
    };
    const captains = {
      bot: { captain: threads.bot.lead },
      ordinary: { captain: threads.ordinary.lead },
      ended: { captain: null, captainEndedAt: at },
      plain: threads.plain,
    };
    type PayloadRow = { readonly id: string; readonly payload: string };
    const read = (rows: ReadonlyArray<PayloadRow>) =>
      Object.fromEntries(rows.map((row) => [row.id, JSON.parse(row.payload)]));
    assert.deepEqual(
      read(
        yield* sql<PayloadRow>`SELECT thread_id AS id, payload_json AS payload FROM orchestration_v2_projection_threads`,
      ),
      captains,
    );
    assert.deepEqual(
      read(
        yield* sql<PayloadRow>`SELECT event_id AS id, payload_json AS payload FROM orchestration_events`,
      ),
      { ...captains, marker: captainMarker },
    );
    assert.deepEqual(
      read(
        yield* sql<PayloadRow>`SELECT turn_item_id AS id, payload_json AS payload FROM orchestration_v2_projection_turn_items`,
      ),
      { [captainMarker.id]: captainMarker },
    );
    // Clients that saved a copy under the old names reload it.
    const [run] = yield* sql<{ readonly name: string; readonly last: number }>`
      SELECT projection_name AS name, last_sequence AS last
      FROM orchestration_v2_projection_metadata WHERE projection_name LIKE 'event-log-run:%'
    `;
    assert.notEqual(run?.name, "event-log-run:known-to-clients");
    assert.equal(run?.last, 5);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("leaves damaged rows as they were and converts the good ones beside them", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 195 });
    const markerOf = (id: string) => `turn-item:lead-role:${id}`;
    const rows = {
      good: {
        thread: JSON.stringify({ lead: { promotedAt: at } }),
        marker: JSON.stringify({ id: markerOf("good"), leadThread: { taken: true } }),
      },
      damaged: { thread: '{"lead":{"promotedAt":', marker: '{"leadThread":{"taken":' },
    };
    for (const [id, { thread, marker }] of Object.entries(rows)) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title,
          default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${id}, 'project', ${id}, 'codex', 'full-access', 'default', ${at}, ${at}, ${thread})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, ordinal, type,
          status, updated_at, payload_json)
        VALUES (${markerOf(id)}, ${id}, 1, 'system_notice', 'completed', ${at}, ${marker})
      `;
      yield* sql`
        INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
        VALUES
          (${`${id}-thread`}, 'thread', ${id}, 1, 'thread.tags-updated', ${at}, 'user', ${thread}, '{}', 2),
          (${`${id}-marker`}, 'thread', ${id}, 2, 'turn-item.updated', ${at}, 'user', ${marker}, '{}', 2)
      `;
    }

    yield* runMigrations();

    const captain = JSON.stringify({ captain: { promotedAt: at } });
    const captainMarker = JSON.stringify({
      id: "turn-item:captain-role:good",
      captainThread: { taken: true },
    });
    assert.deepEqual(
      yield* sql`SELECT thread_id AS id, payload_json AS payload
        FROM orchestration_v2_projection_threads ORDER BY id`,
      [
        { id: "damaged", payload: rows.damaged.thread },
        { id: "good", payload: captain },
      ],
    );
    assert.deepEqual(
      yield* sql`SELECT turn_item_id AS id, payload_json AS payload
        FROM orchestration_v2_projection_turn_items ORDER BY thread_id`,
      [
        { id: markerOf("damaged"), payload: rows.damaged.marker },
        { id: "turn-item:captain-role:good", payload: captainMarker },
      ],
    );
    assert.deepEqual(
      yield* sql`SELECT event_id AS id, payload_json AS payload
        FROM orchestration_events ORDER BY id`,
      [
        { id: "damaged-marker", payload: rows.damaged.marker },
        { id: "damaged-thread", payload: rows.damaged.thread },
        { id: "good-marker", payload: captainMarker },
        { id: "good-thread", payload: captain },
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
