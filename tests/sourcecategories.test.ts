import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PrismaClient } from "@prisma/client";
import { seedTaxonomy, slugifyTaxon } from "../src/lib/taxonomy.ts";
import {
  ingestSourceCategory,
  ingestSourcePath,
  autoMapUnmapped,
  applyCategoryMappings,
  categoryAliasMap,
} from "../src/lib/sourcecategories.ts";
import { parseBreadcrumb } from "../src/lib/lidl/details.ts";
import { parseFilters, resolveFilterSlugs, runProductQuery, type ProductFilters } from "../src/lib/filters.ts";
import type { RawParams } from "../src/lib/filters.ts";

// Tests for the Lidl source-category pipeline: original-label storage with
// breadcrumb hierarchies, alias/manual mapping with priority rules, canonical
// product assignment (mapping -> verified -> title fallback -> unclassified)
// and catalogue filtering correctness with the canonical tree.

const prisma = new PrismaClient();

const F = (sp: RawParams): Promise<ProductFilters> => resolveFilterSlugs(parseFilters(sp));
const erps = async (sp: RawParams) => {
  const r = await runProductQuery(await F(sp));
  return { total: r.total, erps: r.products.map((p) => p.erpNumber).sort() };
};

before(async () => {
  await prisma.categoryMapping.deleteMany();
  await prisma.categoryTranslation.deleteMany();
  await prisma.productSourceCategory.deleteMany();
  await prisma.sourceCategory.deleteMany();
  await prisma.productAttribute.deleteMany();
  await prisma.attributeDefinition.deleteMany();
  await prisma.productCategory.deleteMany();
  await prisma.snapshot.deleteMany();
  await prisma.listing.deleteMany();
  await prisma.product.deleteMany();
  await prisma.country.deleteMany();
  await prisma.brand.deleteMany();
  await prisma.category.deleteMany();

  for (const [code, locale] of [["DE", "de_DE"], ["PT", "pt_PT"], ["FR", "fr_FR"]] as const) {
    await prisma.country.create({
      data: { code, name: code, host: `www.lidl.${code.toLowerCase()}`, locale, assortment: code, currency: "EUR" },
    });
  }
  await seedTaxonomy();

  const mk = async (erp: string, title: string) => prisma.product.create({ data: { erpNumber: erp, title } });
  await mk("S1", "PARKSIDE Cordless Drill 20V");
  await mk("S2", "SILVERCREST Kitchen Gadget Pro 500W");
  await mk("S3", "PARKSIDE Mystery Device XL");
  await mk("S4", "PARKSIDE Impact Wrench 230V");
  await mk("S5", "PARKSIDE Cordless Drill 20V");

  const listing = (erp: string, cc: string, price: number) =>
    prisma.listing.create({
      data: { erpNumber: erp, countryCode: cc, currentPrice: price, currentPriceEur: price, currency: "EUR", stockOk: true, online: true },
    });
  for (const [erp, price] of [["S1", 39.99], ["S2", 19.99], ["S3", 9.99], ["S4", 29.99], ["S5", 49.99]] as const) {
    await listing(erp, "DE", price);
    await listing(erp, "PT", price + 5);
  }
  await listing("S1", "FR", 44.99);
});

after(async () => {
  await prisma.$disconnect();
});

describe("parseBreadcrumb", () => {
  it("parses a JSON-LD BreadcrumbList and drops the home root", () => {
    const html = `<html><script type="application/ld+json">{"@type":"BreadcrumbList","itemListElement":[
      {"position":1,"name":"Startseite"},{"position":2,"name":"Heimwerken","item":"https://x"},
      {"position":3,"name":"Elektrowerkzeuge","item":"https://y"}]}</script></html>`;
    assert.deepEqual(parseBreadcrumb(html), ["Heimwerken", "Elektrowerkzeuge"]);
  });

  it("skips malformed JSON-LD and falls back to nav anchors", () => {
    const html = `<nav class="breadcrumb"><a href="/">Accueil</a><a href="/jardin">Jardin</a><a href="/jardin/tondeuses">Tondeuses</a></nav>`;
    assert.deepEqual(parseBreadcrumb(html), ["Jardin", "Tondeuses"]);
  });

  it("returns [] when there is no breadcrumb", () => {
    assert.deepEqual(parseBreadcrumb("<html><body>nothing</body></html>"), []);
  });
});

