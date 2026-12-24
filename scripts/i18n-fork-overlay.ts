#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot catalog tool; synchronous Node APIs keep it small.
// Fork-only. Upstream's catalogs (`src/i18n/translations/*.json`) stay byte-identical to
// upstream/main so every sync takes them as-is. The fork's strings live in overlay catalogs
// (`src/i18n/translations/fork/*.json`) that the apps load on top. `gt generate` writes the full
// catalog into a scratch copy of upstream + overlay; the overlay keeps each key upstream's catalog
// lacks or translates differently. `--check` writes nothing and fails when an overlay is stale.
// Desktop has no fork strings and runs plain `gt generate`.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

type Catalog = Record<string, unknown>;

const OVERLAY_APPS = ["apps/web", "apps/mobile"];
const PLAIN_APPS = ["apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");
const check = process.argv.includes("--check");
const requested = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const selected = (apps: ReadonlyArray<string>) =>
  requested.length === 0 ? apps : apps.filter((app) => requested.includes(app));
let failed = false;

const readCatalog = (file: string): Catalog =>
  NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : {};
const writeCatalog = (file: string, catalog: Catalog) =>
  NodeFS.writeFileSync(file, `${JSON.stringify(catalog, null, 2)}\n`);

// The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
function gtGenerate(app: string, args: ReadonlyArray<string>): boolean {
  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", ...args],
    { cwd: NodePath.join(root, app), encoding: "utf8" },
  );
  if (gt.status !== 0) console.error(`${app}: gt generate failed\n${gt.stdout}${gt.stderr}`);
  return gt.status === 0;
}

const isRunning = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

// gt keys its extraction cache (gt-lock.json) on the config's path, so the scratch folder keeps
// one path. A run that overlaps another in this checkout takes its own folder and no cache.
function claimScratch(app: string): { scratch: string; cached: boolean } {
  const scratch = NodePath.join(root, app, "node_modules/.cache/i18n-overlay");
  const claim = `${scratch}.pid`;
  NodeFS.mkdirSync(NodePath.dirname(scratch), { recursive: true });
  if (NodeFS.existsSync(claim) && !isRunning(Number(NodeFS.readFileSync(claim, "utf8")))) {
    NodeFS.rmSync(claim, { force: true });
  }
  try {
    NodeFS.writeFileSync(claim, String(process.pid), { flag: "wx" });
  } catch {
    const own = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-i18n-overlay-"));
    return { scratch: own, cached: false };
  }
  NodeFS.mkdirSync(scratch, { recursive: true });
  return { scratch, cached: true };
}

for (const app of selected(PLAIN_APPS)) {
  if (!gtGenerate(app, check ? ["--check"] : [])) failed = true;
}

for (const app of selected(OVERLAY_APPS)) {
  const config = readCatalog(NodePath.join(root, app, "gt.config.json"));
  const locales = [config.defaultLocale, ...(config.locales as Array<string>)] as Array<string>;
  const upstreamDir = NodePath.join(root, app, "src/i18n/translations");
  const overlayDir = NodePath.join(upstreamDir, "fork");
  const { scratch, cached } = claimScratch(app);
  try {
    for (const locale of locales) {
      writeCatalog(NodePath.join(scratch, `${locale}.json`), {
        ...readCatalog(NodePath.join(upstreamDir, `${locale}.json`)),
        ...readCatalog(NodePath.join(overlayDir, `${locale}.json`)),
      });
    }
    const scratchConfig = NodePath.join(scratch, "gt.config.json");
    writeCatalog(scratchConfig, {
      ...config,
      files: { gt: { output: NodePath.join(scratch, "[locale].json") } },
    });
    if (!gtGenerate(app, ["--config", scratchConfig, ...(cached ? ["--extraction-cache"] : [])])) {
      failed = true;
      continue;
    }
    NodeFS.mkdirSync(overlayDir, { recursive: true });
    for (const locale of locales) {
      const upstream = readCatalog(NodePath.join(upstreamDir, `${locale}.json`));
      const full = readCatalog(NodePath.join(scratch, `${locale}.json`));
      const overlay = Object.fromEntries(
        Object.entries(full).filter(
          ([key, value]) =>
            !Object.hasOwn(upstream, key) ||
            JSON.stringify(value) !== JSON.stringify(upstream[key]),
        ),
      );
      const overlayFile = NodePath.join(overlayDir, `${locale}.json`);
      if (JSON.stringify(overlay) === JSON.stringify(readCatalog(overlayFile))) continue;
      if (check) {
        failed = true;
        console.error(`${app}: ${NodePath.relative(root, overlayFile)} is out of date`);
      } else {
        writeCatalog(overlayFile, overlay);
        console.log(`Saved ${NodePath.relative(root, overlayFile)}`);
      }
    }
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
    if (cached) NodeFS.rmSync(`${scratch}.pid`, { force: true });
  }
}

if (failed) {
  console.error(
    "\nRun `vp run i18n:generate` in the app, then translate the new keys in its `src/i18n/translations/fork` catalogs.",
  );
  process.exitCode = 1;
} else if (check) {
  console.log("i18n catalogs match the source.");
}
