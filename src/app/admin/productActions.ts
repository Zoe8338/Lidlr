"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { guardAdmin } from "@/lib/admin";
import { recordAudit } from "@/lib/audit";
import { startAdminJob } from "@/lib/jobs";
import { translateMany, translationEnabled, invalidateTranslations } from "@/lib/translate";
import { sourceHash } from "@/lib/langs";
import { setFlash } from "./flash";

function guard() {
  return guardAdmin("products");
}

function clip(v: FormDataEntryValue | null, max = 4000): string | null {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
}

export async function adminSaveProduct(formData: FormData) {
  await guard();
  const erp = String(formData.get("erp") || "").trim();
  const p = await prisma.product.findUnique({ where: { erpNumber: erp } });
  if (!p) throw new Error("Unknown product");

  const title = clip(formData.get("title"), 300) ?? p.title;
  const titleEn = clip(formData.get("titleEn"), 300);
  const description = clip(formData.get("description"));
  const descriptionEn = clip(formData.get("descriptionEn"));
  const specs = formData.has("specs") ? clip(formData.get("specs")) : p.specs;
  const specsEn = formData.has("specsEn") ? clip(formData.get("specsEn")) : p.specsEn;

  await prisma.product.update({
    where: { erpNumber: erp },
    data: {
      title,
      // an administrator-entered English value is "manual": automatic
      // translation never overwrites it. Clearing it resets the origin so the
      // background pass can fill it again.
      ...(titleEn
        ? { titleEn, titleEnOrigin: titleEn === p.titleEn ? p.titleEnOrigin : "manual" }
        : { titleEn: null, titleEnOrigin: null }),
      ...(title !== p.title ? { titleSourceHash: sourceHash(title) } : {}),
      brandName: clip(formData.get("brandName"), 100),
      ...(description != null ? { description, descriptionSourceHash: description === p.description ? p.descriptionSourceHash : sourceHash(description) } : {}),
      ...(descriptionEn
        ? { descriptionEn, descriptionEnOrigin: descriptionEn === p.descriptionEn ? p.descriptionEnOrigin : "manual" }
        : { descriptionEn: null, descriptionEnOrigin: null }),
      // specs are managed by the dedicated info-table editor; keep the stored
      // value when the raw fields aren't part of the submitted form
      ...(specs !== p.specs && specs ? { specs, specsSourceHash: sourceHash(specs) } : {}),
      ...(specsEn
        ? { specsEn, specsEnOrigin: specsEn === p.specsEn ? p.specsEnOrigin : "manual" }
        : formData.has("specsEn")
          ? { specsEn: null, specsEnOrigin: null }
          : {}),
      removed: formData.get("removed") === "on",
    },
  });
  setFlash(`Saved ${erp}. English fields you entered are protected from automatic overwriting.`);
  revalidatePath("/admin");
  revalidatePath(`/products/${erp}`);
}

