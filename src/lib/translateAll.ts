// The central translation pass ("Translate everything" in the admin dashboard
// and the scheduled pass after crawls): product titles, descriptions, spec
// tables, price-table texts (stock status + promo ribbons per listing) and
// leaflet-offer titles — all through the language-aware Bergamot adapter with
// the persistent TranslationCache.
//
// Every content type uses its own source language:
//   title        -> Product.titleLanguage (set by the crawler)
//   description  -> Product.descriptionLanguage (set by the manuals pass)
//   specs        -> Product.specsLanguage
// Legacy rows missing a language are backfilled first: storefront majority
// vote, then a conservative text guess; anything still unresolved is counted
// and skipped.
//   stock/promo  -> the Listing's storefront country language
//   offer titles -> the leaflet's country language
//
// Idempotent: rows whose English value is missing, or whose automatic
// translation is stale (source text changed), are re-done; manual
// ("manual") and English-source ("source") values are never touched.
// Failed translations are never cached — originals are kept and retried.
import { prisma } from "./db.ts";
import type { Prisma } from "@prisma/client";
import { translateSpecsJson } from "./specsTranslate.ts";
import { translateMany, translateTitle, translationEnabled, translationStats, lastServiceError, serviceLanguages } from "./translate.ts";
import { guessLang, isEnglishLang, langForCountry, sourceHash, localeToLang } from "./langs.ts";
import { COUNTRIES } from "./lidl/catalog.ts";

const CHUNK = 40;

export type TranslateAllSummary = {
  productsFound: number;
  titles: { total: number; done: number };
  descriptions: { total: number; done: number };
  specs: { total: number; done: number };
  stockTexts: { done: number };
  promos: { done: number };
  offerTitles: { done: number };
  cacheHits: number;
  failed: number;
  unsupportedLangs: number;
  unknownLangs: number;
  remaining: { titles: number; descriptions: number; specs: number };
};

function emptySummary(): TranslateAllSummary {
  return {
    productsFound: 0,
    titles: { total: 0, done: 0 },
    descriptions: { total: 0, done: 0 },
    specs: { total: 0, done: 0 },
    stockTexts: { done: 0 },
    promos: { done: 0 },
    offerTitles: { done: 0 },
    cacheHits: 0,
    failed: 0,
    unsupportedLangs: 0,
    unknownLangs: 0,
    remaining: { titles: 0, descriptions: 0, specs: 0 },
  };
}

// Legacy rows have no source-language provenance — resolve it from the
// storefronts the product was crawled in (majority vote over Country.locale);
// titles, descriptions and spec tables are tracked separately because they are
// captured from different storefronts. When the vote cannot decide (no
// listings, or a tie), a conservative text guess is the last resort. Records
// that stay unresolved are counted, never translated blind.
const LANG_FIELDS = ["title", "description", "specs"] as const;
type LangField = (typeof LANG_FIELDS)[number];

const FIELD_LABEL: Record<LangField, string> = { title: "titles", description: "descriptions", specs: "spec tables" };

