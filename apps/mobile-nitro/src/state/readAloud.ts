import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  cancelSpeechSynthesisModelDownload,
  downloadSpeechSynthesisModel,
  getSpeechSynthesisModels,
  removeSpeechSynthesisModel,
} from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { readPreferences, savePreferences } from "./preferences.ts";
import { voiceConnectionAtom } from "./voice.ts";

export function saveReadAloudSettings(patch: Partial<ReadAloudSettings>): void {
  void savePreferences({ readAloud: { ...readPreferences().readAloud, ...patch } });
}

/** The environment's voice models and what is downloaded; null while it can't be asked. */
export const readAloudModelsAtom = Atom.family((environmentId: EnvironmentId | null) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = environmentId === null ? null : get(voiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getSpeechSynthesisModels(prepared, "local");
    })
    .pipe(Atom.withLabel(`nitro:read-aloud-models:${environmentId ?? "none"}`)),
);

interface ModelTarget {
  readonly prepared: PreparedConnection;
  readonly modelId: string;
}

export const downloadReadAloudModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:read-aloud:download-model",
  execute: ({ prepared, modelId }: ModelTarget) => downloadSpeechSynthesisModel(prepared, modelId),
});

export const cancelReadAloudModelDownload = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:read-aloud:cancel-download",
  execute: ({ prepared, modelId }: ModelTarget) =>
    cancelSpeechSynthesisModelDownload(prepared, modelId),
});

export const removeReadAloudModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:read-aloud:remove-model",
  execute: ({ prepared, modelId }: ModelTarget) => removeSpeechSynthesisModel(prepared, modelId),
});
