import { describe, expect, it } from "vite-plus/test";
import * as NodeFS from "node:fs";

describe("mobile themes", () => {
  it("defines every adaptive color a mobile class names", () => {
    const stylesheet = NodeFS.readFileSync(
      new URL("../../generated-uniwind-themes.css", import.meta.url),
      "utf8",
    );
    const sourceRoot = new URL("..", import.meta.url);
    const undefinedClasses = NodeFS.globSync("**/*.{ts,tsx}", { cwd: sourceRoot }).flatMap((file) =>
      Array.from(
        NodeFS.readFileSync(new URL(file, sourceRoot), "utf8").matchAll(
          /\b(?:bg|text|border|accent|fill|stroke|ring)-(adaptive-[a-z0-9-]+)/gu,
        ),
        ([className, color]) =>
          stylesheet.includes(`--color-${color}:`) ? [] : [`${file}: ${className}`],
      ).flat(),
    );
    expect(undefinedClasses).toEqual([]);
  });
});
