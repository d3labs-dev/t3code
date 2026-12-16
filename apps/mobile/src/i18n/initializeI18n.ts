import { initializeGT } from "gt-react-native";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// Committed catalogs, so forks and offline installs never reach GT's CDN. English is the source.
// Required on demand: Metro runs every statically imported module at startup, and only one
// locale's catalog is ever used.
const CATALOGS: Readonly<Record<string, () => unknown>> = {
  es: () => require("./translations/es.json"),
  zh: () => require("./translations/zh.json"),
  "pt-BR": () => require("./translations/pt-BR.json"),
  fr: () => require("./translations/fr.json"),
  de: () => require("./translations/de.json"),
  ja: () => require("./translations/ja.json"),
  ko: () => require("./translations/ko.json"),
  pl: () => require("./translations/pl.json"),
  ru: () => require("./translations/ru.json"),
  sv: () => require("./translations/sv.json"),
};

// Fork-only: the fork's strings overlay upstream's catalogs, which stay identical to upstream/main
// (`scripts/i18n-fork-overlay.ts`).
const FORK_CATALOGS: Readonly<Record<string, () => unknown>> = {
  es: () => require("./translations/fork/es.json"),
  zh: () => require("./translations/fork/zh.json"),
  "pt-BR": () => require("./translations/fork/pt-BR.json"),
  fr: () => require("./translations/fork/fr.json"),
  de: () => require("./translations/fork/de.json"),
  ja: () => require("./translations/fork/ja.json"),
  ko: () => require("./translations/fork/ko.json"),
  pl: () => require("./translations/fork/pl.json"),
  ru: () => require("./translations/fork/ru.json"),
  sv: () => require("./translations/fork/sv.json"),
};

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations: async (locale: string) =>
    Object.assign({}, CATALOGS[locale]?.(), FORK_CATALOGS[locale]?.()),
});
