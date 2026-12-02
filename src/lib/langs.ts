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

// Last-resort source-language guess for legacy rows whose storefronts cannot
// resolve a language (no listings, or a tie vote). Deliberately conservative —
// a wrong guess produces a wrong translation, so it only answers when the text
// carries distinctive evidence (script, unique diacritics, or enough
// stopword mass).
// Never returns "en": ASCII-only text is indistinguishable from several
// languages and translating English through an xx->en model would fail anyway.
const LANG_MARKS: Record<string, string[]> = {
  // ż is deliberately absent: Czech and Slovak use ž just as often, so it
  // would misfire Czech/Slovak titles as Polish
  pl: ["ł", "ś", "ź", "ń"],
  lt: ["ė", "į", "ų"],
  lv: ["ā", "ē", "ģ", "ķ", "ļ", "ņ", "ū"],
  cs: ["ě", "ř", "ů", "ť", "ž"],
  sk: ["ľ", "ĺ", "ŕ", "ô", "ž"],
  hu: ["ő", "ű"],
  ro: ["ă", "ș", "ş", "ț", "ţ", "â", "î"],
  hr: ["đ", "ć"],
  et: ["õ"],
  da: ["æ", "ø", "å"],
  sv: ["å", "ä", "ö"],
  fi: ["ä", "ö"],
  de: ["ß", "ä", "ö", "ü"],
  es: ["ñ", "¿", "¡"],
  pt: ["ã", "õ", "â", "ê", "ô"],
  fr: ["ç", "è", "ê", "ë", "ï", "ù", "û", "ô", "à"],
  it: ["è", "à", "ì", "ò"],
};

const LANG_STOPWORDS: Record<string, string[]> = {
  de: ["der", "die", "das", "und", "mit", "für", "oder", "von"],
  nl: ["het", "een", "van", "voor", "met"],
  fr: ["les", "des", "avec", "pour", "dans", "sous"],
  it: ["della", "delle", "dello", "nel", "con", "per", "che", "senza", "di"],
  es: ["con", "del", "una", "uno", "por", "donde", "sin"],
  pt: ["para", "não", "em", "até", "você", "também", "com"],
  pl: ["oraz", "dla", "nie", "jest", "się"],
  cs: ["pro", "nebo", "ale", "který"],
  sk: ["pre", "alebo", "ktorý", "bolo"],
  hr: ["za", "nije", "svaki"],
  sl: ["in", "za", "kot"],
  ro: ["pentru", "din", "este", "si", "cu"],
  hu: ["és", "egy", "nincs"],
  fi: ["ja", "sekä", "kanssa"],
  sv: ["och", "för", "är"],
  da: ["og", "til", "er"],
  et: ["ning", "on", "ei"],
  lv: ["un", "ir", "nav"],
  lt: ["ir", "su", "yra"],
};

export function guessLang(text: string): string | null {
  const s = (text || "").toLowerCase();
  if (!s) return null;
  if (/[\u0400-\u04FF]/.test(s)) return "bg";
  if (/[\u0370-\u03FF]/.test(s)) return "el";
  const scores = new Map<string, number>();
  for (const [lang, marks] of Object.entries(LANG_MARKS)) {
    let n = 0;
    for (const m of marks) n += s.split(m).length - 1;
    if (n) scores.set(lang, n);
  }
  const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (sorted.length === 1) return sorted[0][0];
  if (sorted.length > 1 && sorted[0][1] > sorted[1][1]) return sorted[0][0];
  const words = new Set(s.split(/[^a-z\u00e0-\u017f]+/).filter(Boolean));
  const stop = new Map<string, number>();
  for (const [lang, list] of Object.entries(LANG_STOPWORDS)) {
    let n = 0;
    for (const w of list) if (words.has(w)) n += w.length;
    if (n) stop.set(lang, n);
  }
  // length-weighted: a single 3+ letter stopword can decide (product titles
  // are short — "Stofzuiger met cycloonfilter" has only "met"), and words
  // shared between two candidate lists (con es/it, za hr/sl) tie out to null
  const byStop = [...stop.entries()].sort((a, b) => b[1] - a[1]);
  if (byStop.length && byStop[0][1] >= 3 && (byStop.length === 1 || byStop[0][1] > byStop[1][1])) return byStop[0][0];
  return null;
}
