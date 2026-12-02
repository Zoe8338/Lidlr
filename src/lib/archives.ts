import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { prisma } from "./db.ts";
import { safeFetch, SafeFetchError } from "./net.ts";
import { browserCaptureEnabled, captureRenderedPage } from "./archiveBrowser.ts";
import {
  ARCHIVE_HOST_SUFFIXES,
  ARCHIVE_MAX_HTML_BYTES,
  archiveRelPath,
  contentSha256,
  extractImageUrls,
  extractPageTitle,
  extractStylesheetLinks,
  isMeaningfulCapture,
  isSafeArchiveRelPath,
  safeErp,
  sanitizeArchivedHtml,
  validateArchiveUrl,
} from "./archiveSanitize.ts";

// Preserved copies of the original Lidl product pages ("Wayback-style"
// snapshots). Captures run only from admin-initiated background jobs: the
// public product page only reads existing snapshots, so browsing never
// triggers outbound fetches.
//
// Capture method: when a headless chromium is available (ARCHIVE_BROWSER=1)
// the page is rendered first so JavaScript-built galleries and lazy-loaded
// images are part of the stored DOM, with a screenshot as fallback aid;
// otherwise the SSR HTML response is archived. Stylesheets and product images
// are inlined either way so the look survives Lidl removing its CDN files.
// With ARCHIVE_INTERACTIVE=1 the page's own scripts are kept so the archived
// page hydrates like the live one — they only ever run inside the opaque-
// origin sandbox of the serving route (no cookies, forms or popups), so
// purchasing through an archive is impossible. See
// src/app/api/archives/[id]/page/route.ts for the serving isolation model.
// Snapshots are stored gzip-compressed on disk under DATA_DIR/archives and
// served with a sandboxing CSP — see src/app/api/archives/[id]/page/route.ts.

const FETCH_TIMEOUT_MS = 45_000;
// Hard per-product ceiling so capture runs cannot exhaust the disk; old
// snapshots are never auto-deleted, the cap only refuses new ones.
export const MAX_SNAPSHOTS_PER_PRODUCT = 100;

const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36";
// polite pacing between successive page captures in a bulk/crawl pass
const ARCHIVE_DELAY_MS = Math.max(0, Number(process.env.ARCHIVE_DELAY_MS || 1000));
// ARCHIVE_INTERACTIVE=1 keeps the page's own scripts in the stored snapshot so
// the archived page renders/hydrates like the live one (working gallery). It
// only ever runs in a double-sandboxed opaque origin (no cookies, no forms,
// no popups, no top navigation — see the serving route), so purchasing or
// signing in through an archive is impossible. Default off = fully static.
const INTERACTIVE = process.env.ARCHIVE_INTERACTIVE === "1";
// product images are inlined as data URIs so they survive Lidl deleting the
// CDN files (gallery screenshots of the past stay complete)
const INLINE_IMG_MAX = 20;
const INLINE_IMG_MAX_BYTES = 1_500_000;
const INLINE_IMG_MAX_TOTAL = 10 * 1024 * 1024;
const INLINE_IMG_TIMEOUT_MS = 20_000;

export type CaptureResult = {
  ok: boolean;
  archiveId: string | null;
  duplicate: boolean;
  error: string | null;
};

function dataDir(): string {
  return path.resolve(process.env.DATA_DIR || "data");
}

function archivesRoot(): string {
  return path.join(dataDir(), "archives");
}

// Process-local guard: one capture per product at a time (jobs only start on
// one instance, and startAdminJob already serializes whole job runs).
const g = globalThis as unknown as { __lidlrArchiveLocks?: Set<string> };
const locks: Set<string> = (g.__lidlrArchiveLocks ??= new Set());

