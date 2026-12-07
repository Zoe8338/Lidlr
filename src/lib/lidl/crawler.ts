import { PrismaClient } from "@prisma/client";
import { BRANDS, COUNTRIES, inFamily, detectBrandSlug, type CountryConfig } from "./catalog.ts";
import { enabledCountries } from "../countries.ts";
import { brandItems, type LidlItem } from "./client.ts";
import { getFxRates, type FxRates } from "../fx.ts";
import { classifyProduct } from "../classify.ts";
import { ensureBrandForSlug } from "../taxonomy.ts";
import { ingestSourceCategory } from "../sourcecategories.ts";
import { localeToLang, sourceHash } from "../langs.ts";
import { archiveProductPages, ensureArchivedUrl } from "../archives.ts";

const prisma = new PrismaClient();

export type CrawlOptions = {
  countries?: string[];
  brands?: string[];
  source?: string;
  maxItemsPerBrand?: number;
  /** cooperative cancellation — checked before each country */
  shouldStop?: () => boolean;
  /** one line per finished country (admin job live progress) */
  onProgress?: (line: string) => void;
};

export type CrawlSummary = {
  runId: number;
  countries: number;
  newItems: number;
  priceChanges: number;
  errors: number;
  items: number;
  truncated?: number;
  archived?: number;
};

// Product-page archive pass per crawled country (bounded, polite — the whole
// catalog drains over a few daily runs; see the README's archive section).
// Item-driven: a crawled item is archived in every country it is listed in.
// 0 disables it.
const ARCHIVE_PER_CRAWL = Math.max(0, Number(process.env.ARCHIVE_PER_CRAWL || 2000));

// per-brand/keyword cap; large storefronts (DE/UK) can return >1000 items for
// a single brand keyword, so this must stay comfortably above numFound
const MAX_PER_BRAND = Number(process.env.CRAWL_MAX_PER_BRAND || 3000);

const DELAY_MS = Number(process.env.CRAWL_DELAY_MS || 400);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let fxCache: FxRates | null = null;
// rate such that local = EUR x fxRate (ECB reference at crawl time; 1 for the euro area)
async function fxRateFor(currency?: string): Promise<number | null> {
  if (!currency) return null;
  if (currency === "EUR") return 1;
  if (!fxCache) fxCache = await getFxRates();
  return fxCache?.rates[currency] ?? null;
}

// EUR-normalised copy of a local price, written alongside the raw amount so
// filters can compare prices across countries in the database. Null when the
// conversion is impossible (unknown currency/rate) — never zero.
function toEur(amount: number | null | undefined, currency: string | undefined, rates: Record<string, number> | undefined): number | null {
  if (amount == null) return null;
  const cur = currency || "EUR";
  if (cur === "EUR") return amount;
  const rate = rates?.[cur];
  return rate ? amount / rate : null;
}

async function eurRates(): Promise<Record<string, number> | undefined> {
  if (!fxCache) fxCache = await getFxRates();
  return fxCache?.rates;
}

function promoLabel(item: LidlItem): string | undefined {
  if (item.dealOfDay) return "Deal of the day" + (item.promo ? ` | ${item.promo}` : "");
  if (item.flashSale) return "Flash sale" + (item.promo ? ` | ${item.promo}` : "");
  return item.promo;
}

async function ensureCountries() {
  for (const c of COUNTRIES) {
    await prisma.country.upsert({
      where: { code: c.code },
      update: { host: c.host, locale: c.locale, assortment: c.assortment, currency: c.currency },
      create: { code: c.code, name: c.name, host: c.host, locale: c.locale, assortment: c.assortment, currency: c.currency, enabled: c.enabled },
    });
  }
}

// canonical Brand id per crawler brandSlug (undefined = unrecognised label,
// left for the admin review queue). Known brand slugs get their Brand row
// created on demand (ensureBrandForSlug), so a fresh database self-heals and
// every crawl links brands without any admin step. Only hits are cached: the
// taxonomy may be seeded while the process is running, and a cached miss
// would keep new crawls unlinked until restart.
const brandIdCache = new Map<string, number>();
async function brandIdFor(slug: string | undefined): Promise<number | null> {
  if (!slug) return null;
  const cached = brandIdCache.get(slug);
  if (cached != null) return cached;
  const id = await ensureBrandForSlug(slug);
  if (id != null) brandIdCache.set(slug, id);
  return id;
}

