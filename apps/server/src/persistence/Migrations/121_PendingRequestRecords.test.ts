import { assert, it } from "@effect/vitest";
import { OrchestrationV2RuntimeRequestJson } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJson),
);

const cards = [
  ["secret-saved", "secret_request", { secretStatus: "saved" }, "secret", "resolved"],
  ["secret-declined", "secret_request", { secretStatus: "declined" }, "secret", "dismissed"],
  ["secret-pending", "secret_request", { secretStatus: "pending" }, "secret", "pending"],
  [
    "link-linked",
    "link_request",
    {
      linkStatus: "linked",
      linkedEnvironmentId: "environment-box",
      linkedLabel: "Box",
      linkedAccess: "auto",
    },
    "link",
    "resolved",
  ],
  ["link-failed", "link_request", { linkStatus: "failed", failure: "refused" }, "link", "resolved"],
  ["link-pending", "link_request", { linkStatus: "pending" }, "link", "pending"],
  ["feedback-sent", "feedback_request", { feedbackStatus: "sent" }, "feedback", "resolved"],
  [
    "feedback-cancelled",
    "feedback_request",
    { feedbackStatus: "cancelled" },
    "feedback",
    "cancelled",
  ],
] as const;

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("121_PendingRequestRecords", (it) => {
  it.effect("gives every secret, link and feedback card a record with its status", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 120 });
      const at = "2026-11-29T10:00:00.000Z";
      for (const [id, type, answer] of cards) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (${id}, 'thread', 'run', 'node', 1, ${type}, 'completed', ${at},
            ${JSON.stringify({ id, type, startedAt: at, completedAt: at, ...answer })})
        `;
      }
      yield* runMigrations();

      const records = yield* sql<{
        readonly runtime_request_id: string;
        readonly payload_json: string;
      }>`
        SELECT runtime_request_id, payload_json FROM orchestration_v2_projection_runtime_requests
      `;
      for (const [id, , , kind, status] of cards) {
        const record = records.find((row) => row.runtime_request_id === id);
        assert.isDefined(record, id);
        assert.include(decodeRecord(record!.payload_json), { kind, status }, id);
      }
      const linked = records.find((row) => row.runtime_request_id === "link-linked")!;
      assert.deepEqual(JSON.parse(linked.payload_json).link, {
        type: "linked",
        environmentId: "environment-box",
        label: "Box",
        access: "auto",
      });

      const items = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
      `;
      for (const { payload_json } of items) {
        const item = JSON.parse(payload_json) as Record<string, unknown>;
        assert.equal(item.requestId, item.id);
        for (const answerField of ["secretStatus", "linkStatus", "linkedLabel", "feedbackStatus"]) {
          assert.notProperty(item, answerField);
        }
      }
    }),
  );
});