// Captures one product page. Never throws for capture problems — failures are
// recorded as a status="failed" row (diagnostics only, never served) and
// returned as a result. Throws only for caller mistakes (unknown product,
// invalid input) so admin actions can show them.
export async function captureArchive(opts: {
  erp: string;
  url: string;
  countryCode: string;
  onProgress?: (line: string) => void;
}): Promise<CaptureResult> {
  const { erp, onProgress } = opts;
  const progress = (line: string) => onProgress?.(line);

  const product = await prisma.product.findUnique({ where: { erpNumber: erp }, select: { erpNumber: true } });
  if (!product) throw new Error("Unknown product");

  let url: URL;
  try {
    url = validateArchiveUrl(opts.url);
  } catch (err) {
    throw err instanceof Error ? err : new Error("Invalid URL");
  }
  const cc = opts.countryCode.toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) throw new Error("Invalid country code");

  if (locks.has(erp)) {
    return { ok: false, archiveId: null, duplicate: false, error: "A capture for this product is already running" };
  }
  locks.add(erp);
  try {
    const existing = await prisma.pageArchive.count({ where: { erpNumber: erp, status: "success" } });
    if (existing >= MAX_SNAPSHOTS_PER_PRODUCT) {
      throw new Error(`This product already has ${MAX_SNAPSHOTS_PER_PRODUCT} archived snapshots`);
    }

    progress(`Fetching ${url.host}${url.pathname}`);
    let html: string;
    let finalUrl: string;
    let screenshot: Buffer | null = null;
    let rendered = false;
    try {
      // 1:1 capture: render the page in headless chromium when available —
      // the gallery/images are built by JavaScript and invisible to a plain
      // HTML fetch. Falls back to the SSR response otherwise.
      const renderedCapture = await captureRenderedPage(url.toString());
      if (renderedCapture) {
        html = renderedCapture.html;
        finalUrl = renderedCapture.finalUrl;
        screenshot = renderedCapture.screenshot;
        rendered = true;
        progress("Captured rendered page (headless browser)");
      } else {
        const res = await safeFetch(url.toString(), {
          headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
          timeoutMs: FETCH_TIMEOUT_MS,
          maxBytes: ARCHIVE_MAX_HTML_BYTES,
          hostSuffixes: ARCHIVE_HOST_SUFFIXES,
        });
        if (!/text\/html|application\/xhtml/i.test(res.contentType ?? "text/html")) {
          throw new SafeFetchError(`Unexpected content type ${res.contentType ?? "unknown"}`);
        }
        html = res.body.toString("utf8");
        finalUrl = res.finalUrl;
      }
    } catch (err) {
      const msg = err instanceof SafeFetchError ? err.message : "Could not reach the URL";
      await recordFailure({ erp, cc, url: url.toString(), error: msg });
      progress(`Capture failed: ${msg}`);
      return { ok: false, archiveId: null, duplicate: false, error: msg };
    }

    const meaningful = isMeaningfulCapture(html);
    if (!meaningful.ok) {
      await recordFailure({ erp, cc, url: url.toString(), error: meaningful.reason ?? "Empty capture" });
      progress(`Capture failed: ${meaningful.reason}`);
      return { ok: false, archiveId: null, duplicate: false, error: meaningful.reason };
    }

    let clean = sanitizeArchivedHtml(html, finalUrl, { keepScripts: INTERACTIVE });
    // inline the page's own stylesheets so the archived page keeps the
    // original look even after Lidl removes the CSS from their CDN
    clean = await inlineStylesheets(clean, finalUrl, progress);
    // inline the product images (data URIs) so the archived page stays
    // complete even after Lidl deletes them from the CDN
    clean = await inlineImages(clean, finalUrl, progress);
    const sha = contentSha256(clean);

    // Identical content already archived for this country: keep the older
    // snapshot, nothing new is stored.
    const dupe = await prisma.pageArchive.findFirst({
      where: { erpNumber: erp, countryCode: cc, status: "success", sha256: sha },
      select: { id: true, capturedAt: true },
    });
    if (dupe) {
      progress("Identical snapshot already archived");
      return { ok: true, archiveId: dupe.id, duplicate: true, error: null };
    }

    const id = randomUUID();
    const rel = archiveRelPath(erp, id);
    const file = path.join(dataDir(), rel);
    mkdirSync(path.dirname(file), { recursive: true });
    const gz = gzipSync(Buffer.from(clean, "utf8"));
    writeFileSync(file, gz);

    let screenshotPath: string | null = null;
    if (screenshot && screenshot.length) {
      try {
        const relShot = `archives/${safeErp(erp)}/${id}/screenshot.jpg`;
        writeFileSync(path.join(dataDir(), relShot), screenshot);
        screenshotPath = relShot;
      } catch {
        // screenshot storage is best-effort
      }
    }

    const title = extractPageTitle(clean);
    await prisma.pageArchive.create({
      data: {
        id,
        erpNumber: erp,
        countryCode: cc,
        url: url.toString().slice(0, 2000),
        finalUrl: finalUrl.slice(0, 2000),
        title,
        status: "success",
        sha256: sha,
        bytes: gz.length,
        storedPath: rel,
        screenshotPath,
        rendered,
      },
    });
    progress(`Archived (${(gz.length / 1024).toFixed(0)} kB${screenshotPath ? ", screenshot saved" : ""})`);
    return { ok: true, archiveId: id, duplicate: false, error: null };
  } finally {
    locks.delete(erp);
  }
}