// "Force re-translate now" runs as a durable background job: the server
// action only validates and queues it. Unless the administrator ticks
// "replace manual translations", manually edited English values are kept.
export async function adminRetranslateProduct(formData: FormData) {
  const admin = await guard();
  const erp = String(formData.get("erp") || "").trim();
  const p = await prisma.product.findUnique({ where: { erpNumber: erp } });
  if (!p) throw new Error("Unknown product");
  if (!translationEnabled()) {
    setFlash("Translation is disabled (set AUTO_TRANSLATE=1 and/or TRANSLATION_SERVICE_URL).", false);
    revalidatePath("/admin");
    return;
  }
  const replaceManual = formData.get("replaceManual") === "on";
  const started = await startAdminJob({
    name: `re-translate ${erp}`,
    type: "retranslate-product",
    scope: erp,
    requestedBy: admin.email,
    fn: async (job) => {
      const prod = await prisma.product.findUnique({ where: { erpNumber: erp } });
      if (!prod) return "product no longer exists";
      const parts: string[] = [];
      const sourceTexts: string[] = [];

      const keepTitle = prod.titleEnOrigin === "manual" && !replaceManual;
      const keepDesc = prod.descriptionEnOrigin === "manual" && !replaceManual;
      const keepSpecs = prod.specsEnOrigin === "manual" && !replaceManual;
      if (keepTitle) parts.push("title kept (manual edit)");
      if (keepDesc) parts.push("description kept (manual edit)");
      if (keepSpecs) parts.push("specs kept (manual edit)");

      const jobs: { label: string; from: string | null; text: string | null; current: string | null; field: string; maxLen: number }[] = [
        { label: "title", from: prod.titleLanguage, text: prod.title, current: keepTitle ? prod.titleEn : null, field: "titleEn", maxLen: 300 },
        { label: "description", from: prod.descriptionLanguage, text: prod.description, current: keepDesc ? prod.descriptionEn : null, field: "descriptionEn", maxLen: 1500 },
      ];
      for (const j of jobs) {
        job.progress(`${j.label}: …`);
        if (!j.text || !j.from) {
          if (j.text) parts.push(`${j.label} ✗ (unknown source language)`);
          continue;
        }
        if (j.current) {
          parts.push(`${j.label} kept (manual edit)`);
          continue;
        }
        sourceTexts.push(j.text);
        await invalidateTranslations([j.text], j.from);
        const [en] = await translateMany([{ text: j.text, from: j.from }]);
        if (en) {
          const data: Record<string, string> = { [j.field]: en.slice(0, j.maxLen) };
          const originField = `${j.field === "titleEn" ? "title" : "description"}EnOrigin`;
          data[originField] = "auto";
          const hashField = `${j.field === "titleEn" ? "title" : "description"}SourceHash`;
          data[hashField] = sourceHash(j.text);
          await prisma.product.update({ where: { erpNumber: erp }, data }).catch(() => null);
          parts.push(`${j.label} ✓`);
        } else {
          parts.push(`${j.label} ✗ (service failed — will retry on the next pass)`);
        }
      }

      // specs: structured JSON pairs only, numbers/units untouched — same as
      // the central pass; the re-translation here re-uses translateEverything
      // semantics via a direct per-pair call
      if (prod.specs && prod.specsLanguage && !keepSpecs) {
        job.progress("specs: …");
        await invalidateTranslations([prod.specs], prod.specsLanguage);
        const { retranslateSpecsForProduct } = await import("@/lib/specsTranslate");
        const ok = await retranslateSpecsForProduct(prod.erpNumber, prod.specs, prod.specsLanguage);
        parts.push(ok ? "specs ✓" : "specs ✗ (service failed — will retry on the next pass)");
      }

      const result = `Re-translation of ${erp}: ${parts.join(", ")}`;
      job.progress(result);
      revalidatePath("/admin");
      revalidatePath(`/products/${erp}`);
      return result;
    },
  });
  if (!started) {
    setFlash("All background job slots are busy — try again in a moment.", false);
  } else {
    setFlash(`Re-translation of ${erp} started as a background job${replaceManual ? " (manual translations will be replaced)" : ""}. Watch progress in the Jobs tab.`);
  }
  revalidatePath("/admin");
  revalidatePath(`/products/${erp}`);
}

export async function adminResetTranslations(formData: FormData) {
  await guard();
  const erp = String(formData.get("erp") || "").trim();
  const p = await prisma.product.findUnique({ where: { erpNumber: erp } });
  if (!p) throw new Error("Unknown product");
  // drop the cached results for this product's source texts so the next pass
  // produces genuinely fresh translations rather than replaying the cache
  const texts: { text: string; from: string }[] = [];
  if (p.title && p.titleLanguage) texts.push({ text: p.title, from: p.titleLanguage });
  if (p.description && p.descriptionLanguage) texts.push({ text: p.description, from: p.descriptionLanguage });
  if (p.specs && p.specsLanguage) texts.push({ text: p.specs, from: p.specsLanguage });
  let invalidated = 0;
  if (texts.length) {
    const [t, d, s] = await Promise.all([
      invalidateTranslations(texts.filter((x) => x.from === p.titleLanguage).map((x) => x.text), p.titleLanguage!),
      invalidateTranslations(texts.filter((x) => x.from === p.descriptionLanguage).map((x) => x.text), p.descriptionLanguage!),
      invalidateTranslations(texts.filter((x) => x.from === p.specsLanguage).map((x) => x.text), p.specsLanguage!),
    ]);
    invalidated = t + d + s;
  }
  await prisma.product.update({
    where: { erpNumber: erp },
    data: { titleEn: null, titleEnOrigin: null, descriptionEn: null, descriptionEnOrigin: null, specsEn: null, specsEnOrigin: null },
  });
  setFlash(`Cleared stored translations for ${erp}${invalidated ? ` (${invalidated} cache entries removed)` : ""} — the translation pass will re-translate it.`);
  revalidatePath("/admin");
}

