import * as Layer from "effect/Layer";

import * as McpEventClient from "./McpEventClient.ts";
import { ScheduledTaskMcpEventPublisher } from "./ScheduledTaskService.ts";

/** Event tasks subscribe at their project's Settings → Tools servers. */
export const layer = Layer.effect(ScheduledTaskMcpEventPublisher, McpEventClient.make());