// Fetches a snapshot's stylesheet links (allowlisted Lidl hosts only, small
// byte caps) and inlines them as <style> blocks so the archived page keeps
// its original appearance even if Lidl later deletes the CSS files. Relative
// url() references inside the inlined CSS keep resolving against the pinned
// <base href>. Failures leave the original <link> in place — the CDN copy is
// still referenced as a fallback.
const INLINE_CSS_MAX_PER_FILE = 1024 * 1024;
const INLINE_CSS_MAX_TOTAL = 4 * 1024 * 1024;
const INLINE_CSS_TIMEOUT_MS = 15_000;

export async function inlineStylesheets(
  html: string,
  baseUrl: string,
  progress?: (line: string) => void,
): Promise<string> {
  let inlined = 0;
  let totalBytes = 0;
  let out = html;
  for (const { tag, url } of extractStylesheetLinks(html, baseUrl)) {
    if (totalBytes >= INLINE_CSS_MAX_TOTAL) break;
    try {
      const res = await safeFetch(url, {
        headers: { "user-agent": USER_AGENT, accept: "text/css,*/*;q=0.1" },
        timeoutMs: INLINE_CSS_TIMEOUT_MS,
        maxBytes: INLINE_CSS_MAX_PER_FILE,
        hostSuffixes: ARCHIVE_HOST_SUFFIXES,
      });
      if (!/text\/css|text\/plain/i.test(res.contentType ?? "text/css")) continue;
      const css = res.body.toString("utf8").replace(/<\/(style)/gi, "<\\/$1");
      if (!css.trim()) continue;
      totalBytes += css.length;
      // function replacement so `$` sequences inside the CSS stay literal
      out = out.replace(tag, () => `<style data-lidlr-inlined="${url}">${css}</style>`);
      inlined++;
    } catch {
      // CSS unreachable at capture time — the original <link> stays as fallback
    }
  }
  if (inlined) progress?.(`Inlined ${inlined} stylesheet${inlined === 1 ? "" : "s"}`);
  return out;
}

async function recordFailure(opts: { erp: string; cc: string; url: string; error: string }): Promise<void> {
  try {
    await prisma.pageArchive.create({
      data: {
        id: randomUUID(),
        erpNumber: opts.erp,
        countryCode: opts.cc,
        url: opts.url.slice(0, 2000),
        status: "failed",
        error: opts.error.slice(0, 1000),
      },
    });
  } catch {
    // diagnostics only — a failed diagnostics write must never break a job
  }
}

