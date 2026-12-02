import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { prisma } from "./db.ts";
import { safeFetch, SafeFetchError } from "./net.ts";
import {
  ARCHIVE_HOST_SUFFIXES,
  ARCHIVE_MAX_HTML_BYTES,
  archiveRelPath,
  contentSha256,
  extractPageTitle,
  isMeaningfulCapture,
  isSafeArchiveRelPath,
  sanitizeArchivedHtml,
  validateArchiveUrl,
} from "./archiveSanitize.ts";

// Preserved copies of the original Lidl product pages ("Wayback-style"
// snapshots). Captures run only from admin-initiated background jobs: the
// public product page only reads existing snapshots, so browsing never
// triggers outbound fetches.
//
// Capture method: Lidl product pages are a Nuxt app with meaningful
// server-rendered HTML, so the SSR response is archived after aggressive
// sanitizing (all scripts/iframes/forms removed). There is deliberately no
// headless browser: it would be a heavy dependency and the rendered result of
// executing a third party's JavaScript. Known limitation (documented in the
// README): DOM-only rendering and client-side screenshots are not part of the
// snapshot; the sanitized SSR markup plus the viewer fallback is what gets
// served when the original CDN assets disappear.
// Snapshots are stored gzip-compressed on disk under DATA_DIR/archives and
// served with a sandboxing CSP — see src/app/api/archives/[id]/page/route.ts.

const FETCH_TIMEOUT_MS = 45_000;
// Hard per-product ceiling so capture runs cannot exhaust the disk; old
// snapshots are never auto-deleted, the cap only refuses new ones.
export const MAX_SNAPSHOTS_PER_PRODUCT = 50;

const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36";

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
    try {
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

    const clean = sanitizeArchivedHtml(html, finalUrl);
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
      },
    });
    progress(`Archived (${(gz.length / 1024).toFixed(0)} kB)`);
    return { ok: true, archiveId: id, duplicate: false, error: null };
  } finally {
    locks.delete(erp);
  }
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

// The listing URL used for captures: same priority as the details/manuals
// pass — the German page first (fullest content), otherwise the oldest
// captured listing for the product.
export async function preferredArchiveUrl(erp: string): Promise<{ url: string; countryCode: string } | null> {
  const listings = await prisma.listing.findMany({
    where: { erpNumber: erp, url: { not: null } },
    select: { url: true, countryCode: true, id: true },
    orderBy: { id: "asc" },
  });
  if (!listings.length) return null;
  const de = listings.find((l) => l.countryCode === "DE");
  const pick = de ?? listings[0];
  return { url: pick.url!, countryCode: pick.countryCode };
}

// Bulk job: archive pages for products that have no successful snapshot yet.
export async function archiveProductPages(
  opts: { maxPerRun?: number; shouldStop?: () => boolean; onProgress?: (line: string) => void } = {},
): Promise<{ products: number; captured: number; duplicates: number; failed: number }> {
  const max = Math.max(1, Math.min(opts.maxPerRun ?? 50, 500));
  const rows = await prisma.product.findMany({
    where: { listings: { some: { url: { not: null } } }, pageArchives: { none: { status: "success" } } },
    select: { erpNumber: true },
    orderBy: { lastSeen: "desc" },
    take: max * 2,
  });
  let captured = 0;
  let duplicates = 0;
  let failed = 0;
  let products = 0;
  for (const row of rows) {
    if (opts.shouldStop?.()) break;
    if (products >= max) break;
    const target = await preferredArchiveUrl(row.erpNumber);
    if (!target) continue;
    products++;
    const r = await captureArchive({
      erp: row.erpNumber,
      url: target.url,
      countryCode: target.countryCode,
      onProgress: opts.onProgress,
    });
    if (r.ok) {
      if (r.duplicate) duplicates++;
      else captured++;
    } else {
      failed++;
    }
  }
  return { products, captured, duplicates, failed };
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
