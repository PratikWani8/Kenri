import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  DEFAULT_LOCALE,
  LOCALE_DICTIONARIES,
  LOCALE_METADATA,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  applyDocumentLocale,
  createTranslator,
  getLocaleDirection,
  isSupportedLocale,
  persistLocale,
  readStoredLocale,
  resolveLocale,
  translate,
} from "../src/lib/i18n.ts";
import { displayDate } from "../src/lib/programs.ts";

function createMemoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
  };
}

test("defaults to English and supports all required LTR and RTL locales", () => {
  assert.equal(DEFAULT_LOCALE, "en");
  assert.deepEqual(SUPPORTED_LOCALES, ["en", "hi", "bn", "ta", "es", "ar", "ur"]);

  for (const locale of SUPPORTED_LOCALES) {
    assert.equal(isSupportedLocale(locale), true);
    assert.equal(LOCALE_METADATA[locale].code, locale);
    const expectedDir = locale === "ar" || locale === "ur" ? "rtl" : "ltr";
    assert.equal(LOCALE_METADATA[locale].dir, expectedDir);
    assert.ok(LOCALE_METADATA[locale].nativeName.trim().length > 0);
  }
});

test("resolves invalid locales safely to English", () => {
  assert.equal(resolveLocale("fr"), "en");
  assert.equal(resolveLocale(""), "en");
  assert.equal(resolveLocale(null), "en");
  assert.equal(resolveLocale(undefined), "en");
  assert.equal(resolveLocale(42), "en");
  assert.equal(resolveLocale(" HI "), "hi");
  assert.equal(resolveLocale("ES"), "es");
});

test("persists and restores locale via storage", () => {
  const storage = createMemoryStorage();
  assert.equal(readStoredLocale(storage), "en");

  for (const locale of SUPPORTED_LOCALES) {
    const saved = persistLocale(locale, storage);
    assert.equal(saved, locale);
    assert.equal(storage.getItem(LOCALE_STORAGE_KEY), locale);
    assert.equal(readStoredLocale(storage), locale);
  }

  // Invalid stored value falls back to English.
  storage.setItem(LOCALE_STORAGE_KEY, "invalid-code");
  assert.equal(readStoredLocale(storage), "en");

  // Invalid value passed to persistLocale stores English.
  persistLocale("xx", storage);
  assert.equal(storage.getItem(LOCALE_STORAGE_KEY), "en");
});

test("supports switching locales and looking up flat dictionary keys", () => {
  const enTitle = translate("en", "nav.programs");
  assert.equal(enTitle, "Programs");
  assert.equal(translate("hi", "nav.programs"), "योजनाएं");
  assert.equal(translate("bn", "nav.programs"), "প্রকল্পসমূহ");
  assert.equal(translate("ta", "nav.programs"), "திட்டங்கள்");
  assert.equal(translate("es", "nav.programs"), "Programas");
  assert.ok(translate("ar", "nav.programs").trim().length > 0 && translate("ar", "nav.programs") !== enTitle);
  assert.ok(translate("ur", "nav.programs").trim().length > 0 && translate("ur", "nav.programs") !== enTitle);
  assert.ok(translate("ar", "workspace.sign_in_heading").trim().length > 0 && translate("ar", "workspace.sign_in_heading") !== translate("en", "workspace.sign_in_heading"));
  assert.ok(translate("ur", "workspace.sign_in_heading").trim().length > 0 && translate("ur", "workspace.sign_in_heading") !== translate("en", "workspace.sign_in_heading"));

  const tEs = createTranslator("es");
  assert.equal(tEs("app.tagline"), LOCALE_DICTIONARIES.es["app.tagline"]);
});

test("supports nested translation key lookup", () => {
  const dictionaries = {
    en: {
      dashboard: {
        title: "Overview",
        stats: {
          active: "Active programs",
        },
      },
    },
    es: {
      dashboard: {
        title: "Resumen",
      },
    },
  };

  assert.equal(translate("en", "dashboard.title", dictionaries), "Overview");
  assert.equal(translate("es", "dashboard.title", dictionaries), "Resumen");
  assert.equal(translate("es", "dashboard.stats.active", dictionaries), "Active programs");
});

test("falls back to English when a key is missing in the active locale", () => {
  const dictionaries = {
    en: {
      "only.in.english": "English fallback text",
    },
    hi: {
      "only.in.english": "   ",
    },
  };

  assert.equal(
    translate("hi", "only.in.english", dictionaries),
    "English fallback text",
  );
  assert.equal(
    translate("es", "only.in.english", dictionaries),
    "English fallback text",
  );
});

test("falls back to the key itself when missing in English too", () => {
  assert.equal(translate("en", "missing.section.key"), "missing.section.key");
  assert.equal(translate("hi", "missing.section.key"), "missing.section.key");
  assert.equal(translate("en", ""), "");
  assert.equal(translate("en", "   "), "");
});

test("updates documentElement lang and dir dynamically", () => {
  const mockDoc = { documentElement: { lang: "", dir: "" } };

  const hiResult = applyDocumentLocale("hi", mockDoc);
  assert.deepEqual(hiResult, { lang: "hi", dir: "ltr" });
  assert.equal(mockDoc.documentElement.lang, "hi");
  assert.equal(mockDoc.documentElement.dir, "ltr");

  const arResult = applyDocumentLocale("ar", mockDoc);
  assert.deepEqual(arResult, { lang: "ar", dir: "rtl" });
  assert.equal(mockDoc.documentElement.lang, "ar");
  assert.equal(mockDoc.documentElement.dir, "rtl");

  const urResult = applyDocumentLocale("ur", mockDoc);
  assert.deepEqual(urResult, { lang: "ur", dir: "rtl" });
  assert.equal(mockDoc.documentElement.lang, "ur");
  assert.equal(mockDoc.documentElement.dir, "rtl");

  const invalidResult = applyDocumentLocale("zz", mockDoc);
  assert.deepEqual(invalidResult, { lang: "en", dir: "ltr" });
  assert.equal(mockDoc.documentElement.lang, "en");
  assert.equal(mockDoc.documentElement.dir, "ltr");
});

