import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { prisma } from "@/lib/db";
import { BackButton } from "@/components/BackButton";
import { countryFlag, fmtDate, fmtDateTime } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Archived store page — Lidlr",
  robots: { index: false, follow: false },
};

export default async function ArchiveSnapshotPage({
  params,
}: {
  params: Promise<{ erp: string; snapId: string }>;
}) {
  const { erp, snapId } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(snapId)) notFound();
  const snap = await prisma.pageArchive.findUnique({ where: { id: snapId } });
  if (!snap || snap.status !== "success" || (snap.erpNumber && snap.erpNumber !== erp)) notFound();
  const product = await prisma.product.findUnique({
    where: { erpNumber: erp },
    select: { title: true, titleEn: true },
  });

  const title = product?.titleEn || product?.title || snap.title || `ERP ${erp}`;

  return (
    <div className="pdf-viewer">
      <div className="pdf-bar">
        <BackButton fallback={`/archives/${erp}`} label="Back" />
        <div className="pdf-title">
          <strong>Archived store page</strong> · {title}
        </div>
        <a className="button ghost" href={`/api/archives/${snap.id}/page`} target="_blank" rel="noreferrer">
          Open in new tab ↗
        </a>
      </div>
      <div className="archive-viewer-banner">
        <span>
          Archived copy — not the live Lidl website. Captured {fmtDateTime(snap.capturedAt)} ·{" "}
          {countryFlag(snap.countryCode)} {snap.countryCode} · Original: <code>{snap.url}</code>
        </span>
        <Link href={`/archives/${erp}`}>All snapshots</Link>
      </div>
      <iframe
        key={snap.id}
        className="archive-viewer-frame"
        src={`/api/archives/${snap.id}/page`}
        title={`Archived copy captured ${fmtDate(snap.capturedAt)}`}
        sandbox=""
        referrerPolicy="no-referrer"
      />
      <p className="meta" style={{ margin: "10px 0 16px" }}>
        The preserved page keeps its original layout. Scripts were removed when the snapshot was taken, so interactive
        elements of the original page are disabled. If images or styles are missing, Lidl removed them from its own
        servers after the capture.
      </p>
    </div>
  );
}
