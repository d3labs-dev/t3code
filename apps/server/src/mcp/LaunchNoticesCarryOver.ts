import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as LaunchNotices from "./LaunchNotices.ts";

/** Hands LaunchNotices what earlier fork releases left waiting in their own file, then removes it. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const filename = (yield* Path.Path).join(stateDir, "launch-notices.sqlite");
    const { watch } = yield* LaunchNotices.LaunchNotices;
    const waiting = SqlClient.SqlClient.pipe(
      Effect.flatMap(
        (sql) => sql<LaunchNotices.LaunchNotice>`
          SELECT notice ->> 'callerThreadId' AS "callerId",
            notice ->> 'environmentId' AS "environmentId", notice ->> 'threadId' AS "threadId",
            notice ->> 'projectId' AS "projectId", notice ->> 'runId' AS "runId",
            notice ->> 'link' AS link
          FROM pending_launch_notices
        `,
      ),
      Effect.provide(NodeSqliteClient.layer({ filename })),
    );
    yield* forkParked(
      Effect.gen(function* () {
        if (!(yield* fileSystem.exists(filename))) return;
        yield* Effect.forEach(yield* waiting, watch, { discard: true });
        yield* fileSystem.remove(filename);
      }).pipe(Effect.ignoreCause({ log: true })),
    );
  }),
);
