import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as NodeZlib from "node:zlib";

import * as PreviewBrowser from "./PreviewBrowser.ts";

// NTFS cannot enforce POSIX modes; choose the host platform.
const hostPlatform: NodeJS.Platform =
  HostProcess.Platform.defaultValue() === "win32" ? "win32" : "linux";

const makeZip = (
  entries: ReadonlyArray<{ readonly name: string; readonly data?: string; readonly mode: number }>,
) => {
  const records: Array<Buffer> = [];
  const directory: Array<Buffer> = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data ?? "");
    const crc = NodeZlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((entry.mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    records.push(local, name, data);
    directory.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, centralDirectory, end]);
};

const BUNDLE_BUILD: PreviewBrowser.ChromeBuild = {
  name: "bundle",
  version: PreviewBrowser.FULL_CHROME.version,
  archives: PreviewBrowser.FULL_CHROME.archives,
  executable: () => "App.app/Contents/MacOS/App",
};
const BUNDLE_ROOT = "bundle-fixture/";
const FRAMEWORK = `${BUNDLE_ROOT}App.app/Contents/Frameworks/F.framework/`;
const bundleArchive = (linkTarget: string) =>
  makeZip([
    { name: `${FRAMEWORK}Versions/1/Resources/strings.pak`, data: "strings", mode: 0o100644 },
    { name: `${FRAMEWORK}Versions/Current`, data: linkTarget, mode: 0o120755 },
    { name: `${BUNDLE_ROOT}App.app/Contents/MacOS/App`, data: "#!/bin/sh\n", mode: 0o100755 },
  ]);

const makeHarness = Effect.fn("test.makePreviewBrowser")(function* (archive: Buffer) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preview-browser-test-" });
  const digest = yield* Digest.Digest;
  const sha256 = Hex.encode(yield* digest.digest(Digest.sha256, archive).pipe(Effect.orDie));
  const browser = yield* PreviewBrowser.makePreviewBrowser({
    baseDir,
    build: BUNDLE_BUILD,
    release: {
      version: "1.2.3",
      platform: "fixture",
      url: "https://storage.googleapis.com/chrome-headless-shell-fixture.zip",
      bytes: archive.byteLength,
      sha256,
    },
  }).pipe(
    Effect.provideService(HostProcess.Platform, hostPlatform),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const response = HttpClientResponse.fromWeb(request, new Response(null));
          return Object.defineProperty(response, "stream", {
            value: Stream.make(archive.subarray(0, 40), archive.subarray(40)),
          });
        }),
      ),
    ),
  );
  const installRoot = path.join(baseDir, "tools", BUNDLE_BUILD.name, "fixture");
  return { browser, fs, path, installRoot };
});

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("PreviewBrowser", () => {
  it.effect("installs an app bundle whose framework links to its current version", () =>
    Effect.gen(function* () {
      if (hostPlatform === "win32") return;
      const { browser, fs, path, installRoot } = yield* makeHarness(bundleArchive("1"));

      const executable = yield* browser.executable;

      const framework = path.join(installRoot, "1.2.3", "App.app/Contents/Frameworks/F.framework");
      expect(executable).toBe(path.join(installRoot, "1.2.3", "App.app/Contents/MacOS/App"));
      expect(yield* fs.readLink(path.join(framework, "Versions", "Current"))).toBe("1");
      expect(
        yield* fs.readFileString(path.join(framework, "Versions/Current/Resources/strings.pak")),
      ).toBe("strings");
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["../../../../../../escape", "/etc"])(
    "rejects an archive with a link to %s outside the install",
    (linkTarget) =>
      Effect.gen(function* () {
        const { browser, fs, installRoot } = yield* makeHarness(bundleArchive(linkTarget));

        const error = yield* browser.executable.pipe(Effect.flip);

        expect(error._tag).toBe("PreviewBrowserInstallError");
        expect(yield* fs.readDirectory(installRoot)).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );
});