// Archive pass for a batch of (product, country) pairs, used by the admin
// bulk job AND by the crawler (a bounded number of pages per country per
// crawl, so the whole catalog drains over a few daily runs without hammering
// Lidl). Every Lidl shop a product is listed in gets its own snapshot — the
// per-country storefronts differ in language, price and availability.
// Selection: tracked products first (their owners most likely want the
// snapshot), then most recently seen. Only (product, country) pairs without a
// recent successful snapshot are fetched — with ARCHIVE_REARCHIVE_DAYS > 0,
// pairs whose newest snapshot is older than that window are re-snapshotted
// for historical versions.
export async function archiveProductPages(
  opts: {
    maxPerRun?: number;
    countries?: string[];
    shouldStop?: () => boolean;
    onProgress?: (line: string) => void;
  } = {},
): Promise<{ products: number; captured: number; duplicates: number; failed: number }> {
  const max = Math.max(1, Math.min(opts.maxPerRun ?? 50, 500));
  const wanted = opts.countries?.map((c) => c.toUpperCase());
  const rearchiveDays = Number(process.env.ARCHIVE_REARCHIVE_DAYS || 0);
  const recentCutoff = rearchiveDays > 0 ? new Date(Date.now() - rearchiveDays * 86_400_000) : null;

  const rows = await prisma.product.findMany({
    where: {
      listings: {
        some: { url: { not: null }, ...(wanted?.length ? { countryCode: { in: wanted } } : {}) },
      },
    },
    select: {
      erpNumber: true,
      lastSeen: true,
      trackings: { select: { id: true } },
      listings: { select: { url: true, countryCode: true, id: true }, orderBy: { id: "asc" } },
    },
    orderBy: { lastSeen: "desc" },
    take: max * 5,
  });

  // which (product, country) pairs are already covered by a recent snapshot
  const covered = new Set<string>();
  if (rows.length) {
    const existing = await prisma.pageArchive.findMany({
      where: {
        erpNumber: { in: rows.map((r) => r.erpNumber) },
        status: "success",
        ...(wanted?.length ? { countryCode: { in: wanted } } : {}),
      },
      select: { erpNumber: true, countryCode: true, capturedAt: true },
    });
    for (const a of existing) {
      if (recentCutoff && a.capturedAt < recentCutoff) continue;
      covered.add(`${a.erpNumber}:${a.countryCode}`);
    }
  }

  rows.sort((a, b) => Number(b.trackings.length > 0) - Number(a.trackings.length > 0));

  let captured = 0;
  let duplicates = 0;
  let failed = 0;
  let products = 0;
  let budget = max;
  outer: for (const row of rows) {
    if (opts.shouldStop?.()) break;
    let attempted = 0;
    for (const listing of row.listings) {
      if (budget <= 0 || opts.shouldStop?.()) break outer;
      if (!listing.url) continue;
      if (wanted?.length && !wanted.includes(listing.countryCode)) continue;
      const key = `${row.erpNumber}:${listing.countryCode}`;
      if (covered.has(key)) continue;
      covered.add(key);
      attempted++;
      budget--;
      try {
        const r = await captureArchive({
          erp: row.erpNumber,
          url: listing.url,
          countryCode: listing.countryCode,
          onProgress: opts.onProgress,
        });
        if (r.ok) {
          if (r.duplicate) duplicates++;
          else captured++;
        } else {
          failed++;
        }
      } catch (err) {
        // one bad pair (e.g. snapshot cap reached, disallowed URL) must not
        // kill the whole pass
        failed++;
        opts.onProgress?.(
          `${row.erpNumber}/${listing.countryCode}: ${err instanceof Error ? err.message : "capture failed"}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, ARCHIVE_DELAY_MS));
    }
    if (attempted > 0) products++;
  }
  return { products, captured, duplicates, failed };
}

// Explicit admin request for ONE product: captures its page in every Lidl
// country shop it is listed in (countries that already have a snapshot are
// re-fetched too — the content dedupe collapses unchanged ones).
export async function archiveProductEverywhere(
  erp: string,
  opts: { shouldStop?: () => boolean; onProgress?: (line: string) => void } = {},
): Promise<{ countries: number; captured: number; duplicates: number; failed: number; errors: string[] }> {
  const listings = await prisma.listing.findMany({
    where: { erpNumber: erp, url: { not: null } },
    select: { url: true, countryCode: true },
    orderBy: { id: "asc" },
  });
  const seenCountries = new Set<string>();
  let captured = 0;
  let duplicates = 0;
  let failed = 0;
  const errors: string[] = [];
  let countries = 0;
  for (const listing of listings) {
    if (opts.shouldStop?.()) break;
    const cc = listing.countryCode.toUpperCase();
    if (seenCountries.has(cc)) continue;
    seenCountries.add(cc);
    countries++;
    const r = await captureArchive({
      erp,
      url: listing.url!,
      countryCode: cc,
      onProgress: opts.onProgress,
    });
    if (r.ok) {
      if (r.duplicate) duplicates++;
      else captured++;
    } else {
      failed++;
      errors.push(`${cc}: ${r.error ?? "capture failed"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, ARCHIVE_DELAY_MS));
  }
  return { countries, captured, duplicates, failed, errors };
}

// Reads a stored snapshot back for serving. Returns null when the row is not
// a successful archive or the file is missing — the viewer then shows its
// fallback instead of a broken frame.
export async function loadArchivedPage(
  id: string,
): Promise<{
  html: string;
  row: { id: string; erpNumber: string | null; countryCode: string; url: string; finalUrl: string | null; title: string | null; capturedAt: Date };
} | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const row = await prisma.pageArchive.findUnique({ where: { id } });
  if (!row || row.status !== "success" || !row.storedPath) return null;
  if (!isSafeArchiveRelPath(row.storedPath)) return null;
  const file = path.join(dataDir(), row.storedPath);
  if (!file.startsWith(archivesRoot() + path.sep) || !existsSync(file)) return null;
  let html: string;
  try {
    html = gunzipSync(readFileSync(file)).toString("utf8");
  } catch {
    return null;
  }
  return {
    html,
    row: {
      id: row.id,
      erpNumber: row.erpNumber,
      countryCode: row.countryCode,
      url: row.url,
      finalUrl: row.finalUrl,
      title: row.title,
      capturedAt: row.capturedAt,
    },
  };
}


// Replaces <img src> references with inlined data URIs (allowlisted Lidl CDN
// hosts only, hard byte caps) and drops srcset/sizes on those tags so the
// inlined image is what the browser displays. The archived page therefore
// stays visually complete even after Lidl deletes the CDN files.
const IMG_MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif",
};

