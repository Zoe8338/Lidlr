import { createHash } from "node:crypto";
import { IMAGE_HOST_SUFFIXES } from "./net.ts";

// Pure helpers for the Lidl product-page archive (no database, no network):
// URL validation, HTML sanitizing and capture validation. Kept dependency-free
// and side-effect-free so they can be unit-tested offline (the sandbox gets
// 401 from lidl.* and cannot run live captures).

// Product pages live on the national Lidl storefronts only — narrower than the
// image allowlist (no ParkPrice re-hosts, no manual CDN).
export const ARCHIVE_HOST_SUFFIXES: readonly string[] = IMAGE_HOST_SUFFIXES.filter(
  (s) => s !== "park-price.com" && s !== "sit-connect.com",
);

// Max decompressed HTML kept per snapshot.
export const ARCHIVE_MAX_HTML_BYTES = 20 * 1024 * 1024;

export class ArchiveUrlError extends Error {}

// Validates a product-page URL for capture: HTTPS, no credentials, default
// port, and an allowlisted Lidl storefront host. Redirect targets are
// re-validated hop by hop by safeFetch with the same suffix list.
export function validateArchiveUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ArchiveUrlError("Invalid URL");
  }
  if (u.protocol !== "https:") throw new ArchiveUrlError("Only HTTPS URLs can be archived");
  if (u.username || u.password) throw new ArchiveUrlError("Credentials in URL are not allowed");
  if (u.port && u.port !== "443") throw new ArchiveUrlError("Unexpected port");
  if (u.hostname.includes("\\") || u.hostname.startsWith("[")) throw new ArchiveUrlError("Invalid host");
  if (!hostAllowed(u.hostname)) throw new ArchiveUrlError("Host is not a Lidl storefront domain");
  return u;
}

export function hostAllowed(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return ARCHIVE_HOST_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

export function safeErp(erp: string): string {
  return erp.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "unknown";
}

// Storage path relative to DATA_DIR; the snapshot id is a UUID generated here,
// so concurrent/late captures never overwrite each other.
export function archiveRelPath(erp: string, snapshotId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(snapshotId)) {
    throw new Error("Invalid snapshot id");
  }
  return `archives/${safeErp(erp)}/${snapshotId}/index.html.gz`;
}

// Defensive check before reading a stored path back from the database: it must
// be a plain archives/<erp>/<id>/index.html.gz path inside DATA_DIR.
export function isSafeArchiveRelPath(rel: string): boolean {
  const parts = rel.split("/");
  if (parts.length !== 4) return false;
  if (parts.some((p) => p === "." || p === ".." || p === "")) return false;
  return parts[0] === "archives" && parts[3] === "index.html.gz";
}

export function contentSha256(html: string): string {
  return createHash("sha256").update(html, "utf8").digest("hex");
}

const REMOVED_BLOCKS =
  /<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>|<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>|<iframe\b[^>]*\/?>|<\/iframe\s*>|<object\b[^>]*>[\s\S]*?<\/object\s*>|<object\b[^>]*\/?>|<embed\b[^>]*\/?>|<applet\b[^>]*>[\s\S]*?<\/applet\s*>|<form\b[^>]*>[\s\S]*?<\/form\s*>|<form\b[^>]*\/?>|<base\b[^>]*\/?>/gi;

const SCRIPT_BLOCKS = /<script\b[^>]*>[\s\S]*?<\/script\s*>|<script\b[^>]*\/?>|<\/script\s*>/gi;