async function upsertItem(item: LidlItem, cc: CountryConfig): Promise<{ isNew: boolean; priceChanged: boolean }> {
  const brandSlug = detectBrandSlug(item.brandName, item.title);
  const now = new Date();
  const brandId = await brandIdFor(brandSlug);

  const lang = localeToLang(cc.locale);
  const titleHash = sourceHash(item.title);
  const existingProduct = await prisma.product.findUnique({
    where: { erpNumber: item.erpNumber },
    select: { titleEn: true, brandSource: true, titleLanguage: true, titleSourceHash: true, titleEnOrigin: true },
  });
  const productData = {
    title: item.title,
    brandName: item.brandName,
    brandSlug,
    lastSeen: now,
    removed: false,
    ...(item.images?.length ? { images: JSON.stringify(item.images.slice(0, 4)) } : {}),
  };
  // translation is decoupled from crawling: originals are stored here fast,
  // the background translation pass translates them in its own scheduled pass
  //
  // language provenance: the stored title is whatever this country's crawl
  // last wrote, so titleLanguage always matches the stored title. If the
  // source title or its language changed, an automatic ("auto") English
  // translation is stale and dropped; manual ("manual") edits and
  // English-source ("source", e.g. ParkPrice) values are preserved.
  const sourceChanged =
    existingProduct &&
    (existingProduct.titleLanguage !== lang || existingProduct.titleSourceHash !== titleHash);
  const preserveTitle =
    existingProduct?.titleEnOrigin === "manual" || existingProduct?.titleEnOrigin === "source";
  const titleEn = sourceChanged && !preserveTitle ? null : existingProduct?.titleEn ?? null;
  const titleEnOrigin = sourceChanged && !preserveTitle ? null : existingProduct?.titleEnOrigin ?? null;

  const titleProvenance = {
    titleLanguage: lang,
    titleSourceHash: titleHash,
    ...(titleEn !== null ? { titleEn, titleEnOrigin } : { titleEn: null, titleEnOrigin: null }),
  };

  await prisma.product.upsert({
    where: { erpNumber: item.erpNumber },
    update: {
      ...productData,
      ...titleProvenance,
      // admin-corrected brands survive crawler updates
      ...(brandId && existingProduct?.brandSource !== "admin" ? { brandId, brandSource: "crawler" } : {}),
      ...(item.ians?.length ? { ians: JSON.stringify(item.ians) } : {}),
    },
    create: {
      erpNumber: item.erpNumber,
      ...productData,
      ...titleProvenance,
      ...(brandId ? { brandId, brandSource: "crawler" } : {}),
      ...(item.ians?.length ? { ians: JSON.stringify(item.ians) } : {}),
      category: item.category,
      imageUrl: item.imageUrl,
      images: item.images?.length ? JSON.stringify(item.images.slice(0, 4)) : undefined,
    },
  });

  // title-based classification (brand-independent attributes: power source,
  // voltage, battery platform, ...). Skips unchanged titles internally;
  // failures must never prevent the import.
  try {
    await classifyProduct(item.erpNumber, item.title, item.brandName);
  } catch (e) {
    console.error(`classification failed for ${item.erpNumber}:`, e instanceof Error ? e.message : e);
  }

  // original source category from the search API (flat localised label;
  // idempotent upserts). Failures must never prevent the import.
  if (item.category) {
    try {
      await ingestSourceCategory(item.erpNumber, cc.code, item.category);
    } catch (e) {
      console.error(`source-category ingest failed for ${item.erpNumber}:`, e instanceof Error ? e.message : e);
    }
  }

  const price = item.price ?? null;
  const existing = await prisma.listing.findUnique({
    where: { erpNumber_countryCode: { erpNumber: item.erpNumber, countryCode: cc.code } },
  });

  const rates = await eurRates();
  const currency = item.currency ?? cc.currency;
  const data = {
    url: item.url ? `https://${cc.host}${item.url}` : item.url ?? null,
    currentPrice: price,
    oldPrice: item.oldPrice,
    currentPriceEur: toEur(price, currency, rates),
    oldPriceEur: toEur(item.oldPrice, currency, rates),
    currency,
    online: item.online,
    stockText: item.stockText,
    stockOk: item.stockOk,
    promo: promoLabel(item),
    priceUpdatedAt: now,
  };

  const listing = await prisma.listing.upsert({
    where: { erpNumber_countryCode: { erpNumber: item.erpNumber, countryCode: cc.code } },
    update: data,
    create: { erpNumber: item.erpNumber, countryCode: cc.code, ...data },
  });

  // archival integration: the moment a product's store page is saved, its URL
  // goes into the archive registry (never-archived pages are captured first
  // by the next archive pass). One cheap idempotent upsert — product
  // ingestion never waits for or depends on the capture itself, and failures
  // here are swallowed: the reconcile pass re-creates any missing rows.
  if (data.url) {
    try {
      await ensureArchivedUrl({
        url: data.url,
        erpNumber: item.erpNumber,
        countryCode: cc.code,
        kind: "product",
        source: "crawl",
      });
      // the item is now known to exist here; also queue its store page in
      // every OTHER country it is already listed in, so archiving follows the
      // item across all its countries instead of waiting for each national
      // crawl to rediscover it. Idempotent registry writes only — no fetches.
      const siblings = await prisma.listing.findMany({
        where: { erpNumber: item.erpNumber, url: { not: null }, NOT: { countryCode: cc.code } },
        select: { url: true, countryCode: true },
        take: 40,
      });
      for (const s of siblings) {
        await ensureArchivedUrl({
          url: s.url!,
          erpNumber: item.erpNumber,
          countryCode: s.countryCode,
          kind: "product",
          source: "crawl",
        });
      }
    } catch {
      // archival queueing must never break product discovery
    }
  }

  await prisma.snapshot.create({
    data: {
      listingId: listing.id,
      erpNumber: item.erpNumber,
      countryCode: cc.code,
      price,
      oldPrice: item.oldPrice,
      available: item.stockOk,
      promo: promoLabel(item),
      fxRate: await fxRateFor(item.currency ?? cc.currency),
    },
  });

  return {
    isNew: !existing,
    priceChanged: !!existing && existing.currentPrice !== null && price !== null && existing.currentPrice !== price,
  };
}

