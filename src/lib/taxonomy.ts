import { prisma } from "./db.ts";
import { detectBrandSlug } from "./lidl/catalog.ts";

// Canonical brand taxonomy: top-level brands and sub-brands. This is the
// initial seed list, not a limit — admins can add/edit brands and sub-brands
// from the admin Catalog tab without code changes.
export const BRAND_SEED: { name: string; slug: string; parent?: string; description?: string }[] = [
  { name: "Parkside", slug: "parkside" },
  { name: "Parkside Performance", slug: "parkside-performance", parent: "parkside" },
  { name: "Silvercrest", slug: "silvercrest" },
  { name: "Silvercrest Personal Care", slug: "silvercrest-personal-care", parent: "silvercrest" },
  { name: "Silvercrest Kitchen Tools", slug: "silvercrest-kitchen-tools", parent: "silvercrest" },
  { name: "Esmara", slug: "esmara" },
  { name: "Esmara Men", slug: "esmara-men", parent: "esmara" },
  { name: "Esmara Lingerie", slug: "esmara-lingerie", parent: "esmara" },
  { name: "Crivit", slug: "crivit" },
  { name: "Crivit Performance", slug: "crivit-performance", parent: "crivit" },
  { name: "Crivit by Jette Sport", slug: "crivit-by-jette-sport", parent: "crivit" },
  { name: "Livergy", slug: "livery" },
  { name: "Cien", slug: "cien" },
  { name: "Cien Men", slug: "cien-men", parent: "cien" },
  { name: "Dentalux", slug: "dentalux" },
  { name: "Livarno", slug: "livarno" },
  { name: "Livarno Lux", slug: "livarno-lux", parent: "livarno" },
  { name: "Livarno Home", slug: "livarno-home", parent: "livarno" },
];

export type CategorySeed = { name: string; slug: string; children?: { name: string; slug: string }[] };

// Canonical category taxonomy — describes what a product is, never who sells
// it. Uncertain products stay unclassified for admin review.
export const CATEGORY_SEED: CategorySeed[] = [
  {
    name: "Tools and Machinery",
    slug: "tools-machinery",
    children: [
      { name: "Power Tools", slug: "power-tools" },
      { name: "Hand Tools", slug: "hand-tools" },
      { name: "Measuring Equipment", slug: "measuring-equipment" },
      { name: "Tool Accessories", slug: "tool-accessories" },
      { name: "Workshop Equipment", slug: "workshop-equipment" },
    ],
  },
  {
    name: "Batteries and Chargers",
    slug: "batteries-chargers",
    children: [
      { name: "Batteries", slug: "batteries" },
      { name: "Chargers", slug: "chargers" },
      { name: "Battery Accessories", slug: "battery-accessories" },
    ],
  },
  {
    name: "Garden and Outdoor",
    slug: "garden-outdoor",
    children: [
      { name: "Lawn Care", slug: "lawn-care" },
      { name: "Garden Machinery", slug: "garden-machinery" },
      { name: "Irrigation", slug: "irrigation" },
      { name: "Garden Furniture", slug: "garden-furniture" },
      { name: "Outdoor Accessories", slug: "outdoor-accessories" },
    ],
  },
  {
    name: "Clothing and Footwear",
    slug: "clothing-footwear",
    children: [
      { name: "Men's Clothing", slug: "mens-clothing" },
      { name: "Women's Clothing", slug: "womens-clothing" },
      { name: "Workwear", slug: "workwear" },
      { name: "Footwear", slug: "footwear" },
      { name: "Sportswear", slug: "sportswear" },
    ],
  },
  {
    name: "Kitchen",
    slug: "kitchen",
    children: [
      { name: "Kitchen Appliances", slug: "kitchen-appliances" },
      { name: "Kitchen Accessories", slug: "kitchen-accessories" },
      { name: "Cookware", slug: "cookware" },
      { name: "Food Preparation", slug: "food-preparation" },
    ],
  },
  {
    name: "Home",
    slug: "home",
    children: [
      { name: "Furniture", slug: "furniture" },
      { name: "Storage", slug: "storage" },
      { name: "Decoration", slug: "decoration" },
      { name: "Household Accessories", slug: "household-accessories" },
    ],
  },
  {
    name: "Personal Care",
    slug: "personal-care",
    children: [
      { name: "Hair Care", slug: "hair-care" },
      { name: "Oral Care", slug: "oral-care" },
      { name: "Grooming", slug: "grooming" },
      { name: "Health and Beauty Accessories", slug: "health-beauty-accessories" },
    ],
  },
  {
    name: "Lighting and Electrical",
    slug: "lighting-electrical",
    children: [
      { name: "Indoor Lighting", slug: "indoor-lighting" },
      { name: "Outdoor Lighting", slug: "outdoor-lighting" },
      { name: "Electrical Accessories", slug: "electrical-accessories" },
    ],
  },
  {
    name: "Cleaning and Household",
    slug: "cleaning-household",
    children: [
      { name: "Cleaning Equipment", slug: "cleaning-equipment" },
      { name: "Cleaning Accessories", slug: "cleaning-accessories" },
      { name: "Household Consumables", slug: "household-consumables" },
    ],
  },
  {
    name: "Automotive",
    slug: "automotive",
    children: [
      { name: "Automotive Accessories", slug: "automotive-accessories" },
      { name: "Vehicle Maintenance", slug: "vehicle-maintenance" },
    ],
  },
  {
    name: "Sports and Fitness",
    slug: "sports-fitness",
    children: [
      { name: "Fitness Equipment", slug: "fitness-equipment" },
      { name: "Outdoor Sports", slug: "outdoor-sports" },
      { name: "Cycling", slug: "cycling" },
      { name: "Camping", slug: "camping" },
    ],
  },
  {
    name: "Pet Products",
    slug: "pet-products",
    children: [
      { name: "Pet Accessories", slug: "pet-accessories" },
      { name: "Pet Care", slug: "pet-care" },
    ],
  },
];