export async function adminDeleteProduct(formData: FormData) {
  const admin = await guard();
  const erp = String(formData.get("erp") || "").trim();
  const p = await prisma.product.findUnique({ where: { erpNumber: erp }, select: { erpNumber: true } });
  if (!p) throw new Error("Unknown product");
  // FK-safe order, same as scripts/prune.mjs — transactional so a failure
  // never leaves the product half-deleted
  const counts = await prisma.$transaction(async (tx) => {
    const snapshots = await tx.snapshot.deleteMany({ where: { listing: { erpNumber: erp } } });
    const listings = await tx.listing.deleteMany({ where: { erpNumber: erp } });
    const trackings = await tx.tracking.deleteMany({ where: { erpNumber: erp } });
    const notifications = await tx.notification.deleteMany({ where: { erpNumber: erp } });
    const manuals = await tx.manual.deleteMany({ where: { erpNumber: erp } });
    await tx.product.delete({ where: { erpNumber: erp } });
    return { snapshots: snapshots.count, listings: listings.count, trackings: trackings.count, notifications: notifications.count, manuals: manuals.count };
  });
  await recordAudit({
    actor: admin.email,
    action: "product.delete",
    target: erp,
    detail: `${counts.listings} listings, ${counts.snapshots} snapshots, ${counts.trackings} trackings, ${counts.notifications} notifications, ${counts.manuals} manuals removed`,
  });
  setFlash(`Deleted product ${erp} (with its listings, snapshots, trackings, notifications and manuals).`);
  revalidatePath("/admin");
  revalidatePath("/products");
}

export async function adminSaveSpecs(formData: FormData) {
  await guard();
  const erp = String(formData.get("erp") || "").trim();
  const p = await prisma.product.findUnique({ where: { erpNumber: erp }, select: { erpNumber: true } });
  if (!p) throw new Error("Unknown product");

  const count = Number(formData.get("specCount") || 0);
  const rows: { k: string; v: string }[] = [];
  const seen = new Set<string>();
  const push = (rawK: FormDataEntryValue | null, rawV: FormDataEntryValue | null) => {
    const k = String(rawK ?? "").trim().slice(0, 100);
    const v = String(rawV ?? "").trim().slice(0, 300);
    if (!k && !v) return;
    const key = k.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({ k, v });
  };
  for (let i = 0; i < count; i++) {
    if (formData.get(`specDel${i}`) === "on") continue;
    push(formData.get(`specK${i}`), formData.get(`specV${i}`));
  }
  // up to three brand-new rows per save
  for (let i = 0; i < 3; i++) {
    push(formData.get(`newK${i}`), formData.get(`newV${i}`));
  }

  const json = rows.length ? JSON.stringify(rows) : null;
  // written to both columns so the site always shows the (English) table
  await prisma.product.update({ where: { erpNumber: erp }, data: { specs: json, specsEn: json } });
  setFlash(`Saved info table for ${erp}: ${rows.length} row${rows.length === 1 ? "" : "s"}.`);
  revalidatePath("/admin");
  revalidatePath(`/products/${erp}`);
}

export async function adminRefetchDetails(formData: FormData) {
  await guard();
  const erp = String(formData.get("erp") || "").trim();
  const p = await prisma.product.findUnique({ where: { erpNumber: erp }, select: { erpNumber: true, manualCheckedAt: true } });
  if (!p) throw new Error("Unknown product");
  await prisma.product.update({ where: { erpNumber: erp }, data: { description: null, descriptionEn: null, specs: null, specsEn: null, manualCheckedAt: null } });
  setFlash(`Cleared description/specs/manual state for ${erp} — the manuals+descriptions pass will re-fetch them from Lidl.`);
  revalidatePath("/admin");
}