export type TrackSignal = {
  erpNumber: string;
  title: string;
  kind: "price_drop" | "restock" | "on_sale" | "target";
  message: string;
};

const MAX_NOTIFS_PER_RUN = 200;

// ParkPrice-style evaluation: for every tracked product, compare the two
// newest snapshots of each country listing and emit signals on
// price drops, restocks and new promo ribbons, applying the per-track
// filters set in the tracking popup (country / price ≤ / offer / online).
export async function evaluateTrackings(): Promise<number> {
  const trackings = await prisma.tracking.findMany({ include: { product: { include: { listings: true } } } });
  if (!trackings.length) return 0;

  let created = 0;
  const seenSignals = new Set<string>();

  for (const t of trackings) {
    const p = t.product;
    for (const listing of p.listings) {
      if (t.countryCode && listing.countryCode !== t.countryCode) continue;
      if (t.onlineOnly != null && (listing.online ?? false) !== t.onlineOnly) continue;
      const snaps = await prisma.snapshot.findMany({
        where: { listingId: listing.id },
        orderBy: { takenAt: "desc" },
        take: 2,
      });
      if (snaps.length < 2) continue;
      const [nowSn, beforeSn] = snaps;

      const target = t.maxPrice;

      let signal: TrackSignal | null = null;
      if (
        target != null &&
        nowSn.price != null &&
        nowSn.price <= target &&
        (beforeSn.price == null || beforeSn.price > target)
      ) {
        signal = {
          erpNumber: p.erpNumber,
          title: p.title,
          kind: "target",
          message: `Target price reached in ${listing.countryCode}: now ${nowSn.price.toFixed(2)} ${listing.currency ?? ""} (your target ≤ ${target})`,
        };
      } else if (target != null && nowSn.price != null && nowSn.price > target) {
        signal = null;
      } else if (nowSn.price != null && beforeSn.price != null && nowSn.price < beforeSn.price) {
        signal = {
          erpNumber: p.erpNumber,
          title: p.title,
          kind: "price_drop",
          message: `Price drop in ${listing.countryCode}: ${beforeSn.price.toFixed(2)} → ${nowSn.price.toFixed(2)} ${listing.currency ?? ""}`,
        };
      } else if (beforeSn.available === false && nowSn.available === true) {
        signal = {
          erpNumber: p.erpNumber,
          title: p.title,
          kind: "restock",
          message: `Back in stock in ${listing.countryCode}${nowSn.price != null ? ` at ${nowSn.price.toFixed(2)} ${listing.currency ?? ""}` : ""}`,
        };
      } else if (nowSn.promo && nowSn.promo !== beforeSn.promo) {
        signal = {
          erpNumber: p.erpNumber,
          title: p.title,
          kind: "on_sale",
          message: `New promo in ${listing.countryCode}: ${nowSn.promo}`,
        };
      }
      if (!signal) continue;
      if (t.offerOnly === true && !nowSn.promo) continue;
      if (t.offerOnly === false && nowSn.promo) continue;

      const dupe = await prisma.notification.findFirst({
        where: {
          userId: t.userId,
          erpNumber: signal.erpNumber,
          message: signal.message,
          createdAt: { gt: new Date(Date.now() - 7 * 24 * 3600 * 1000) },
        },
      });
      if (dupe) continue;
      const sigKey = `${t.userId}:${signal.erpNumber}:${signal.kind}`;
      if (seenSignals.has(sigKey)) continue;

      await prisma.notification.create({
        data: {
          userId: t.userId,
          erpNumber: t.erpNumber,
          title: signal.title,
          message: signal.message,
          viaEmail: t.notifyEmail,
          viaWhatsapp: t.notifyWhatsapp,
        },
      });
      seenSignals.add(sigKey);
      created++;
      if (created >= MAX_NOTIFS_PER_RUN) return created;
    }
  }
  return created;
}