test("supports RTL direction detection for future RTL locales", () => {
  assert.equal(getLocaleDirection("en"), "ltr");
  assert.equal(getLocaleDirection("hi"), "ltr");
  assert.equal(getLocaleDirection("ar"), "rtl");
  assert.equal(getLocaleDirection("ar-EG"), "rtl");
  assert.equal(getLocaleDirection("he"), "rtl");
  assert.equal(getLocaleDirection("fa"), "rtl");
  assert.equal(getLocaleDirection("ur-PK"), "rtl");
  assert.equal(getLocaleDirection("xx-rtl", { "xx-rtl": "rtl" }), "rtl");
});

test("formats ISO dates according to active locale and preserves invalid dates", () => {
  const sampleDate = new Date("2026-01-15T00:00:00Z");
  const fmt = (loc) => new Intl.DateTimeFormat(loc, {
    day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
  }).format(sampleDate);
  const enDate = displayDate("2026-01-15", "en");
  const arDate = displayDate("2026-01-15", "ar");
  const urDate = displayDate("2026-01-15", "ur");
  assert.equal(enDate, fmt("en"));
  assert.equal(arDate, fmt("ar"));
  assert.equal(urDate, fmt("ur"));
  assert.notEqual(arDate, enDate);
  assert.equal(displayDate("not-a-date", "ar"), "not-a-date");
});

test("web app integrates LocaleProvider, LocaleSwitcher, and logical CSS", () => {
  const layout = fs.readFileSync("apps/web/src/app/layout.tsx", "utf8");
  const localeBootstrap = fs.readFileSync("apps/web/public/locale-bootstrap.js", "utf8");
  const chrome = fs.readFileSync("apps/web/src/app/site-chrome.tsx", "utf8");
  const switcher = fs.readFileSync("apps/web/src/app/locale-switcher.tsx", "utf8");
  const css = fs.readFileSync("apps/web/src/app/globals.css", "utf8");

  assert.match(layout, /<LocaleProvider>/);
  assert.match(layout, /dir=\{defaultDir\}/);
  assert.match(layout, /suppressHydrationWarning/);
  assert.match(layout, /<script src="\/locale-bootstrap\.js"\s*\/>/);
  assert.match(localeBootstrap, /ar:\s*"rtl"/);
  assert.match(localeBootstrap, /ur:\s*"rtl"/);
  assert.match(chrome, /<LocaleSwitcher\s*\/>/);
  assert.match(switcher, /aria-label=\{t\("locale\.label"\)\}/);
  assert.match(css, /padding-inline-start:/);
  assert.match(css, /margin-inline-start:/);
  assert.match(css, /inset-inline-start:/);
  assert.match(css, /text-align:\s*start;/);
});

test("all five locale dictionaries have complete non-empty parity and citizen UI uses useI18n", () => {
  const enKeys = Object.keys(LOCALE_DICTIONARIES.en).sort();
  assert.ok(enKeys.length >= 260, `expected expanded i18n dictionary, got ${enKeys.length} keys`);

  for (const locale of SUPPORTED_LOCALES) {
    const dict = LOCALE_DICTIONARIES[locale];
    const keys = Object.keys(dict).sort();
    assert.deepEqual(keys, enKeys, `${locale} keyset drifted from en`);
    for (const key of enKeys) {
      assert.equal(typeof dict[key], "string", `${locale}:${key} must be a string`);
      assert.ok(dict[key].trim().length > 0, `${locale}:${key} must not be empty`);
    }
  }

  const localizedFiles = [
    "apps/web/src/app/home-content.tsx",
    "apps/web/src/app/catalog.tsx",
    "apps/web/src/app/regional-bundle-panel.tsx",
    "apps/web/src/app/workspace/bundle-verify-panel.tsx",
    "apps/web/src/app/programs/detail/cliff-effect-curve.tsx",
    "apps/web/src/app/sw-register.tsx",
    "apps/web/src/app/not-found.tsx",
    "apps/web/src/app/programs/detail/page.tsx",
    "apps/web/src/app/programs/detail/eligibility-check.tsx",
    "apps/web/src/app/programs/detail/vault-panel.tsx",
    "apps/web/src/app/programs/detail/eligibility-receipt-panel.tsx",
    "apps/web/src/app/receipt-verifier.tsx",
    "apps/web/src/app/verify/page.tsx",
  ];
  for (const file of localizedFiles) {
    const src = fs.readFileSync(file, "utf8");
    assert.match(src, /useI18n\(/, `${file} should call useI18n()`);
  }

  const catalogSrc = fs.readFileSync("apps/web/src/app/catalog.tsx", "utf8");
  const popularKeys = [
    "catalog.popular_income_savings",
    "catalog.popular_health",
    "catalog.popular_housing",
    "catalog.popular_education",
    "catalog.popular_families",
  ];
  for (const key of popularKeys) {
    assert.match(catalogSrc, new RegExp(key.replace(".", "\\.")), `catalog.tsx should use ${key}`);
    for (const locale of SUPPORTED_LOCALES) {
      assert.ok(LOCALE_DICTIONARIES[locale][key]?.trim().length > 0, `${locale} missing ${key}`);
    }
  }
});