export function slugifyTaxon(raw: string): string {
  return raw
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Idempotent: creates missing brands/categories, never renames or deletes.
export async function seedTaxonomy(): Promise<{ brands: number; categories: number }> {
  let brands = 0;
  const brandIds = new Map<string, number>();
  for (const b of BRAND_SEED) {
    const row = await prisma.brand.upsert({
      where: { slug: b.slug },
      update: {},
      create: { name: b.name, slug: b.slug, description: b.description },
    });
    brandIds.set(b.slug, row.id);
    brands++;
  }
  for (const b of BRAND_SEED) {
    if (b.parent) {
      const parentId = brandIds.get(b.parent);
      const row = await prisma.brand.update({ where: { slug: b.slug }, data: { parentId } });
      brandIds.set(b.slug, row.id);
    }
  }

  let categories = 0;
  const catIds = new Map<string, number>();
  let order = 0;
  for (const c of CATEGORY_SEED) {
    const row = await prisma.category.upsert({
      where: { slug: c.slug },
      update: {},
      create: { name: c.name, slug: c.slug, displayOrder: order++ },
    });
    catIds.set(c.slug, row.id);
    categories++;
    for (const sub of c.children ?? []) {
      const subRow = await prisma.category.upsert({
        where: { slug: sub.slug },
        update: {},
        create: { name: sub.name, slug: sub.slug, parentId: row.id, displayOrder: order++ },
      });
      catIds.set(sub.slug, subRow.id);
      categories++;
    }
  }
  for (const a of ATTRIBUTE_SEED) {
    await prisma.attributeDefinition.upsert({
      where: { slug: a.slug },
      update: {},
      create: { name: a.name, slug: a.slug, dataType: a.dataType, unit: a.unit ?? null, filterable: true },
    });
  }
  return { brands, categories };
}

// All descendant brand ids of the given ids (including the ids themselves).
export async function brandScope(ids: number[]): Promise<number[]> {
  const all = await prisma.brand.findMany({ select: { id: true, parentId: true } });
  const childrenOf = new Map<number, number[]>();
  for (const b of all) if (b.parentId != null) childrenOf.set(b.parentId, [...(childrenOf.get(b.parentId) ?? []), b.id]);
  const out = new Set<number>();
  const walk = (id: number) => {
    if (out.has(id)) return;
    out.add(id);
    for (const c of childrenOf.get(id) ?? []) walk(c);
  };
  for (const id of ids) walk(id);
  return [...out];
}

// All descendant category ids of the given ids (including the ids themselves).
export async function categoryScope(ids: number[]): Promise<number[]> {
  const all = await prisma.category.findMany({ select: { id: true, parentId: true } });
  const childrenOf = new Map<number, number[]>();
  for (const c of all) if (c.parentId != null) childrenOf.set(c.parentId, [...(childrenOf.get(c.parentId) ?? []), c.id]);
  const out = new Set<number>();
  const walk = (id: number) => {
    if (out.has(id)) return;
    out.add(id);
    for (const ch of childrenOf.get(id) ?? []) walk(ch);
  };
  for (const id of ids) walk(id);
  return [...out];
}

// Link products to canonical brands. Detection uses the crawler brand label
// AND the title (a "PARKSIDE PERFORMANCE …" title means the sub-brand even
// when the label is just PARKSIDE or missing). Idempotent; upgrades within a
// family only (never downgrades a sub-brand to its base), and unknown labels
// stay for the admin review queue.
export async function linkProductBrands(): Promise<{ linked: number; upgraded: number; unrecognised: string[] }> {
  const brands = await prisma.brand.findMany({ select: { id: true, slug: true } });
  const bySlug = new Map(brands.map((b) => [b.slug, b.id]));
  const known = new Set(bySlug.keys());
  const unrecognised = new Map<string, number>();
  let linked = 0;
  let upgraded = 0;
  let cursor = "";

  for (;;) {
    const rows = await prisma.product.findMany({
      where: { removed: false, erpNumber: { gt: cursor } },
      select: { erpNumber: true, brandName: true, brandSlug: true, brandId: true, title: true },
      orderBy: { erpNumber: "asc" },
      take: 500,
    });
    if (!rows.length) break;
    cursor = rows[rows.length - 1].erpNumber;
    for (const p of rows) {
      const currentSlug = p.brandSlug;
      const detected = detectBrandSlug(p.brandName, p.title);
      // target slug: detected when the current label is unknown, or when the
      // title reveals a more specific sub-brand of the same family
      let target: string | undefined;
      if (currentSlug && known.has(currentSlug)) {
        target =
          detected && detected.split("-")[0] === currentSlug.split("-")[0] && detected.split("-").length > currentSlug.split("-").length
            ? detected
            : currentSlug;
      } else {
        target = detected;
      }
      if (!target) {
        if (currentSlug) unrecognised.set(currentSlug, (unrecognised.get(currentSlug) ?? 0) + 1);
        continue;
      }
      if (target !== currentSlug) {
        await prisma.product.update({
          where: { erpNumber: p.erpNumber },
          data: { brandSlug: target, brandId: bySlug.get(target) ?? p.brandId },
        });
        if (currentSlug && known.has(currentSlug)) upgraded++;
        else linked++;
      } else if (p.brandId == null && bySlug.has(target)) {
        await prisma.product.update({ where: { erpNumber: p.erpNumber }, data: { brandId: bySlug.get(target)! } });
        linked++;
      }
    }
  }
  return { linked, upgraded, unrecognised: [...unrecognised.entries()].map(([slug, n]) => `${slug} (${n})`) };
}

// Filterable technical attribute definitions seeded alongside the taxonomy.
// Global (categoryId null) so they stay usable while category assignment is
// still sparse; admins can re-scope or add category-specific ones at runtime.
export const ATTRIBUTE_SEED: { name: string; slug: string; dataType: AttributeDataType; unit?: string }[] = [
  { name: "Power source", slug: "power-source", dataType: "text" },
  { name: "Voltage", slug: "voltage", dataType: "number", unit: "V" },
  { name: "Power", slug: "power", dataType: "number", unit: "W" },
  { name: "Battery platform", slug: "battery-platform", dataType: "text" },
  { name: "Motor type", slug: "motor-type", dataType: "text" },
  { name: "Battery capacity", slug: "battery-capacity", dataType: "number", unit: "Ah" },
  { name: "Torque", slug: "torque", dataType: "number", unit: "Nm" },
  { name: "Speed", slug: "speed", dataType: "number", unit: "rpm" },
  { name: "Disc diameter", slug: "disc-diameter", dataType: "number", unit: "mm" },
  { name: "Cutting diameter", slug: "cutting-diameter", dataType: "number", unit: "mm" },
];

export const ATTRIBUTE_DATA_TYPES = ["text", "number", "boolean"] as const;
export type AttributeDataType = (typeof ATTRIBUTE_DATA_TYPES)[number];

export function isAttributeDataType(v: string): v is AttributeDataType {
  return (ATTRIBUTE_DATA_TYPES as readonly string[]).includes(v);
}
