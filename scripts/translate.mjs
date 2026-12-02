// Backfill English titles for products crawled before AUTO_TRANSLATE was on,
// or that no longer appear in live Lidl search results (so the crawler never
// revisits them). Only fills missing titleEn — never overwrites. Language-
// aware: each product's title is translated from its own titleLanguage
// (legacy rows get their language resolved from their storefronts).
//
//   npm run translate             translate every product missing a title
//   npm run translate -- --limit=200
//   npm run translate -- --dry-run
//
// Requires AUTO_TRANSLATE=1 (set by default in docker-compose).
import { PrismaClient } from "@prisma/client";
import { translateMany, translationEnabled } from "../src/lib/translate.ts";
import { langForCountry, sourceHash } from "../src/lib/langs.ts";

const prisma = new PrismaClient();

const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.split("=").slice(1).join("=") : dflt;
};
const LIMIT = Number(arg("limit", "1e9"));
const DRY = args.includes("--dry-run");

if (!translationEnabled()) {
  console.error("AUTO_TRANSLATE is not enabled — set AUTO_TRANSLATE=1. Nothing to do.");
  process.exit(1);
}

const total = await prisma.product.count({ where: { titleEn: null, title: { not: "" } } });
console.log(`products without an English title: ${total}`);
if (!total) process.exit(0);

const take = Math.min(total, Number.isFinite(LIMIT) ? LIMIT : total);
const products = await prisma.product.findMany({
  where: { titleEn: null, title: { not: "" } },
  select: { erpNumber: true, title: true, titleLanguage: true, listings: { select: { countryCode: true } } },
  orderBy: { lastSeen: "desc" },
  take,
});

// legacy rows: resolve the source language from the storefronts (majority
// vote); unresolved products are counted and skipped, never guessed
let unknownLang = 0;
for (const p of products) {
  if (p.titleLanguage) continue;
  const counts = new Map();
  for (const l of p.listings) {
    const lang = langForCountry(l.countryCode);
    if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (sorted.length && (sorted.length === 1 || sorted[0][1] !== sorted[1][1])) {
    p.titleLanguage = sorted[0][0];
    if (!DRY) {
      await prisma.product.update({ where: { erpNumber: p.erpNumber }, data: { titleLanguage: p.titleLanguage } }).catch(() => null);
    }
  } else {
    unknownLang++;
  }
}
if (unknownLang) console.log(`${unknownLang} products have an unknown source language — skipped.`);

const todo = products.filter((p) => p.titleLanguage);
let updated = 0, untranslated = 0;
const CHUNK = 40;
for (let i = 0; i < todo.length; i += CHUNK) {
  const chunk = todo.slice(i, i + CHUNK);
  const out = await translateMany(chunk.map((p) => ({ text: p.title, from: p.titleLanguage })));
  if (DRY) {
    chunk.forEach((p, k) => console.log(`  ${p.erpNumber}  ${p.title.slice(0, 60)}  ->  ${out[k] ?? "(failed)"}`));
    continue;
  }
  await prisma.$transaction(
    chunk.map((p, k) => {
      const en = out[k];
      if (!en) {
        untranslated++;
        return prisma.product.update({ where: { erpNumber: p.erpNumber }, data: {} });
      }
      return prisma.product.update({
        where: { erpNumber: p.erpNumber },
        data: { titleEn: en, titleEnOrigin: "auto", titleSourceHash: sourceHash(p.title) },
      });
    }),
  );
  updated += chunk.filter((_, k) => out[k]).length;
  console.log(`  ${Math.min(i + CHUNK, todo.length)}/${todo.length} processed`);
  await new Promise((r) => setTimeout(r, 500));
}

console.log(DRY ? `dry run done (${todo.length} products sampled)` : `done. updated=${updated} left untranslated=${untranslated + unknownLang}`);
await prisma.$disconnect();
process.exit(0);