// Sanitizes a captured product page for long-term storage and safe serving:
// - every script/iframe/object/embed/form and the original <base> are removed
//   (archived JavaScript must never execute, in any origin)
// - event-handler attributes and javascript:/vbscript: URLs are stripped
// - http-equiv refresh redirects are dropped (no malicious redirects)
// - a <base href> pins the stored markup to the captured URL so relative
//   images/stylesheets keep resolving against the original CDN
// - a small banner marks the page as an archived copy
export function sanitizeArchivedHtml(
  html: string,
  capturedUrl: string,
  opts: { keepScripts?: boolean } = {},
): string {
  let out = html.slice(0, ARCHIVE_MAX_HTML_BYTES);

  out = out.replace(REMOVED_BLOCKS, "");
  if (!opts.keepScripts) out = out.replace(SCRIPT_BLOCKS, "");
  out = out.replace(/<meta[^>]+http-equiv\s*=\s*["']?refresh["'][^>]*>/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, "");
  out = out.replace(/(href|src|action|formaction|poster)\s*=\s*("|')\s*(javascript|vbscript|data(?!:image\/)):?[^"']*\2/gi, '$1="#"');
  out = out.replace(/<a\b([^>]*)\bhref\s*=\s*("|')\s*(javascript|vbscript):[^"']*\2/gi, '<a$1href="#"');

  const base = `<base href="${escapeHtmlAttr(capturedUrl)}">`;
  const bannerText = opts.keepScripts
    ? "Lidlr archived copy &mdash; captured from the original Lidl page. Runs in an isolated offline sandbox: no purchases, no sign-in; this is not the live website."
    : "Lidlr archived copy &mdash; captured from the original Lidl page. Scripts are removed and links are disabled; this is not the live website.";
  const banner = `<div style="background:#0e62c4;color:#fff;font:13px/1.4 system-ui,sans-serif;padding:8px 14px">${bannerText}</div>`;
  const head = `<meta name="robots" content="noindex">${base}${banner}`;
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, `<head$1>${head}`);
  } else {
    out = `<!doctype html><html><head>${head}</head><body>${out}</body></html>`;
  }
  return out;
}

function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// <img> URLs (absolute https, allowlisted Lidl hosts) for capture-time
// inlining, deduped and capped. Pure, unit-testable.
export function extractImageUrls(html: string, baseUrl: string, cap = 20): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const src = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const raw = src?.[1] ?? src?.[2] ?? src?.[3];
    if (!raw || raw.startsWith("data:")) continue;
    try {
      const u = new URL(raw, baseUrl);
      if (u.protocol !== "https:" || !hostAllowed(u.hostname)) continue;
      const abs = u.toString();
      if (seen.has(abs)) continue;
      seen.add(abs);
      out.push(abs);
    } catch {
      // unresolvable image reference — left as-is
    }
    if (out.length >= cap) break;
  }
  return out;
}

// Stylesheet <link> tags whose resolved target is an allowlisted HTTPS Lidl
// host — candidates for inlining at capture time so the page keeps its look
// even after Lidl removes the CSS from their CDN. Pure, unit-testable.
export function extractStylesheetLinks(html: string, baseUrl: string): { tag: string; url: string }[] {
  const out: { tag: string; url: string }[] = [];
  const seen = new Set<string>();
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/rel\s*=\s*["']?stylesheet/i.test(tag)) continue;
    const href = tag.match(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const raw = href?.[1] ?? href?.[2] ?? href?.[3];
    if (!raw) continue;
    try {
      const u = new URL(raw, baseUrl);
      if (u.protocol !== "https:" || !hostAllowed(u.hostname)) continue;
      const abs = u.toString();
      if (seen.has(abs)) continue;
      seen.add(abs);
      out.push({ tag, url: abs });
    } catch {
      // unresolvable stylesheet reference — leave the tag untouched
    }
    if (out.length >= 8) break;
  }
  return out;
}

export function extractPageTitle(html: string): string | null {
  const m = html.match(/<title[^>]*>([\s\S]{0,500}?)<\/title\s*>/i);
  if (!m) return null;
  const t = m[1]
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
  return t ? t.slice(0, 300) : null;
}

// A capture that passes this check counts as meaningful content. Guards
// against empty bodies, bot walls and error shells that would otherwise be
// stored as (worthless) "successful" archives.
export function isMeaningfulCapture(html: string): { ok: boolean; reason: string | null } {
  if (!html || html.length < 500) return { ok: false, reason: "Page was nearly empty" };
  const text = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length < 300) return { ok: false, reason: `Visible page text was too short (${text.length} characters)` };
  if (
    text.length < 1200 &&
    /\b(access denied|robot check|are you a human|captcha|enable javascript|blocked|forbidden|bot verification|just a moment)\b/i.test(
      text,
    )
  ) {
    return { ok: false, reason: "Page looked like a bot wall or error page, not a product page" };
  }
  return { ok: true, reason: null };
}
