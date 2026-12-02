// Title backfill — the translation pass that runs AFTER crawls (decoupled by
// design: crawling stores originals fast and never waits on a provider).
// Since the Bergamot migration this delegates to the same central,
// language-aware processing logic as the admin "Translate everything" job
// (translateEverything), so the scheduled pass covers every content type with
// identical cache/override semantics.
import { prisma } from "./db.ts";
import { translateEverything } from "./translateAll.ts";

export type BackfillSummary = { total: number; done: number; failed: number };

export async function backfillTitles(opts: { max?: number } = {}): Promise<BackfillSummary> {
  const total = await prisma.product.count({
    where: {
      OR: [{ titleEn: null }, { titleEnOrigin: "auto" }],
      title: { not: "" },
    },
  });
  if (!total) return { total, done: 0, failed: 0 };
  const r = await translateEverything({ max: opts.max });
  return { total, done: r.titles.done, failed: r.failed };
}