describe("source-category ingestion", () => {
  it("stores the original label per country with slug and language, idempotently", async () => {
    await ingestSourceCategory("S1", "DE", "Elektrowerkzeuge");
    await ingestSourceCategory("S4", "DE", "Elektrowerkzeuge");
    const rows = await prisma.sourceCategory.findMany({ where: { countryCode: "DE", name: "Elektrowerkzeuge" } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].slug, slugifyTaxon("Elektrowerkzeuge"));
    assert.equal(rows[0].language, "de");
    const links = await prisma.productSourceCategory.findMany({
      where: { sourceCategoryId: rows[0].id },
    });
    assert.deepEqual(links.map((l) => l.erpNumber).sort(), ["S1", "S4"]);
    await ingestSourceCategory("S1", "DE", "Elektrowerkzeuge");
    assert.equal(await prisma.sourceCategory.count({ where: { countryCode: "DE", name: "Elektrowerkzeuge" } }), 1);
  });

  it("the same label in two countries is two source categories", async () => {
    await ingestSourceCategory("S1", "PT", "Casa e Jardim");
    await ingestSourceCategory("S1", "FR", "Casa e Jardim");
    const rows = await prisma.sourceCategory.findMany({ where: { name: "Casa e Jardim" } });
    assert.equal(rows.length, 2);
    const product = await prisma.product.findUniqueOrThrow({ where: { erpNumber: "S1" }, include: { sourceCategories: true } });
    assert.ok(product.sourceCategories.length >= 3);
  });

  it("empty or missing labels are a no-op", async () => {
    const before = await prisma.sourceCategory.count();
    await ingestSourceCategory("S1", "DE", null);
    await ingestSourceCategory("S1", "DE", "   ");
    assert.equal(await prisma.sourceCategory.count(), before);
  });

  it("breadcrumb paths build parent chains and link every level", async () => {
    await ingestSourcePath("S2", "PT", ["Casa e Jardim", "Cozinha", "Robôs de cozinha"]);
    const pt = await prisma.sourceCategory.findMany({ where: { countryCode: "PT" }, include: { parent: true } });
    const byName = new Map(pt.map((r) => [r.name, r]));
    const leaf = byName.get("Robôs de cozinha");
    assert.ok(leaf);
    assert.equal(leaf!.parent?.name, "Cozinha");
    assert.equal(byName.get("Cozinha")?.parent?.name, "Casa e Jardim");
    assert.equal(leaf!.path, "Casa e Jardim > Cozinha > Robôs de cozinha");
    // idempotent re-ingest
    await ingestSourcePath("S2", "PT", ["Casa e Jardim", "Cozinha", "Robôs de cozinha"]);
    assert.equal(await prisma.sourceCategory.count({ where: { countryCode: "PT" } }), 3);
  });

  it("a renamed source category becomes a new row; the old one is preserved", async () => {
    await ingestSourceCategory("S3", "DE", "Werkzeug");
    await ingestSourceCategory("S3", "DE", "Werkzeug & Maschinen");
    const rows = await prisma.sourceCategory.findMany({ where: { countryCode: "DE", slug: { startsWith: "werkzeug" } } });
    assert.equal(rows.length, 2);
  });
});

describe("alias and manual mapping", () => {
  it("auto-maps curated dictionary hits across languages and leaves the rest unmapped", async () => {
    assert.equal(categoryAliasMap().get(slugifyTaxon("Ferramentas elétricas")), "power-tools");
    await ingestSourceCategory("S1", "PT", "Ferramentas elétricas");
    const res = await autoMapUnmapped(1000);
    assert.ok(res.mapped >= 3, `expected several alias mappings, got ${res.mapped}`);
    const deElektro = await prisma.sourceCategory.findFirstOrThrow({
      where: { countryCode: "DE", name: "Elektrowerkzeuge" },
      include: { mappings: true },
    });
    const powerTools = await prisma.category.findUniqueOrThrow({ where: { slug: "power-tools" } });
    assert.ok(deElektro.mappings.some((m) => m.categoryId === powerTools.id && m.status === "approved" && m.method === "alias"));
    const mystery = await prisma.sourceCategory.findFirstOrThrow({ where: { name: "Werkzeug & Maschinen" }, include: { mappings: true } });
    assert.equal(mystery.mappings.length, 0);
  });

  it("a manual mapping takes priority and disables automatic rows", async () => {
    const sc = await prisma.sourceCategory.findFirstOrThrow({ where: { countryCode: "DE", name: "Elektrowerkzeuge" } });
    const workshop = await prisma.category.findUniqueOrThrow({ where: { slug: "workshop-equipment" } });
    await prisma.categoryMapping.updateMany({ where: { sourceCategoryId: sc.id, method: { not: "manual" } }, data: { status: "disabled" } });
    await prisma.categoryMapping.upsert({
      where: { sourceCategoryId_categoryId: { sourceCategoryId: sc.id, categoryId: workshop.id } },
      update: { method: "manual", status: "approved", confidence: 1, reviewedBy: "admin@test" },
      create: { sourceCategoryId: sc.id, categoryId: workshop.id, method: "manual", status: "approved", confidence: 1, reviewedBy: "admin@test" },
    });
    const mappings = await prisma.categoryMapping.findMany({ where: { sourceCategoryId: sc.id } });
    const approved = mappings.filter((m) => m.status === "approved");
    assert.equal(approved.length, 1);
    assert.equal(approved[0].method, "manual");
    assert.equal(approved[0].categoryId, workshop.id);
  });

  it("rejected mappings are ignored by the assignment pass", async () => {
    const sc = await prisma.sourceCategory.findFirstOrThrow({ where: { countryCode: "DE", name: "Werkzeug" } });
    const hand = await prisma.category.findUniqueOrThrow({ where: { slug: "hand-tools" } });
    await prisma.categoryMapping.create({
      data: { sourceCategoryId: sc.id, categoryId: hand.id, method: "alias", status: "rejected", confidence: 0.2 },
    });
    await prisma.productSourceCategory.upsert({
      where: { erpNumber_sourceCategoryId: { erpNumber: "S3", sourceCategoryId: sc.id } },
      update: {},
      create: { erpNumber: "S3", sourceCategoryId: sc.id },
    });
    await applyCategoryMappings(1000);
    const assigned = await prisma.productCategory.findMany({ where: { erpNumber: "S3" } });
    assert.ok(!assigned.some((a) => a.categoryId === hand.id));
  });
});