export async function runCrawl(opts: CrawlOptions = {}): Promise<CrawlSummary> {
  await ensureCountries();
  const run = await prisma.crawlRun.create({
    data: { source: opts.source ?? "manual", countries: 0 },
  });

  let countries = 0;
  let newItems = 0;
  let priceChanges = 0;
  let errors = 0;
  let items = 0;
  let truncated = 0;
  let archived = 0;

  const countriesToCrawl = (await enabledCountries()).filter((c) => !opts.countries || opts.countries.map((x) => x.toUpperCase()).includes(c.code));
  const brandsToCrawl = BRANDS.filter((b) => !opts.brands || opts.brands.includes(b.slug));
  const seen = new Set<string>();

  for (const cc of countriesToCrawl) {
    if (opts.shouldStop?.()) break;
    countries++;
    const countryItems: LidlItem[] = [];
    for (const brand of brandsToCrawl) {
      try {
        const maxItems = opts.maxItemsPerBrand ?? MAX_PER_BRAND;
        const lists = await Promise.all(brand.queries.map((q) => brandItems(cc, q, maxItems)));
        // surface any query that hit the cap — the storefront had more items
        // than we collected, i.e. the crawl was truncated
        for (const list of lists) {
          if (list.numFound > list.items.length) truncated++;
        }
        for (const list of lists) {
          for (const item of list.items) {
            if (!inFamily(brand.family, item.brandName, item.title)) continue;
            const key = `${cc.code}:${item.erpNumber}`;
            if (seen.has(key)) continue;
            seen.add(key);
            items++;
            countryItems.push(item);
          }
        }
      } catch {
        errors++;
      }
    }

    const newBefore = newItems;
    const changesBefore = priceChanges;
    if (countryItems.length) {
      for (const item of countryItems) {
        const r = await upsertItem(item, cc);
        if (r.isNew) newItems++;
        if (r.priceChanged) priceChanges++;
      }
    }
    opts.onProgress?.(
      `${cc.code}: ${countryItems.length} items, +${newItems - newBefore} new, ${priceChanges - changesBefore} price changes`,
    );

    if (ARCHIVE_PER_CRAWL > 0 && countryItems.length) {
      try {
        // Item-driven coverage: the items crawled THIS pass get their store
        // page archived in EVERY Lidl country they are listed in (never-
        // archived pages first) — not just the country that was crawled.
        const touchedErps = [...new Set(countryItems.map((i) => i.erpNumber))].slice(0, 2000);
        let r = await archiveProductPages({
          erps: touchedErps,
          maxPerRun: ARCHIVE_PER_CRAWL,
          shouldStop: opts.shouldStop,
          onProgress: opts.onProgress,
        });
        archived += r.captured + r.duplicates;
        // leftover budget drains this country's remaining unarchived registry
        // URLs (older catalog entries this crawl did not touch)
        if (r.processed < ARCHIVE_PER_CRAWL && !opts.shouldStop?.()) {
          const r2 = await archiveProductPages({
            countries: [cc.code],
            maxPerRun: ARCHIVE_PER_CRAWL - r.processed,
            shouldStop: opts.shouldStop,
            onProgress: opts.onProgress,
          });
          archived += r2.captured + r2.duplicates;
          r = {
            products: 0,
            processed: r.processed + r2.processed,
            captured: r.captured + r2.captured,
            duplicates: r.duplicates + r2.duplicates,
            failed: r.failed + r2.failed,
            notFound: r.notFound + r2.notFound,
          };
        }
        if (r.captured + r.duplicates + r.failed > 0) {
          opts.onProgress?.(
            `${cc.code}: archived ${r.captured + r.duplicates} product page${r.captured + r.duplicates === 1 ? "" : "s"} across countries${r.failed ? `, ${r.failed} failed` : ""}`,
          );
        }
      } catch {
        // the archive pass must never fail the crawl itself
      }
    }

    await sleep(DELAY_MS);
  }

  await prisma.crawlRun.update({
    where: { id: run.id },
    data: {
      finishedAt: new Date(),
      countries,
      newItems,
      priceChanges,
      errors,
      notes: `${items} listings scraped${truncated ? ` · ${truncated} queries truncated (raise CRAWL_MAX_PER_BRAND)` : ""}`,
    },
  });

  return truncated || archived
    ? { runId: run.id, countries, newItems, priceChanges, errors, items, truncated, archived }
    : { runId: run.id, countries, newItems, priceChanges, errors, items };
}
