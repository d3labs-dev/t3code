import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  ClientSettingsSchema,
  ClientSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("ServerSettings shared Bot skills", () => {
  it("shares no skills in settings saved before the setting existed, and rejects a blank name", () => {
    expect(decodeServerSettings({}).botSharedSkills).toEqual([]);
    expect(decodeServerSettings({ botSharedSkills: [" grilling "] }).botSharedSkills).toEqual([
      "grilling",
    ]);
    expect(() => decodeServerSettingsPatch({ botSharedSkills: [" "] })).toThrow();
  });
});

describe("ClientSettings custom backgrounds", () => {
  const record = {
    id: "bg-1",
    name: "Sunset",
    source: {
      kind: "image",
      imageIds: ["a".repeat(64)],
      rotationMinutes: 10,
      order: "sequential",
      transition: "fade",
    },
    filter: { kind: "none" },
    fade: 70,
    fadeHeight: 60,
    fadeSoftness: 30,
    opacity: 100,
    createdAt: "2026-09-08T00:00:00.000Z",
  };

  it("defaults existing clients to an empty library with nothing active", () => {
    const settings = decodeClientSettings({});
    expect(settings.customBackgrounds).toEqual([]);
    expect(settings.activeCustomBackgroundId).toBeNull();
  });

  it("persists the master switch independently of the selection", () => {
    const settings = decodeClientSettings({
      customBackgrounds: [record],
      activeCustomBackgroundId: record.id,
      customBackgroundEnabled: false,
    });
    expect(decodeClientSettings(encodeClientSettings(settings))).toEqual(settings);
    expect(settings.customBackgroundEnabled).toBe(false);
    expect(settings.activeCustomBackgroundId).toBe(record.id);
    expect(
      decodeClientSettingsPatch({ customBackgroundEnabled: true }).customBackgroundEnabled,
    ).toBe(true);
    expect(decodeClientSettings({}).customBackgroundEnabled).toBe(true);
  });

  it("still decodes settings saved with the retired bubble and input box controls", () => {
    const settings = decodeClientSettings({
      customBackgroundEnabled: false,
      customBackgroundAgentBubbleOpacity: 61,
      customBackgroundReplyTextEmphasis: true,
      customBackgroundComposerBlur: 4,
    });
    expect(settings.customBackgroundEnabled).toBe(false);
    expect(settings).not.toHaveProperty("customBackgroundAgentBubbleOpacity");
  });

  it("gives playlists saved before blur and brightness adapt existed neither", () => {
    const settings = decodeClientSettings({ customBackgrounds: [record] });
    expect(settings.customBackgrounds[0]?.blur).toBe(0);
    expect(settings.customBackgrounds[0]?.brightnessAdapt).toBe(0);
  });

  it("round-trips a library and its active entry", () => {
    const settings = decodeClientSettings({
      customBackgrounds: [record],
      activeCustomBackgroundId: "bg-1",
    });
    expect(decodeClientSettings(encodeClientSettings(settings))).toEqual(settings);
    expect(
      decodeClientSettingsPatch({ activeCustomBackgroundId: null }).activeCustomBackgroundId,
    ).toBeNull();
  });

  it("drops stored records that no longer decode instead of failing every setting", () => {
    const settings = decodeClientSettings({
      customBackgrounds: [
        record,
        { ...record, id: "bg-old", source: { kind: "image", imageId: "a".repeat(64) } },
      ],
      activeCustomBackgroundId: "bg-old",
    });
    expect(settings.customBackgrounds).toEqual([
      { ...record, folders: [], blur: 0, brightnessAdapt: 0 },
    ]);
    expect(settings.activeCustomBackgroundId).toBe("bg-old");
  });

  it("rejects a record whose image id is not a hash", () => {
    expect(() =>
      decodeClientSettingsPatch({
        customBackgrounds: [
          {
            ...record,
            source: {
              kind: "image",
              imageIds: ["sunset.jpg"],
              rotationMinutes: 10,
              order: "sequential",
              transition: "fade",
            },
          },
        ],
      }),
    ).toThrow();
  });
});