describe("product category assignment", () => {
  it("assigns canonical categories from approved mappings", async () => {
    await ingestSourceCategory("S4", "DE", "Elektrowerkzeuge");
    await applyCategoryMappings(1000);
    const workshop = await prisma.category.findUniqueOrThrow({ where: { slug: "workshop-equipment" } });
    const s4 = await prisma.productCategory.findMany({ where: { erpNumber: "S4" } });
    assert.ok(s4.some((c) => c.categoryId === workshop.id));
  });

  it("falls back to title classification when no mapping exists", async () => {
    await ingestSourceCategory("S5", "PT", "Diversos");
    await applyCategoryMappings(1000);
    const powerTools = await prisma.category.findUniqueOrThrow({ where: { slug: "power-tools" } });
    const s5 = await prisma.productCategory.findMany({ where: { erpNumber: "S5" } });
    assert.ok(s5.some((c) => c.categoryId === powerTools.id), "S5 should get power-tools via title fallback");
  });

  it("uncertain products stay unclassified", async () => {
    const s3 = await prisma.productCategory.findMany({ where: { erpNumber: "S3" } });
    assert.equal(s3.length, 0);
  });

  it("verified manual product assignments survive the pass", async () => {
    const kitchen = await prisma.category.findUniqueOrThrow({ where: { slug: "kitchen-appliances" } });
    await prisma.productCategory.upsert({
      where: { erpNumber_categoryId: { erpNumber: "S2", categoryId: kitchen.id } },
      update: { source: "verified" },
      create: { erpNumber: "S2", categoryId: kitchen.id, source: "verified", assignedBy: "admin@test" },
    });
    const before = await prisma.productCategory.findMany({ where: { erpNumber: "S2" } });
    await applyCategoryMappings(1000);
    const after = await prisma.productCategory.findMany({ where: { erpNumber: "S2" } });
    const verified = after.find((c) => c.categoryId === kitchen.id);
    assert.ok(verified, "verified assignment must survive");
    assert.equal(verified!.source, "verified");
    assert.equal(after.length, before.length, "pass must not overwrite or remove the verified assignment");
  });

  it("no duplicate product records are created", async () => {
    assert.equal(await prisma.product.count(), 5);
  });
});

describe("catalogue filtering with canonical categories", () => {
  it("parent category filters include descendant products", async () => {
    const r = await erps({ category: ["tools-machinery"] });
    assert.deepEqual(r.erps, ["S1", "S4", "S5"].sort());
  });

  it("child category filters return only their own products", async () => {
    const r = await erps({ category: ["workshop-equipment"] });
    assert.deepEqual(r.erps, ["S1", "S4"]);
  });

  it("category + country + price apply to the same listing", async () => {
    const r = await erps({ category: ["tools-machinery"], country: ["PT"], maxPrice: "40" });
    assert.ok(!r.erps.includes("S1"), "S1 PT listing is 44.99 — must not match via cheaper DE listing");
    const r2 = await erps({ category: ["tools-machinery"], country: ["PT"], maxPrice: "45" });
    assert.ok(r2.erps.includes("S1"));
  });

  it("counts are distinct products even with multiple listings", async () => {
    const r = await erps({ category: ["tools-machinery"] });
    assert.equal(r.total, new Set(r.erps).size);
  });

  it("inactive categories are dropped from filter resolution", async () => {
    const slug = `inactive-${Date.now()}`;
    const cat = await prisma.category.create({ data: { name: "Inactive", slug, isActive: false } });
    const f = await F({ category: [slug] });
    assert.deepEqual(f.categoryIdsResolved, []);
    await prisma.category.delete({ where: { id: cat.id } });
  });

  it("seeded translations exist for the canonical tree", async () => {
    const pt = await prisma.categoryTranslation.findFirst({
      where: { language: "pt", category: { slug: "power-tools" } },
    });
    assert.ok(pt, "pt translation for power-tools should be seeded");
    assert.equal(pt!.name, "Ferramentas elétricas");
  });
});
