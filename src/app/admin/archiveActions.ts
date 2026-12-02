"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { guardAdmin } from "@/lib/admin";
import { startAdminJob, type JobHandle } from "@/lib/jobs";
import { recordAudit } from "@/lib/audit";
import { setFlash } from "./flash";

// Admin controls for the Lidl product-page archives (Wayback-style snapshots).
// Captures run through the shared background-job slots so long fetches never
// block the UI and never run concurrently beyond MAX_CONCURRENT_JOBS.

function guard(cap = "media") {
  return guardAdmin(cap);
}

function revalidate() {
  revalidatePath("/admin");
  revalidatePath("/admin?tab=archives");
}

// Requests a capture for one product in EVERY Lidl country shop it is listed
// in — the per-country storefronts differ in language, price and availability,
// so each gets its own snapshot (unchanged pages are deduped by content hash).
export async function adminArchiveProduct(formData: FormData) {
  try {
    const admin = await guard();
    const erp = String(formData.get("erp") || "").trim();
    if (!/^[\w-]{1,40}$/.test(erp)) throw new Error("Enter a valid ERP number");
    const hasListings = await prisma.listing.count({ where: { erpNumber: erp, url: { not: null } } });
    if (!hasListings) throw new Error("This product has no Lidl store page URLs to archive");
    const started = await startAdminJob({
      name: `archive page ${erp}`,
      type: "archive",
      scope: erp,
      requestedBy: admin.email,
      fn: async (job: JobHandle) => {
        const { archiveProductEverywhere } = await import("@/lib/archives");
        const r = await archiveProductEverywhere(erp, { shouldStop: job.cancelled, onProgress: job.progress });
        if (r.captured + r.duplicates === 0 && r.failed > 0) {
          throw new Error(`Failed to archive product page. ${r.errors[0] ?? ""}`.trim());
        }
        return (
          `Product page archived successfully — ${r.captured} captured, ${r.duplicates} unchanged (deduped), ` +
          `${r.failed} failed of ${r.countries} countries` +
          (r.errors.length ? `\nfailures: ${r.errors.slice(0, 8).join("; ")}` : "")
        );
      },
    });
    setFlash(
      started
        ? "Archive capture started."
        : "Archive capture not started — all background job slots are busy, try again in a moment",
      started,
    );
    if (started) await recordAudit({ actor: admin.email, action: "archive.capture", target: erp });
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), false);
  }
  revalidate();
}

// Bulk capture: every (product, country) pair that has a store page but no
// recent snapshot yet.
export async function adminArchiveMissing(formData: FormData) {
  try {
    const admin = await guard();
    if (formData.get("confirm") !== "on") {
      throw new Error("This fetches many pages from Lidl — tick the confirmation box to run it");
    }
    const maxRaw = Number(formData.get("max") || 50);
    const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(Math.floor(maxRaw), 500) : 50;
    const started = await startAdminJob({
      name: `archive product pages (up to ${max})`,
      type: "archive-bulk",
      scope: "missing",
      requestedBy: admin.email,
      fn: async (job: JobHandle) => {
        const { archiveProductPages } = await import("@/lib/archives");
        return JSON.stringify(
          await archiveProductPages({ maxPerRun: max, shouldStop: job.cancelled, onProgress: job.progress }),
        );
      },
    });
    setFlash(
      started ? "Archive capture started." : "Archive capture not started — all background job slots are busy",
      started,
    );
    if (started) await recordAudit({ actor: admin.email, action: "archive.bulk", target: "products", detail: `max ${max}` });
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), false);
  }
  revalidate();
}

// Retries a failed capture with the original URL.
export async function adminRetryArchive(formData: FormData) {
  try {
    const admin = await guard();
    const id = String(formData.get("id") || "").trim();
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid snapshot id");
    const { retryArchive } = await import("@/lib/archives");
    const r = await retryArchive(id);
    if (r.ok) {
      setFlash(r.duplicate ? "Archive already exists." : "Product page archived successfully.", true);
      await recordAudit({ actor: admin.email, action: "archive.retry", target: id });
    } else {
      setFlash(`Failed to archive product page. ${r.error ?? ""}`.trim(), false);
    }
  } catch (err) {
    setFlash(`Failed to archive product page. ${err instanceof Error ? err.message : String(err)}`, false);
  }
  revalidate();
}

export async function adminDeleteArchive(formData: FormData) {
  try {
    const admin = await guard();
    const id = String(formData.get("id") || "").trim();
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid snapshot id");
    const { deleteArchive } = await import("@/lib/archives");
    const ok = await deleteArchive(id);
    setFlash(ok ? "Snapshot deleted (row and stored files)." : "Snapshot not found", ok);
    if (ok) await recordAudit({ actor: admin.email, action: "archive.delete", target: id });
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), false);
  }
  revalidate();
}

// Removes snapshot directories left behind by crashes between file write and
// database insert. Snapshots with a database row are never touched.
export async function adminCleanArchiveOrphans() {
  try {
    await guard();
    const { removeOrphanArchiveFiles } = await import("@/lib/archives");
    const { removed } = await removeOrphanArchiveFiles();
    setFlash(removed ? `Removed ${removed} orphaned archive folder${removed === 1 ? "" : "s"}.` : "No orphaned archive files found.", true);
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), false);
  }
  revalidate();
}
