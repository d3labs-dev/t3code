import { initializeGT } from "gt-react";

import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  // Fork-only: the fork's strings overlay upstream's catalog, which stays identical to
  // upstream/main (`scripts/i18n-fork-overlay.ts`).
  const [module, fork]: [{ default: unknown }, { default: unknown }] = await Promise.all([
    loadOptionalChunk(() => import(`./translations/${locale}.json`)),
    loadOptionalChunk(() => import(`./translations/fork/${locale}.json`)),
  ]);
  return Object.assign({}, module.default, fork.default);
}

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations,
});