async function backfillLanguages(field: LangField, productScope: object, limit: number): Promise<{ resolved: number; unknown: number }> {
  const langField = `${field}Language`;
  const enField = field === "title" ? "titleEn" : field === "description" ? "descriptionEn" : "specsEn";
  const textWhere = field === "title" ? { title: { not: "" } } : { [field]: { not: null } };
  const pending = await prisma.product.findMany({
    where: { [enField]: null, [langField]: null, ...textWhere, ...productScope } as Prisma.ProductWhereInput,
    select: { erpNumber: true, [field]: true, listings: { select: { countryCode: true } } } as Prisma.ProductSelect,
    take: limit,
    orderBy: { lastSeen: "desc" },
  });
  let resolved = 0;
  let unknown = 0;
  for (const p of pending) {
    const text = String((p as unknown as Record<string, string | null>)[field] ?? "");
    const counts = new Map<string, number>();
    for (const l of p.listings) {
      const lang = langForCountry(l.countryCode);
      if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1);
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const lang =
      sorted.length === 1 || (sorted.length > 1 && sorted[0][1] > sorted[1][1])
        ? sorted[0][0]
        : guessLang(text);
    if (!lang) {
      unknown++;
      continue;
    }
    if (isEnglishLang(lang)) {
      // English source text is its own translation — complete the row directly
      await prisma.product
        .update({
          where: { erpNumber: p.erpNumber },
          data: {
            [langField]: "en",
            [enField]: field === "description" ? text.slice(0, 1500) : text,
            [`${enField}Origin`]: "source",
            [`${field}SourceHash`]: sourceHash(text),
          } as Prisma.ProductUpdateInput,
        })
        .catch(() => null);
    } else {
      await prisma.product.update({ where: { erpNumber: p.erpNumber }, data: { [langField]: lang } }).catch(() => null);
    }
    resolved++;
  }
  return { resolved, unknown };
}

