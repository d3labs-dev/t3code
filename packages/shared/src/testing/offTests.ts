import { beforeEach } from "vite-plus/test";

import offTests from "./offTests.json" with { type: "json" };

const reasonsByFile: Readonly<Record<string, Readonly<Record<string, string>>>> = offTests;

beforeEach(({ task, skip }) => {
  const file = Object.keys(reasonsByFile).find((path) =>
    task.file.filepath.replaceAll("\\", "/").endsWith(`/${path}`),
  );
  const reason = file && reasonsByFile[file]?.[task.fullTestName];
  if (reason) skip(reason);
});
