import { initializeGT } from "gt-react";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  // Fork-only: the fork's strings overlay upstream's catalog, which stays identical to
  // upstream/main (`scripts/i18n-fork-overlay.ts`).
  const [module, fork]: [{ default: unknown }, { default: unknown }] = await Promise.all([
    import(`./translations/${locale}.json`),
    import(`./translations/fork/${locale}.json`),
  ]);
  return Object.assign({}, module.default, fork.default);
}

/** Sets up GT's singletons. `<I18nProvider>` names the locale and GT loads its catalog. */
export function initializeI18n(): void {
  initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations,
  });
}
