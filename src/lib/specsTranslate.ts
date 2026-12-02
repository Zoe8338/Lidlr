// Specification-table translation shared by the central translation pass and
// the admin per-product re-translate job. Spec tables are stored as JSON
// arrays of { k, v } pairs: the structure is parsed, human-readable keys and
// values are translated, model numbers/units/identifiers and numeric values
// stay untouched, and the original structure is serialised back.
import { prisma } from "./db.ts";
import { translateMany } from "./translate.ts";
import { sourceHash } from "./langs.ts";

// spec values that must not be sent through the translator: pure numbers,
// number+unit values ("20 V", "3,6 kg", "2 000 W"), units,
// model/identifier-like strings
export function translatableSpecText(s: string | null | undefined): s is string {
  const t = (s ?? "").trim();
  if (!t) return false;
  if (/^[\d\s.,:/\\\-–—+×x*%°"'№#()]+$/.test(t)) return false;
  if (/^[A-Z]{1,4}[\- ]?\d+([\- ]?[A-Z\d]+)*$/i.test(t) && t.length <= 20) return false;
  // number + unit, spaces stripped ("2000W", "3,6kg", "2x0.5l")
  const compact = t.replace(/[\s\u00a0]/g, "");
  if (/^[\d.,x×*]+[a-zA-Z°%µΩ]{0,8}$/.test(compact)) return false;
  return true;
}

export function parseSpecsJson(raw: string): { k: string; v: string }[] | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const rows: { k: string; v: string }[] = [];
    for (const row of parsed) {
      if (!row || typeof row !== "object" || Array.isArray(row)) return null;
      const k = (row as { k?: unknown }).k;
      const v = (row as { v?: unknown }).v;
      if (typeof k !== "string" || typeof v !== "string") return null;
      rows.push({ k, v });
    }
    return rows;
  } catch {
    return null;
  }
}

// returns the translated JSON string, or null when nothing could be translated
export async function translateSpecsJson(specsJson: string, lang: string): Promise<string | null> {
  const rows = parseSpecsJson(specsJson);
  if (!rows) return null;
  const items: { text: string; from: string }[] = [];
  for (const r of rows) {
    if (translatableSpecText(r.k)) items.push({ text: r.k, from: lang });
    if (translatableSpecText(r.v)) items.push({ text: r.v, from: lang });
  }
  if (!items.length) return null;
  const out = await translateMany(items);
  let ok = 0;
  let idx = 0;
  const translated = rows.map((r) => ({
    k: translatableSpecText(r.k) ? (out[idx++] ?? r.k) : r.k,
    v: translatableSpecText(r.v) ? (out[idx++] ?? r.v) : r.v,
  }));
  for (const o of out) if (o) ok++;
  if (!ok) return null;
  return JSON.stringify(translated);
}

// force-retranslate one product's spec table (cache already invalidated by the
// caller); writes specsEn + origin + source hash when successful
export async function retranslateSpecsForProduct(erpNumber: string, specsJson: string, lang: string): Promise<boolean> {
  const en = await translateSpecsJson(specsJson, lang);
  if (!en) return false;
  await prisma.product
    .update({ where: { erpNumber }, data: { specsEn: en, specsEnOrigin: "auto", specsSourceHash: sourceHash(specsJson) } })
    .catch(() => null);
  return true;
}
