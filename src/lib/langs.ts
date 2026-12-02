// Language helpers for the Bergamot (Mozilla Firefox Translations) engine.
//
// The Mozilla model registry is the source of truth for which source
// languages can be translated to English. The list below mirrors the current
// registry (models.json, verified against it): every EU storefront language
// Lidl operates in has an xx->en model — hr (Croatian) is Nightly-only, all
// other pairs ship as Release models.
import { createHash } from "node:crypto";
import { COUNTRIES } from "./lidl/catalog.ts";

export const TARGET_LANG = (process.env.TRANSLATE_TARGET || "en").toLowerCase().trim();

// locale "pt_PT" / "pt-PT" -> "pt"
export function localeToLang(locale: string | null | undefined): string {
  return (locale || "").split(/[-_]/)[0].toLowerCase();
}

// authoritative language for a storefront country code (via Country.locale)
export function langForCountry(code: string | null | undefined): string | null {
  if (!code) return null;
  const c = COUNTRIES.find((c) => c.code === code.toUpperCase());
  return c ? localeToLang(c.locale) : null;
}

export function isEnglishLang(lang: string | null | undefined): boolean {
  return (lang || "").toLowerCase() === "en";
}

export function isEnglishLocale(locale: string | null | undefined): boolean {
  return isEnglishLang(localeToLang(locale));
}

// sha256 of the exact source text — identifies the content a stored English
// value was derived from, so stale translations can be detected without
// re-translating everything every day
export function sourceHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// cache identity: engine + model version + language pair + source text hash.
// Identical text in two languages never shares an entry; a model upgrade
// never silently reuses an older model's output.
export function cacheKey(opts: {
  engine: string;
  engineVersion: string;
  modelVersion: string;
  from: string;
  to: string;
  text: string;
}): string {
  return createHash("sha256")
    .update(
      [opts.engine, opts.engineVersion, opts.modelVersion, opts.from, opts.to, sourceHash(opts.text)].join("\u0000"),
      "utf8",
    )
    .digest("hex");
}

// xx->en pairs in the current official Mozilla registry. "nightly" pairs have
// no Release model yet — the sidecar reports the actual status per pair.
// Verified against models.json (generated 2026-12-02).
export const MOZILLA_PAIR_STATUS: Record<string, "release" | "nightly"> = {
  de: "release", fr: "release", it: "release", es: "release", pt: "release",
  nl: "release", pl: "release", cs: "release", hu: "release", bg: "release",
  sl: "release", fi: "release", et: "release", sk: "release", ro: "release",
  el: "release", sv: "release", da: "release", lt: "release", lv: "release",
  hr: "nightly",
};

export function pairStatus(lang: string): "release" | "nightly" | "unavailable" {
  return MOZILLA_PAIR_STATUS[lang.toLowerCase()] ?? "unavailable";
}