export async function translateEverything(
  opts: {
    max?: number;
    all?: boolean;
    countries?: string[];
    languages?: string[];
    log?: (s: string) => void;
    shouldStop?: () => boolean;
  } = {},
): Promise<TranslateAllSummary> {
  const log = opts.log ?? ((s: string) => console.log(`[translate-all] ${s}`));
  const cap = opts.all ? Number.POSITIVE_INFINITY : opts.max ?? Number(process.env.TRANSLATE_BACKFILL_PER_RUN || 500);
  const countries = opts.countries?.map((c) => c.trim().toUpperCase()).filter(Boolean) ?? [];
  const languages = opts.languages?.map((l) => l.trim().toLowerCase()).filter(Boolean) ?? [];
  // language scope expands to every enabled storefront using it; country scope
  // is used as-is (the admin action enforces that only one scope kind is set)
  const scopeCountries = countries.length
    ? countries
    : languages.length
      ? COUNTRIES.filter((c) => c.enabled && languages.includes(localeToLang(c.locale))).map((c) => c.code)
      : [];
  const productScope = scopeCountries.length ? { listings: { some: { countryCode: { in: scopeCountries } } } } : {};
  const listingScope = scopeCountries.length ? { countryCode: { in: scopeCountries } } : {};

  const summary = emptySummary();
  const statsBefore = translationStats();
  if (!translationEnabled()) {
    log("translation is disabled (AUTO_TRANSLATE / TRANSLATION_SERVICE_URL) — nothing done.");
    return summary;
  }

  // the sidecar answers /health and /v1/languages immediately, but translate
  // POSTs fail with 503 until its models are loaded (a cold boot downloads
  // every model and staggers worker starts — minutes). Wait for readiness so
  // a batch run doesn't race the boot and burn every row on retries.
  const bootDeadline = Date.now() + Math.max(60_000, Number(process.env.TRANSLATION_BOOT_WAIT_MS || 10 * 60_000));
  for (;;) {
    if (opts.shouldStop?.()) return summary;
    const info = await serviceLanguages(true);
    const phase = info?.phase ?? null;
    if (!info || phase === "ready" || phase === "degraded") break;
    if (Date.now() >= bootDeadline) {
      log(`translation service still ${phase} after the boot wait — starting anyway (rows that fail are retried by the next pass).`);
      break;
    }
    log(`translation service is ${phase} — waiting for its models to finish loading…`);
    await new Promise((r) => setTimeout(r, 10_000));
  }

  // probe the service once with a tiny real request: if it does not answer,
  // every batch below would fail silently and the run would waste 15+ minutes
  // producing zeros
  const probe = await translateTitle("Batterien nicht im Lieferumfang enthalten", "de");
  if (!probe) {
    log(`Translation service did not answer a test request — nothing was translated. ${lastServiceError() ?? ""}`.trim());
    log("Check the Translation service health tile on the Overview tab, `docker ps | grep lidlr-translate` and `docker logs --tail 50 lidlr-translate`. On first start the service downloads its models for a few minutes and is not ready until done.");
    return summary;
  }

  // --- 0. legacy language backfill -------------------------------------------
  const backfillLimit = opts.all ? 5000 : Math.max(cap, 200);
  for (const field of LANG_FIELDS) {
    const langs = await backfillLanguages(field, productScope, backfillLimit);
    summary.unknownLangs += langs.unknown;
    if (langs.resolved) log(`resolved missing ${FIELD_LABEL[field]} source languages for ${langs.resolved} products (storefront vote, text guess as fallback)`);
    if (langs.unknown) log(`${langs.unknown} products have an unknown ${field} language — left untranslated (no language guessed).`);
  }

  // --- 1. product titles ------------------------------------------------------
  // includes stale automatic translations (source text changed since they
  // were written); manual/source values are never touched
  const titleCandidates = await prisma.product.findMany({
    where: {
      title: { not: "" },
      OR: [{ titleEn: null }, { titleEnOrigin: "auto" }],
      ...productScope,
    },
    select: { erpNumber: true, title: true, titleEn: true, titleEnOrigin: true, titleLanguage: true, titleSourceHash: true },
    orderBy: { lastSeen: "desc" },
  });
  summary.productsFound = titleCandidates.length;
  const titleStale = titleCandidates.filter(
    (p) => p.titleEn && p.titleEnOrigin === "auto" && p.titleSourceHash !== sourceHash(p.title),
  );
  const titleTodo = titleCandidates
    .filter((p) => !p.titleEn || (p.titleEnOrigin === "auto" && p.titleSourceHash !== sourceHash(p.title)))
    .filter((p) => p.titleLanguage);
  summary.titles.total = titleTodo.length;
  summary.unknownLangs += titleCandidates.filter((p) => !p.titleEn && !p.titleLanguage).length;
  if (titleTodo.length) {
    const take = titleTodo.slice(0, cap);
    log(
      `titles: ${take.length} to translate` +
        (titleStale.length ? ` (${titleStale.length} stale automatic ones re-done)` : "") +
        (scopeCountries.length ? ` (countries: ${scopeCountries.join(", ")})` : ""),
    );
    for (let i = 0; i < take.length; i += CHUNK) {
      if (opts.shouldStop?.()) return summary;
      const chunk = take.slice(i, i + CHUNK);
      const out = await translateMany(chunk.map((p) => ({ text: p.title, from: p.titleLanguage! })));
      for (let k = 0; k < chunk.length; k++) {
        const en = out[k];
        const p = chunk[k];
        if (!en) {
          summary.failed++;
          continue;
        }
        if (en === p.titleEn) continue;
        await prisma.product
          .update({
            where: { erpNumber: p.erpNumber },
            data: { titleEn: en, titleEnOrigin: "auto", titleSourceHash: sourceHash(p.title) },
          })
          .catch(() => null);
        summary.titles.done++;
      }
      if (i + CHUNK < take.length) await new Promise((r) => setTimeout(r, 400));
    }
  }

  // --- 2. descriptions ---------------------------------------------------------
  const descCandidates = await prisma.product.findMany({
    where: {
      description: { not: null },
      OR: [{ descriptionEn: null }, { descriptionEnOrigin: "auto" }],
      ...productScope,
    },
    select: { erpNumber: true, description: true, descriptionEn: true, descriptionEnOrigin: true, descriptionLanguage: true, descriptionSourceHash: true },
    orderBy: { lastSeen: "desc" },
  });
  const descTodo = descCandidates
    .filter((p) => !p.descriptionEn || (p.descriptionEnOrigin === "auto" && p.descriptionSourceHash !== sourceHash(p.description!)))
    .filter((p) => p.descriptionLanguage);
  summary.descriptions.total = descTodo.length;
  summary.unknownLangs += descCandidates.filter((p) => p.description && !p.descriptionEn && !p.descriptionLanguage).length;
  if (descTodo.length) {
    const take = descTodo.slice(0, Math.max(50, Math.floor(cap / 2)));
    log(`descriptions: ${take.length}/${descTodo.length} to translate`);
    for (const p of take) {
      if (opts.shouldStop?.()) return summary;
      const en = (await translateMany([{ text: p.description!, from: p.descriptionLanguage! }]))[0];
      if (!en) {
        summary.failed++;
        continue;
      }
      if (en === p.descriptionEn) continue;
      await prisma.product
        .update({
          where: { erpNumber: p.erpNumber },
          data: { descriptionEn: en.slice(0, 1500), descriptionEnOrigin: "auto", descriptionSourceHash: sourceHash(p.description!) },
        })
        .catch(() => null);
      summary.descriptions.done++;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  // --- 3. spec tables (JSON-aware: key/value pairs, numbers/units untouched) ----
  const specsCandidates = await prisma.product.findMany({
    where: {
      specs: { not: null },
      OR: [{ specsEn: null }, { specsEnOrigin: "auto" }],
      ...productScope,
    },
    select: { erpNumber: true, specs: true, specsEn: true, specsEnOrigin: true, specsLanguage: true, specsSourceHash: true },
    orderBy: { lastSeen: "desc" },
  });
  const specsTodo = specsCandidates
    .filter((p) => !p.specsEn || (p.specsEnOrigin === "auto" && p.specsSourceHash !== sourceHash(p.specs!)))
    .filter((p) => p.specsLanguage);
  summary.specs.total = specsTodo.length;
  summary.unknownLangs += specsCandidates.filter((p) => p.specs && !p.specsEn && !p.specsLanguage).length;
  if (specsTodo.length) {
    const take = specsTodo.slice(0, Math.max(50, Math.floor(cap / 2)));
    log(`spec tables: ${take.length}/${specsTodo.length} to translate`);
    for (const p of take) {
      if (opts.shouldStop?.()) return summary;
      const en = await translateSpecsJson(p.specs!, p.specsLanguage!);
      if (!en) {
        summary.failed++;
        continue;
      }
      if (en === p.specsEn) continue;
      await prisma.product
        .update({
          where: { erpNumber: p.erpNumber },
          data: { specsEn: en, specsEnOrigin: "auto", specsSourceHash: sourceHash(p.specs!) },
        })
        .catch(() => null);
      summary.specs.done++;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  // --- 4. price-table texts: stock status + promo ribbons ----------------------
  // distinct (text, country) pairs — the same string in two countries may be
  // two languages and must never share a cache entry
  const listingFieldDefs = [
    { field: "stockText", enField: "stockTextEn", bucket: summary.stockTexts },
    { field: "promo", enField: "promoEn", bucket: summary.promos },
  ] as const;
  for (const { field, enField, bucket } of listingFieldDefs) {
    const where: Prisma.ListingWhereInput =
      field === "stockText"
        ? { stockText: { not: null }, stockTextEn: null, ...listingScope }
        : { promo: { not: null }, promoEn: null, ...listingScope };
    const rows = await prisma.listing.findMany({
      where,
      select: field === "stockText" ? { stockText: true, countryCode: true } : { promo: true, countryCode: true },
      distinct: [field, "countryCode"],
    });
    const items = rows
      .map((r) => ({
        value: ((r as unknown as Record<string, string | null>)[field] ?? "").trim(),
        countryCode: r.countryCode,
      }))
      .filter((r) => r.value);
    if (!items.length) continue;
    const translatable = items.filter((r) => {
      const lang = langForCountry(r.countryCode);
      return lang && !isEnglishLang(lang);
    });
    summary.unsupportedLangs += items.length - translatable.length;
    if (!translatable.length) continue;
    log(`${field}: ${translatable.length} distinct untranslated (value, country) pairs`);
    const out = await translateMany(
      translatable.map((r) => ({ text: r.value, from: langForCountry(r.countryCode)! })),
    );
    for (let i = 0; i < translatable.length; i++) {
      const en = out[i];
      if (!en) {
        summary.failed++;
        continue;
      }
      const src = translatable[i].value;
      const where: Prisma.ListingWhereInput =
        field === "stockText"
          ? { stockText: src, countryCode: translatable[i].countryCode, stockTextEn: null }
          : { promo: src, countryCode: translatable[i].countryCode, promoEn: null };
      const data: Prisma.ListingUpdateManyMutationInput =
        field === "stockText" ? { stockTextEn: en } : { promoEn: en };
      const updated = await prisma.listing.updateMany({ where, data }).catch(() => null);
      if (updated && updated.count) bucket.done += 1;
    }
  }

  // --- 5. leaflet-offer titles (current + upcoming leaflets) --------------------
  const now = new Date();
  const offerRows = await prisma.leafletOffer.findMany({
    where: {
      titleEn: null,
      leaflet: {
        OR: [{ validUntil: { gte: now } }, { validUntil: null }],
        ...listingScope,
      },
    },
    select: { title: true, leaflet: { select: { countryCode: true } } },
    distinct: ["title", "leafletId"],
  });
  const offerItems = offerRows
    .map((r) => ({ value: r.title.trim(), countryCode: r.leaflet.countryCode }))
    .filter((r) => r.value);
  const offerTranslatable = offerItems.filter((r) => {
    const lang = langForCountry(r.countryCode);
    return lang && !isEnglishLang(lang);
  });
  summary.unsupportedLangs += offerItems.length - offerTranslatable.length;
  if (offerTranslatable.length) {
    const take = offerTranslatable.slice(0, cap);
    log(`leaflet offers: ${take.length} distinct untranslated titles`);
    const out = await translateMany(
      take.map((r) => ({ text: r.value, from: langForCountry(r.countryCode)! })),
    );
    for (let i = 0; i < take.length; i++) {
      const en = out[i];
      if (!en) {
        summary.failed++;
        continue;
      }
      const updated = await prisma.leafletOffer
        .updateMany({
          where: { title: take[i].value, titleEn: null, leaflet: { countryCode: take[i].countryCode } },
          data: { titleEn: en },
        })
        .catch(() => null);
      if (updated && updated.count) summary.offerTitles.done += 1;
    }
  }

  // --- 6. counters ---------------------------------------------------------------
  const statsAfter = translationStats();
  summary.cacheHits = Math.max(0, statsAfter.cacheHits - statsBefore.cacheHits);
  summary.failed = Math.max(summary.failed, statsAfter.failures - statsBefore.failures);
  summary.unsupportedLangs = Math.max(summary.unsupportedLangs, statsAfter.unsupported - statsBefore.unsupported);
  summary.remaining.titles = await prisma.product.count({
    where: { titleEn: null, title: { not: "" }, ...productScope },
  });
  summary.remaining.descriptions = await prisma.product.count({
    where: { description: { not: null }, descriptionEn: null, ...productScope },
  });
  summary.remaining.specs = await prisma.product.count({
    where: { specs: { not: null }, specsEn: null, ...productScope },
  });

  if (
    summary.titles.total + summary.descriptions.total + summary.specs.total > 0 &&
    summary.titles.done + summary.descriptions.done + summary.specs.done === 0
  ) {
    log(
      `WARNING: ${summary.titles.total + summary.descriptions.total + summary.specs.total} rows needed translation but none succeeded. Last service error: ${lastServiceError() ?? "unknown"}. Originals were kept and will be retried by the next pass.`,
    );
  } else if (summary.failed > 0) {
    log(
      `WARNING: ${summary.failed} rows failed this pass. Last service error: ${lastServiceError() ?? "unknown"}. Originals were kept and will be retried by the next pass.`,
    );
  }
  return summary;
}