export async function inlineImages(
  html: string,
  baseUrl: string,
  progress?: (line: string) => void,
): Promise<string> {
  const urls = extractImageUrls(html, baseUrl, INLINE_IMG_MAX);
  if (!urls.length) return html;
  const dataUris = new Map<string, string>();
  let total = 0;
  for (const url of urls) {
    if (dataUris.size >= INLINE_IMG_MAX || total >= INLINE_IMG_MAX_TOTAL) break;
    try {
      const res = await safeFetch(url, {
        headers: { "user-agent": USER_AGENT, accept: "image/*" },
        timeoutMs: INLINE_IMG_TIMEOUT_MS,
        maxBytes: INLINE_IMG_MAX_BYTES,
        hostSuffixes: ARCHIVE_HOST_SUFFIXES,
      });
      if (!res.body.length) continue;
      const mime = (res.contentType ?? "").split(";")[0].trim();
      const ext = url.match(/\.(jpe?g|png|webp|gif|avif)(?=\?|$)/i)?.[1]?.toLowerCase() ?? "";
      const resolved =
        mime.startsWith("image/") ? mime : IMG_MIME[`.${ext}`] ?? (ext === "jpeg" ? "image/jpeg" : "");
      if (!resolved) continue;
      total += res.body.length;
      dataUris.set(url, `data:${resolved};base64,${res.body.toString("base64")}`);
    } catch {
      // image unreachable at capture time — its live reference stays as-is
    }
  }
  if (!dataUris.size) return html;
  let inlined = 0;
  const out = html.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const raw = src?.[1] ?? src?.[2] ?? src?.[3];
    if (!raw) return tag;
    let abs: string;
    try {
      abs = new URL(raw, baseUrl).toString();
    } catch {
      return tag;
    }
    const dataUri = dataUris.get(abs);
    if (!dataUri) return tag;
    inlined++;
    return tag
      .replace(/\ssrcset\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, "")
      .replace(/\ssizes\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, "")
      .replace(/\ssrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/i, ` src="${dataUri}"`);
  });
  if (inlined) progress?.(`Inlined ${inlined} image${inlined === 1 ? "" : "s"}`);
  return out;
}


