import type { MicMode } from "@t3tools/client-runtime/voice-bar";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";

const MIC_MODE_KEY = "t3code:voice-mic-mode:v1";
const MicModeChoice = Schema.Literals(["hold", "open"]);

export const readMicMode = (): MicMode =>
  readLocalStorageValue(MIC_MODE_KEY, "hold", MicModeChoice);
export const rememberMicMode = (mode: MicMode) =>
  writeLocalStorageValue(MIC_MODE_KEY, mode, "hold", MicModeChoice);
