// Double-check pass (24 h cadence, also `npm run reconcile`).
//
// Redesigned for the Bergamot system: instead of re-translating stored values
// every day and overwriting whatever differs (which used to destroy
// administrator wording), this pass only verifies *automatic* translations:
//
//   - stale: the source text (or its language) changed after the English
//     value was written (source-hash mismatch) -> re-translate once;
//   - broken: the stored English value is empty or identical to the
//     untranslated original -> re-translate once.
//
// Values with origin "manual" (administrator edits) or "source" (the source
// was already English, e.g. ParkPrice imports) are never touched here. A
// model upgrade does NOT invalidate stored values — new translations are only
// written when a row is genuinely missing or stale, and the persistent cache
// key includes the model version so old cache rows are never reused.
//
//   npm run reconcile                check 400 products
//   npm run reconcile -- --limit=100
//   npm run reconcile -- --dry-run
import { prisma } from "./db.ts";
import { translateMany, translationEnabled, lastServiceError } from "./translate.ts";
import { sourceHash } from "./langs.ts";

const CHUNK = 40;

// catalog offset of the next pass (rotates with each run)
let cursor = 0;

export interface ReconcileSummary {
  checked: number;
  refilledTitle: number;
  refilledDescription: number;
  refilledSpecs: number;
  skippedManual: number;
  failed: number;
  dryRun: boolean;
}

export async function reconcileTranslations(
  opts: { limit?: number; dryRun?: boolean; shouldStop?: () => boolean; onProgress?: (line: string) => void } = {},
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = {
    checked: 0,
    refilledTitle: 0,
    refilledDescription: 0,
    refilledSpecs: 0,
    skippedManual: 0,
    failed: 0,
    dryRun: !!opts.dryRun,
  };
  if (!translationEnabled()) return summary;
  const limit = opts.limit ?? Number(process.env.RECONCILE_LIMIT || 400);
  if (!limit) return summary;

  const total = await prisma.product.count({ where: { title: { not: "" } } });
  if (!total) return summary;

  // rotate the window so every pass covers a different slice of the catalog
  const offset = cursor % total;
  const products = await prisma.product.findMany({
    where: { title: { not: "" } },
    select: {
      erpNumber: true,
      title: true,
      titleEn: true,
      titleEnOrigin: true,
      titleLanguage: true,
      titleSourceHash: true,
      description: true,
      descriptionEn: true,
      descriptionEnOrigin: true,
      descriptionLanguage: true,
      descriptionSourceHash: true,
      specs: true,
      specsEn: true,
      specsEnOrigin: true,
      specsLanguage: true,
      specsSourceHash: true,
    },
    orderBy: { erpNumber: "asc" },
    skip: offset,
    take: Math.min(limit, total),
  });
  cursor = (offset + products.length) % total;

  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/["«»„“”']/g, "").replace(/[.,;:!]+$/g, "").trim();
  const stale = (en: string | null, origin: string | null | undefined, src: string, hash: string | null | undefined) =>
    origin === "auto" && (!en || !en.trim() || (hash != null && hash !== sourceHash(src)) || norm(en) === norm(src));

  for (let i = 0; i < products.length; i += CHUNK) {
    if (opts.shouldStop?.()) return summary;
    const chunk = products.slice(i, i + CHUNK);
    summary.skippedManual += chunk.filter((p) => p.titleEnOrigin === "manual").length;

    // stale titles: missing/empty, source-hash mismatch or identical to original
    const titleTargets = chunk.filter((p) => stale(p.titleEn, p.titleEnOrigin, p.title, p.titleSourceHash) && p.titleLanguage);
    if (titleTargets.length) {
      const out = await translateMany(titleTargets.map((p) => ({ text: p.title, from: p.titleLanguage! })));
      for (let k = 0; k < titleTargets.length; k++) {
        const p = titleTargets[k];
        const en = out[k];
        if (!en) {
          summary.failed++;
          continue;
        }
        if (!summary.dryRun) {
          await prisma.product
            .update({ where: { erpNumber: p.erpNumber }, data: { titleEn: en, titleEnOrigin: "auto", titleSourceHash: sourceHash(p.title) } })
            .catch(() => null);
        }
        summary.refilledTitle++;
      }
    }

    // descriptions
    const descTargets = chunk.filter(
      (p) =>
        p.description &&
        p.descriptionLanguage &&
        stale(p.descriptionEn, p.descriptionEnOrigin, p.description, p.descriptionSourceHash),
    );
    if (descTargets.length) {
      const out = await translateMany(descTargets.map((p) => ({ text: p.description!.slice(0, 1500), from: p.descriptionLanguage! })));
      for (let k = 0; k < descTargets.length; k++) {
        const p = descTargets[k];
        const en = out[k];
        if (!en) {
          summary.failed++;
          continue;
        }
        if (!summary.dryRun) {
          await prisma.product
            .update({
              where: { erpNumber: p.erpNumber },
              data: { descriptionEn: en.slice(0, 1500), descriptionEnOrigin: "auto", descriptionSourceHash: sourceHash(p.description!) },
            })
            .catch(() => null);
        }
        summary.refilledDescription++;
      }
    }

    // specs (values verified as a whole via the source hash; structure is
    // preserved by the central pass, which is the only writer of specsEn)
    const specsTargets = chunk.filter(
      (p) =>
        p.specs &&
        p.specsLanguage &&
        p.specsEnOrigin === "auto" &&
        (!p.specsEn || !p.specsEn.trim() || (p.specsSourceHash != null && p.specsSourceHash !== sourceHash(p.specs!))),
    );
    if (specsTargets.length) {
      const out = await translateMany(specsTargets.map((p) => ({ text: p.specs!.slice(0, 1500), from: p.specsLanguage! })));
      for (let k = 0; k < specsTargets.length; k++) {
        const p = specsTargets[k];
        const en = out[k];
        if (!en) {
          summary.failed++;
          continue;
        }
        if (!summary.dryRun) {
          await prisma.product
            .update({ where: { erpNumber: p.erpNumber }, data: { specsEn: en.slice(0, 2000), specsEnOrigin: "auto", specsSourceHash: sourceHash(p.specs!) } })
            .catch(() => null);
        }
        summary.refilledSpecs++;
      }
    }

    summary.checked += chunk.length;
    opts.onProgress?.(
      `${Math.min(i + CHUNK, products.length)}/${products.length} checked · ${summary.refilledTitle + summary.refilledDescription + summary.refilledSpecs} refreshed`,
    );
    if (i + CHUNK < products.length) await new Promise((r) => setTimeout(r, 500));
  }

  if (summary.failed) {
    console.warn(`[reconcile] ${summary.failed} rows could not be refreshed — ${lastServiceError() ?? "unknown error"}; originals kept.`);
  }
  return summary;
}
