"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { guardAdmin } from "@/lib/admin";
import { recordAudit } from "@/lib/audit";
import { seedTaxonomy, slugifyTaxon, linkProductBrands, isAttributeDataType } from "@/lib/taxonomy";
import { backfillListingEur } from "@/lib/eur";
import { setFlash } from "./flash";

const guard = () => guardAdmin("quality");

function fail(e: unknown): never {
  const message = e instanceof Error ? e.message : String(e);
  setFlash(message.slice(0, 300), false);
  return undefined as never;
}

function str(v: FormDataEntryValue | null, max = 200): string {
  return String(v ?? "").trim().slice(0, max);
}

function audit(actor: string, action: string, target: string) {
  void recordAudit({ actor, action, target, outcome: "ok" }).catch(() => {});
}

export async function adminSeedTaxonomy() {
  try {
    const admin = await guard();
    const res = await seedTaxonomy();
    setFlash(`Taxonomy ensured: ${res.brands} brands, ${res.categories} categories (existing rows untouched).`);
    audit(admin.email, "taxonomy.seed", `${res.brands} brands, ${res.categories} categories`);
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}

export async function adminLinkBrands() {
  try {
    const admin = await guard();
    const res = await linkProductBrands();
    setFlash(
      `Linked ${res.linked} products to canonical brands.` +
        (res.unrecognised.length ? ` Unrecognised labels left for review: ${res.unrecognised.slice(0, 8).join(", ")}.` : ""),
      res.unrecognised.length === 0,
    );
    audit(admin.email, "taxonomy.linkBrands", `linked=${res.linked}`);
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}

export async function adminBackfillEur() {
  try {
    const admin = await guard();
    const res = await backfillListingEur(500);
    setFlash(
      `EUR backfill batch: ${res.updated} listings updated, ${res.unconvertible} unconvertible (missing fx rate), ${res.missingPrice} without a price.` +
        (res.updated > 0 ? " Run again until 0 updated." : " Nothing left to convert."),
      res.unconvertible === 0,
    );
    audit(admin.email, "prices.backfillEur", `updated=${res.updated}`);
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}

export async function adminSaveBrand(formData: FormData) {
  try {
    const admin = await guard();
    const id = Number(formData.get("id") || 0);
    const name = str(formData.get("name"), 80);
    if (!name) throw new Error("Brand name is required");
    const parentRaw = str(formData.get("parent"), 40);
    let parentId: number | null = null;
    if (parentRaw) {
      parentId = Number(parentRaw);
      if (!Number.isInteger(parentId)) throw new Error("Invalid parent brand");
      if (id && parentId === id) throw new Error("A brand cannot be its own parent");
    }
    if (id) {
      await prisma.brand.update({ where: { id }, data: { name, parentId } });
      setFlash(`Brand #${id} updated.`);
      audit(admin.email, "taxonomy.brand.update", `id=${id} name=${name}`);
    } else {
      const slug = slugifyTaxon(str(formData.get("slug"), 80) || name);
      const existing = await prisma.brand.findUnique({ where: { slug } });
      if (existing) throw new Error(`Brand slug "${slug}" already exists`);
      await prisma.brand.create({ data: { name, slug, parentId } });
      setFlash(`Brand "${name}" created.`);
      audit(admin.email, "taxonomy.brand.create", `slug=${slug}`);
    }
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}

export async function adminMergeBrand(formData: FormData) {
  try {
    const admin = await guard();
    const fromId = Number(formData.get("fromId") || 0);
    const toId = Number(formData.get("toId") || 0);
    if (!fromId || !toId || fromId === toId) throw new Error("Pick two different brands");
    const [from, to] = await Promise.all([prisma.brand.findUnique({ where: { id: fromId } }), prisma.brand.findUnique({ where: { id: toId } })]);
    if (!from || !to) throw new Error("Unknown brand");
    const moved = await prisma.product.updateMany({ where: { brandId: from.id }, data: { brandId: to.id } });
    await prisma.brand.update({ where: { id: to.id }, data: { parentId: from.parentId } });
    await prisma.brand.delete({ where: { id: from.id } });
    setFlash(`Merged "${from.name}" into "${to.name}" — ${moved.count} products moved.`);
    audit(admin.email, "taxonomy.brand.merge", `${from.slug} -> ${to.slug} products=${moved.count}`);
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}

export async function adminAssignBrand(formData: FormData) {
  try {
    const admin = await guard();
    const erp = str(formData.get("erp"), 40);
    const brandId = Number(formData.get("brandId") || 0);
    const p = await prisma.product.findUnique({ where: { erpNumber: erp } });
    if (!p) throw new Error("Unknown product");
    const brand = brandId ? await prisma.brand.findUnique({ where: { id: brandId } }) : null;
    if (brandId && !brand) throw new Error("Unknown brand");
    await prisma.product.update({ where: { erpNumber: erp }, data: { brandId: brandId || null } });
    setFlash(brand ? `${erp} assigned to ${brand.name}.` : `${erp} unassigned from brands.`);
    audit(admin.email, "taxonomy.brand.assign", `${erp} -> ${brand?.slug ?? "none"}`);
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}

export async function adminSaveCategory(formData: FormData) {
  try {
    const admin = await guard();
    const id = Number(formData.get("id") || 0);
    const name = str(formData.get("name"), 80);
    if (!name) throw new Error("Category name is required");
    const parentRaw = str(formData.get("parent"), 40);
    let parentId: number | null = null;
    if (parentRaw) {
      parentId = Number(parentRaw);
      if (!Number.isInteger(parentId)) throw new Error("Invalid parent category");
      if (id && parentId === id) throw new Error("A category cannot be its own parent");
    }
    const displayOrder = Number(formData.get("displayOrder") || 0) || 0;
    if (id) {
      await prisma.category.update({ where: { id }, data: { name, parentId, displayOrder } });
      setFlash(`Category #${id} updated.`);
      audit(admin.email, "taxonomy.category.update", `id=${id} name=${name}`);
    } else {
      const slug = slugifyTaxon(str(formData.get("slug"), 80) || name);
      const existing = await prisma.category.findUnique({ where: { slug } });
      if (existing) throw new Error(`Category slug "${slug}" already exists`);
      await prisma.category.create({ data: { name, slug, parentId, displayOrder } });
      setFlash(`Category "${name}" created.`);
      audit(admin.email, "taxonomy.category.create", `slug=${slug}`);
    }
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}

export async function adminAssignCategory(formData: FormData) {
  try {
    const admin = await guard();
    const erp = str(formData.get("erp"), 40);
    const categoryId = Number(formData.get("categoryId") || 0);
    const p = await prisma.product.findUnique({ where: { erpNumber: erp } });
    if (!p) throw new Error("Unknown product");
    const category = await prisma.category.findUnique({ where: { id: categoryId } });
    if (!category) throw new Error("Unknown category");
    await prisma.productCategory.upsert({
      where: { erpNumber_categoryId: { erpNumber: erp, categoryId } },
      update: {},
      create: { erpNumber: erp, categoryId, assignedBy: `admin:${admin.email}` },
    });
    setFlash(`${erp} assigned to ${category.name}.`);
    audit(admin.email, "taxonomy.category.assign", `${erp} -> ${category.slug}`);
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}

export async function adminUnassignCategory(formData: FormData) {
  try {
    const admin = await guard();
    const erp = str(formData.get("erp"), 40);
    const categoryId = Number(formData.get("categoryId") || 0);
    await prisma.productCategory.deleteMany({ where: { erpNumber: erp, categoryId } });
    setFlash(`Category #${categoryId} removed from ${erp}.`);
    audit(admin.email, "taxonomy.category.unassign", `${erp} -/-> ${categoryId}`);
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}

export async function adminSaveAttribute(formData: FormData) {
  try {
    const admin = await guard();
    const id = Number(formData.get("id") || 0);
    const name = str(formData.get("name"), 80);
    if (!name) throw new Error("Attribute name is required");
    const dataType = str(formData.get("dataType"), 20);
    if (!isAttributeDataType(dataType)) throw new Error("Data type must be text, number or boolean");
    const unit = str(formData.get("unit"), 20) || null;
    const parentRaw = str(formData.get("category"), 40);
    const categoryId = parentRaw ? Number(parentRaw) : null;
    if (categoryId != null && !Number.isInteger(categoryId)) throw new Error("Invalid category");
    const filterable = formData.get("filterable") === "on";
    const displayOrder = Number(formData.get("displayOrder") || 0) || 0;
    if (id) {
      await prisma.attributeDefinition.update({ where: { id }, data: { name, dataType, unit, categoryId, filterable, displayOrder } });
      setFlash(`Attribute #${id} updated.`);
      audit(admin.email, "taxonomy.attribute.update", `id=${id} name=${name}`);
    } else {
      const slug = slugifyTaxon(str(formData.get("slug"), 80) || name);
      const existing = await prisma.attributeDefinition.findUnique({ where: { slug } });
      if (existing) throw new Error(`Attribute slug "${slug}" already exists`);
      await prisma.attributeDefinition.create({ data: { name, slug, dataType, unit, categoryId, filterable, displayOrder } });
      setFlash(`Attribute "${name}" created.`);
      audit(admin.email, "taxonomy.attribute.create", `slug=${slug}`);
    }
    revalidatePath("/admin");
    revalidatePath("/products");
  } catch (e) {
    fail(e);
  }
}
