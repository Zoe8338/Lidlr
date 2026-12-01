// The full translation pass ("Translate everything" in the admin dashboard):
// product titles, descriptions, spec tables, price-table texts (stock status +
// promo ribbons per listing) and leaflet-offer titles. Idempotent — only rows
// with a NULL English value are touched, and identical source strings are
// translated once and written back everywhere they occur.
import { prisma } from "./db.ts";
import { translateTitles, translateTitle, translateText, translationEnabled, sidecarError } from "./translate.ts";

const CHUNK = 80; // -> batches of 10 lines per request inside translate.ts

export type TranslateAllSummary = {
  titles: { total: number; done: number };
  descriptions: { total: number; done: number };
  specs: { total: number; done: number };
  stockTexts: { done: number };
  promos: { done: number };
  offerTitles: { done: number };
};

async function batchShortTexts(
  values: string[],
  max: number,
): Promise<Map<string, string | null>> {
  const map = await translateTitles(values.slice(0, max));
  return map;
}

export async function translateEverything(opts: { max?: number; countries?: string[]; log?: (s: string) => void; shouldStop?: () => boolean } = {}): Promise<TranslateAllSummary> {
  const log = opts.log ?? ((s: string) => console.log(`[translate-all] ${s}`));
  const cap = opts.max ?? Number(process.env.TRANSLATE_BACKFILL_PER_RUN || 500);
  // optional scope: only touch products/listings/leaflets of these storefront
  // country codes (empty/undefined = everything)
  const countries = opts.countries?.map((c) => c.trim().toUpperCase()).filter(Boolean) ?? [];
  const productScope = countries.length ? { listings: { some: { countryCode: { in: countries } } } } : {};
  const summary: TranslateAllSummary = {
    titles: { total: 0, done: 0 },
    descriptions: { total: 0, done: 0 },
    specs: { total: 0, done: 0 },
    stockTexts: { done: 0 },
    promos: { done: 0 },
    offerTitles: { done: 0 },
  };
  if (!translationEnabled()) {
    log("translation is disabled (AUTO_TRANSLATE / LIBRETRANSLATE_URL) — nothing done.");
    return summary;
  }

  // probe the sidecar once with a tiny real request: if it does not answer,
  // every batch below would fail silently and the run would waste 15+ minutes
  // producing zeros
  const probe = await translateTitle("Batterien nicht im Lieferumfang enthalten");
  if (!probe) {
    log(`Sidecar did not answer a test request — nothing was translated. ${sidecarError() ?? ""}`.trim());
    log("Check the Translation sidecar health tile on the Overview tab, `docker ps | grep lidlr-translate` and `docker logs --tail 50 lidlr-translate`. On first start the sidecar downloads its models for a few minutes and fails until done.");
    return summary;
  }

  // --- 1. product titles -----------------------------------------------------
  const titleTotal = await prisma.product.count({ where: { titleEn: null, ...productScope } });
  summary.titles.total = titleTotal;
  if (titleTotal) {
    const take = Math.min(titleTotal, cap);
    log(`titles: ${take}/${titleTotal} to translate${countries.length ? ` (countries: ${countries.join(", ")})` : ""}`);
    const products = await prisma.product.findMany({
      where: { titleEn: null, ...productScope },
      select: { erpNumber: true, title: true },
      orderBy: { lastSeen: "desc" },
      take,
    });
    for (let i = 0; i < products.length; i += CHUNK) {
      if (opts.shouldStop?.()) return summary;
      const chunk = products.slice(i, i + CHUNK);
      const map = await translateTitles(chunk.map((p) => p.title));
      for (const p of chunk) {
        const en = map.get(p.title.trim());
        if (!en) continue;
        await prisma.product.update({ where: { erpNumber: p.erpNumber }, data: { titleEn: en } }).catch(() => null);
        summary.titles.done++;
      }
      if (i + CHUNK < products.length) await new Promise((r) => setTimeout(r, 1500));
    }
  }

  // --- 2. descriptions + spec tables ------------------------------------------
  const descTotal = await prisma.product.count({ where: { description: { not: null }, descriptionEn: null, ...productScope } });
  summary.descriptions.total = descTotal;
  if (descTotal) {
    const take = Math.min(descTotal, Math.max(50, Math.floor(cap / 2)));
    log(`descriptions: ${take}/${descTotal} to translate`);
    const products = await prisma.product.findMany({
      where: { description: { not: null }, descriptionEn: null, ...productScope },
      select: { erpNumber: true, description: true },
      orderBy: { lastSeen: "desc" },
      take,
    });
    for (const p of products) {
      const en = await translateText(p.description!);
      if (!en) continue;
      await prisma.product.update({ where: { erpNumber: p.erpNumber }, data: { descriptionEn: en } }).catch(() => null);
      summary.descriptions.done++;
    }
  }
  const specsTotal = await prisma.product.count({ where: { specs: { not: null }, specsEn: null, ...productScope } });
  summary.specs.total = specsTotal;
  if (specsTotal) {
    const take = Math.min(specsTotal, Math.max(50, Math.floor(cap / 2)));
    log(`spec tables: ${take}/${specsTotal} to translate`);
    const products = await prisma.product.findMany({
      where: { specs: { not: null }, specsEn: null, ...productScope },
      select: { erpNumber: true, specs: true },
      orderBy: { lastSeen: "desc" },
      take,
    });
    for (const p of products) {
      const en = await translateText(p.specs!);
      if (!en) continue;
      await prisma.product.update({ where: { erpNumber: p.erpNumber }, data: { specsEn: en } }).catch(() => null);
      summary.specs.done++;
    }
  }

  // --- 3. price-table texts: stock status + promo ribbons ---------------------
  // distinct source strings, each translated once, written back to every row
  for (const [field, enField, bucket] of [
    ["stockText", "stockTextEn", summary.stockTexts],
    ["promo", "promoEn", summary.promos],
  ] as const) {
    const rows = await prisma.listing.findMany({
      where: {
        [field]: { not: null },
        [enField]: null,
        ...(countries.length ? { countryCode: { in: countries } } : {}),
      },
      select: { [field]: true },
      distinct: [field],
    });
    const values = rows.map((r) => (r as unknown as Record<string, string | null>)[field]!).filter((v) => v.trim());
    if (!values.length) continue;
    log(`${field}: ${values.length} distinct untranslated values`);
    const map = await batchShortTexts(values, 400);
    for (const [src, en] of map) {
      if (!en) continue;
      await prisma.listing.updateMany({ where: { [field]: src }, data: { [enField]: en } });
      bucket.done += 1;
    }
  }

  // --- 4. leaflet-offer titles (current + upcoming leaflets) -------------------
  const now = new Date();
  const offerRows = await prisma.leafletOffer.findMany({
    where: {
      titleEn: null,
      leaflet: {
        OR: [{ validUntil: { gte: now } }, { validUntil: null }],
        ...(countries.length ? { countryCode: { in: countries } } : {}),
      },
    },
    select: { title: true },
    distinct: ["title"],
  });
  const offerValues = offerRows.map((r) => r.title).filter((v) => v.trim()).slice(0, cap);
  if (offerValues.length) {
    log(`leaflet offers: ${offerValues.length} distinct untranslated titles`);
    const map = await batchShortTexts(offerValues, offerValues.length);
    for (const [src, en] of map) {
      if (!en) continue;
      await prisma.leafletOffer.updateMany({ where: { title: src }, data: { titleEn: en } });
      summary.offerTitles.done += 1;
    }
  }

  if (
    summary.titles.total + summary.descriptions.total + summary.specs.total > 0 &&
    summary.titles.done + summary.descriptions.done + summary.specs.done === 0
  ) {
    log(
      `WARNING: ${summary.titles.total + summary.descriptions.total + summary.specs.total} rows needed translation but none succeeded. Last sidecar error: ${sidecarError() ?? "unknown"}. Originals were kept and will be retried by the next pass.`,
    );
  }
  return summary;
}