// Reads a snapshot's fallback screenshot (best-effort capture aid). Returns
// null when the snapshot has none or the path does not match the expected
// shape exactly.
export async function loadArchivedScreenshot(id: string): Promise<Buffer | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const row = await prisma.pageArchive.findUnique({ where: { id }, select: { status: true, screenshotPath: true } });
  if (!row || row.status !== "success" || !row.screenshotPath) return null;
  const parts = row.screenshotPath.split("/");
  if (parts.length !== 4 || parts[0] !== "archives" || parts[3] !== "screenshot.jpg") return null;
  if (parts.some((p) => p === "." || p === ".." || p === "")) return null;
  const file = path.join(dataDir(), row.screenshotPath);
  if (!file.startsWith(archivesRoot() + path.sep) || !existsSync(file)) return null;
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}

// Deletes one snapshot (row + files). Called from admin actions after an
// explicit confirmation step.
export async function deleteArchive(id: string): Promise<boolean> {
  const row = await prisma.pageArchive.findUnique({ where: { id } });
  if (!row) return false;
  if (row.storedPath && isSafeArchiveRelPath(row.storedPath)) {
    const dir = path.dirname(path.join(dataDir(), row.storedPath));
    if (dir.startsWith(archivesRoot() + path.sep)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  await prisma.pageArchive.delete({ where: { id } });
  return true;
}

// Retries a failed capture with the original URL. On success the failed
// diagnostics row is removed so only real snapshots remain.
export async function retryArchive(id: string): Promise<CaptureResult> {
  const row = await prisma.pageArchive.findUnique({ where: { id } });
  if (!row) throw new Error("Unknown snapshot");
  if (row.status === "success") {
    return { ok: true, archiveId: row.id, duplicate: true, error: null };
  }
  if (!row.erpNumber) throw new Error("The product for this snapshot no longer exists — delete it instead");
  const r = await captureArchive({ erp: row.erpNumber, url: row.url, countryCode: row.countryCode });
  if (r.ok) await prisma.pageArchive.delete({ where: { id } }).catch(() => null);
  return r;
}

// Removes snapshot directories that no successful row references anymore
// (e.g. after a crash between file write and row insert).
export async function removeOrphanArchiveFiles(): Promise<{ removed: number }> {
  const candidates: string[] = [];
  const root = archivesRoot();
  if (existsSync(root)) {
    for (const erpDir of readdirSync(root)) {
      const erpPath = path.join(root, erpDir);
      if (!statSync(erpPath).isDirectory()) continue;
      for (const snapId of readdirSync(erpPath)) {
        const snapPath = path.join(erpPath, snapId);
        if (!statSync(snapPath).isDirectory()) continue;
        const rel = `archives/${erpDir}/${snapId}/index.html.gz`;
        if (isSafeArchiveRelPath(rel)) candidates.push(rel);
      }
    }
  }
  if (!candidates.length) return { removed: 0 };
  const known = new Set(
    (
      await prisma.pageArchive.findMany({
        where: { storedPath: { in: candidates }, status: "success" },
        select: { storedPath: true },
      })
    ).map((r) => r.storedPath),
  );
  let removed = 0;
  for (const rel of candidates) {
    if (known.has(rel)) continue;
    const dir = path.dirname(path.join(dataDir(), rel));
    if (!dir.startsWith(archivesRoot() + path.sep)) continue;
    rmSync(dir, { recursive: true, force: true });
    removed++;
  }
  return { removed };
}

export function archiveStorageBytes(): number {
  const root = archivesRoot();
  if (!existsSync(root)) return 0;
  let total = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else total += statSync(p).size;
    }
  };
  try {
    walk(root);
  } catch {
    // partial stat failure only under-counts
  }
  return total;
}
