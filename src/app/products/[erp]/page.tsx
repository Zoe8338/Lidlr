import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { prisma } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { COUNTRIES } from "@/lib/lidl/catalog";
import { PriceChart } from "@/components/PriceChart";
import { Gallery } from "@/components/Gallery";
import { TrackDialog } from "@/components/TrackDialog";
import { DescriptionBox } from "@/components/DescriptionBox";
import { BackButton } from "@/components/BackButton";
import { convert, fmtEur, fmtLocal, getFxRates } from "@/lib/fx";
import { emailConfigured } from "@/lib/mail";
import { countryFlag, fmtDate } from "@/lib/format";
import { productImageSrcs } from "@/lib/images";
import { ArchiveLink, type ArchiveSnapshot } from "@/components/ArchiveLink";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ erp: string }> }): Promise<Metadata> {
  const { erp } = await params;
  const product = await prisma.product.findUnique({ where: { erpNumber: erp } });
  if (!product) return { title: "Product not found — Lidlr" };
  const title = product.titleEn || product.title;
  return {
    title: `${title} — price across EU Lidl shops — Lidlr`,
    description: `Track ${product.brandName ?? "Lidl own-brand"} ${title} (ERP ${erp}): current prices per EU country in EUR, price history, weekly in-store deals, manuals and availability alerts.`,
    alternates: { canonical: `/products/${erp}` },
    openGraph: {
      title: `${title} — Lidl price tracker`,
      description: "Prices per-country in EUR, price history charts and restock/deal alerts.",
      images: product.imageUrl ? [product.imageUrl] : undefined,
    },
  };
}

export default async function ProductPage({ params }: { params: Promise<{ erp: string }> }) {
  const { erp } = await params;
  const user = await currentUser();
  const product = await prisma.product.findUnique({
    where: { erpNumber: erp },
    include: { listings: { include: { country: true }, orderBy: { countryCode: "asc" } } },
  });
  if (!product) notFound();
  const soldIn = (() => {
    try {
      return JSON.parse(product.soldIn ?? "[]") as string[];
    } catch {
      return [] as string[];
    }
  })();
  const galleryImages = productImageSrcs(product);

  const snapshots = await prisma.snapshot.findMany({
    where: { erpNumber: erp, price: { not: null } },
    orderBy: { takenAt: "asc" },
    take: 500,
  });

  const priced = product.listings.filter((l) => l.currentPrice != null);
  const best = priced.sort((a, b) => a.currentPrice! - b.currentPrice!)[0];
  const tracked = user
    ? await prisma.tracking.findUnique({
        where: { userId_erpNumber: { userId: user.id, erpNumber: erp } },
      })
    : null;
  const historyByCountry = new Map<string, { t: Date; price: number; fxRate: number | null }[]>();
  for (const s of snapshots) {
    const list = historyByCountry.get(s.countryCode) ?? [];
    list.push({ t: s.takenAt, price: s.price!, fxRate: s.fxRate });
    historyByCountry.set(s.countryCode, list);
  }
  const palette = ["#0e62c4", "#d97706", "#178a3e", "#8b5cf6", "#d43f3f", "#0891b2"];
  const chartSeries = [...historyByCountry.entries()]
    .filter(([, pts]) => pts.length >= 1)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, palette.length)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([cc, pts], i) => ({
      cc,
      currency: product.listings.find((l) => l.countryCode === cc)?.currency ?? "EUR",
      color: palette[i % palette.length],
      points: pts.slice(-120),
    }));
  const manuals = await prisma.manual.findMany({
    where: { erpNumber: erp },
    orderBy: { id: "asc" },
  });
  // Preserved copies of the original Lidl page, newest first, grouped per
  // country for the "Archived version" actions in the store-page column.
  const archives = await prisma.pageArchive.findMany({
    where: { erpNumber: erp, status: "success" },
    orderBy: { capturedAt: "desc" },
    take: 100,
  });
  const countryNames = new Map(product.listings.map((l) => [l.countryCode, l.country?.name ?? l.countryCode]));
  const archivesByCountry = new Map<string, ArchiveSnapshot[]>();
  for (const a of archives) {
    const list = archivesByCountry.get(a.countryCode) ?? [];
    list.push({
      id: a.id,
      label: fmtDate(a.capturedAt),
      cc: a.countryCode,
      countryLabel: countryNames.get(a.countryCode) ?? a.countryCode,
      capturedAt: a.capturedAt.toISOString(),
    });
    archivesByCountry.set(a.countryCode, list);
  }
  const fx = await getFxRates();
  let specs: [string, string][] = [];
  try {
    const raw = product.specsEn ?? product.specs;
    const parsed = raw ? (JSON.parse(raw) as { k: string; v: string }[]) : [];
    specs = parsed.map((s) => [s.k, s.v]);
  } catch {}

  return (
    <div style={{ padding: "24px 0" }}>
      <div className="page-back">
        <BackButton fallback="/products" label="Back to products" />
      </div>
      <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
        <Gallery images={galleryImages} title={product.title} />
        <div style={{ flex: 1, minWidth: 280 }}>
          <h1 style={{ margin: "0 0 6px", fontSize: 24 }}>{product.titleEn || product.title}</h1>
          {product.titleEn && product.titleEn !== product.title ? (
            <p style={{ color: "var(--accent)", marginTop: 0, fontWeight: 600 }}>{product.titleEn}</p>
          ) : null}
          <p style={{ color: "var(--muted)", marginTop: 0 }}>
            {product.brandName} · ERP {product.erpNumber} · first seen {fmtDate(product.firstSeen)}
          </p>
          {soldIn.length ? (
            <p style={{ color: "var(--muted)", marginTop: 0, fontSize: 13 }}>
              Sold in (per ParkPrice):{" "}
              {soldIn.map((cc) => (
                <span key={cc} style={{ marginRight: 6 }}>{countryFlag(cc)} {cc}</span>
              ))}
            </p>
          ) : null}
          {best && best.currentPrice != null ? (
            <p className="best-strip">
              {(() => {
                if (best.currentPrice == null) return null;
                const eur = best.currency && fx ? convert(best.currentPrice, best.currency, "EUR", fx) : best.currentPrice;
                const was = best.oldPrice != null && best.currency && fx ? convert(best.oldPrice, best.currency, "EUR", fx) : best.oldPrice;
                return (
                  <>
                    <strong>{eur != null ? fmtEur(eur) : "—"}</strong> best price across {priced.length} countr{priced.length === 1 ? "y" : "ies"} ({countryFlag(best.countryCode)} {best.countryCode})
                    {was != null && was > (eur ?? 0) ? <span style={{ color: "var(--red)" }}> · down from {fmtEur(was)}</span> : null}
                  </>
                );
              })()}
            </p>
          ) : null}
          <div style={{ margin: "10px 0", display: "flex", gap: 10, flexWrap: "wrap" }}>
            <TrackDialog
              erp={erp}
              productTitle={product.title}
              countries={COUNTRIES.filter((c) => c.enabled).map((c) => ({ code: c.code, name: c.name }))}
              signedIn={!!user}
              whatsappReady={!!user?.notifyWhatsapp &&
                !!user?.whatsappPhone &&
                !!user?.whatsappKey}
              emailReady={emailConfigured()}
              existing={
                tracked
                  ? {
                      countryCode: tracked.countryCode,
                      maxPrice: tracked.maxPrice,
                      offerOnly: tracked.offerOnly,
                      onlineOnly: tracked.onlineOnly,
                      notifyEmail: tracked.notifyEmail,
                      notifyWhatsapp: tracked.notifyWhatsapp,
                    }
                  : null
              }
            />
          </div>
        </div>
      </div>

      {(product.descriptionEn || product.description || specs.length) ? (
        <div className="details-block">
          <h2 className="section">Description</h2>
          <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
            {product.descriptionEn || product.description ? (
              <div style={{ flex: 2, minWidth: 260 }}>
                {/* English-only: the original-language text is shown only as a
                    fallback while no translation exists yet. */}
                <DescriptionBox
                  primary={product.descriptionEn || product.description}
                  alt={product.descriptionEn ? null : product.description}
                />
              </div>
            ) : (
              <p style={{ flex: 2, minWidth: 260, margin: 0, color: "var(--muted)" }}>
                No description available yet.
              </p>
            )}
            {specs.length ? (
              <table className="prices specs" style={{ flex: 1, minWidth: 220, alignSelf: "flex-start" }}>
                <tbody>
                  {specs.map(([k, v]) => (
                    <tr key={k}>
                      <td style={{ color: "var(--muted)", whiteSpace: "nowrap" }}>{k}</td>
                      <td>{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
          </div>
        </div>
      ) : null}

      <h2 className="section">Prices by country</h2>
      <div className="table-scroll">
        <table className="prices">
          <thead>
            <tr>
              <th>Country</th>
              <th>Price (EUR)</th>
              <th>Local price</th>
              <th>Was (EUR)</th>
              <th>Stock</th>
              <th>Promo</th>
              <th>Updated</th>
              <th>Store page</th>
            </tr>
          </thead>
          <tbody>
            {product.listings.length === 0 ? (
              <tr>
                <td colSpan={8} className="empty">
                  No price information for this product yet — please check back later, or try another product.
                </td>
              </tr>
            ) : (
              product.listings.map((l) => (
                <tr key={l.id} className={best && l.id === best.id ? "best" : ""}>
                  <td>{countryFlag(l.countryCode)} {l.country?.name ?? l.countryCode}</td>
                  <td className="cell-eur">
                    {l.currentPrice != null && l.currency && fx
                      ? (() => {
                          const eur = convert(l.currentPrice, l.currency, "EUR", fx);
                          return eur != null ? fmtEur(eur) : "—";
                        })()
                      : "—"}
                  </td>
                  <td className="cell-local">
                    {l.currentPrice != null && l.currency && l.currency !== "EUR" ? (
                      fmtLocal(l.currentPrice, l.currency)
                    ) : (
                      <span style={{ color: "var(--muted)" }}>same as EUR</span>
                    )}
                  </td>
                  <td>
                    {l.oldPrice != null && l.currency && fx
                      ? (() => {
                          const eur = convert(l.oldPrice, l.currency, "EUR", fx);
                          return eur != null ? fmtEur(eur) : l.oldPrice.toFixed(2);
                        })()
                      : ""}
                  </td>
                  {/* English text when translated, local-language fallback otherwise */}
                  <td>{l.stockOk ? (l.stockTextEn ?? l.stockText ?? "Available online") : (l.stockTextEn ?? l.stockText) || "Out of stock online"}</td>
                  <td>{l.promoEn ?? (l.promo || "")}</td>
                  <td>{l.priceUpdatedAt ? fmtDate(l.priceUpdatedAt) : ""}</td>
                  <td className="cell-store">
                    {l.url ? (
                      <a
                        href={l.url}
                        target="_blank"
                        rel="noreferrer"
                        title="Official Lidl page — opens in a new tab"
                      >
                        {countryFlag(l.countryCode)} Official page ↗
                      </a>
                    ) : null}
                    {archivesByCountry.get(l.countryCode)?.length ? (
                      <ArchiveLink
                        productTitle={product.titleEn || product.title}
                        snapshots={archivesByCountry.get(l.countryCode)!}
                        latestLabel={archivesByCountry.get(l.countryCode)![0].label}
                        interactive={process.env.ARCHIVE_INTERACTIVE === "1"}
                      />
                    ) : null}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <p style={{ color: "var(--muted)", fontSize: 12, marginTop: 8 }}>
        Lidlr checks Lidl’s online shops. Availability may be delayed and does not confirm stock on a local store
        shelf.
        {archives.length
          ? " “Archived version” opens a preserved copy of the page captured by Lidlr, shown in a pop-up — useful when Lidl has since removed or changed the original."
          : " No archived copy of this store page exists yet — the archive link appears here once one has been captured."}
      </p>

      <h2 className="section">Price history by country</h2>
      <PriceChart series={chartSeries} fx={fx} />

      {manuals.length ? (
        <>
          <h2 className="section">Manuals &amp; downloads</h2>
          <div className="table-scroll">
            <table className="prices manuals">
            <tbody>
              {manuals.map((m) => (
                <tr key={m.id}>
                  <td>
                    {m.title}
                    {m.language ? <span className="badge" style={{ marginLeft: 8 }}>{m.language}</span> : null}
                  </td>
                  <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                    {m.stored ? (
                      <a
                        href={`/view/pdf?url=${encodeURIComponent(`/api/manuals/${m.id}`)}&title=${encodeURIComponent(`${m.title}${m.language ? ` (${m.language})` : ""}`)}`}
                      >
                        View archived manual (PDF)
                      </a>
                    ) : null}
                    {" "}
                    <a href={m.url} target="_blank" rel="noreferrer">
                      Official ↗
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
            </table>
          </div>
          <p style={{ color: "var(--muted)", fontSize: 12 }}>
            The archived copy is stored on this server and stays available even if Lidl removes the original.
          </p>
        </>
      ) : null}
    </div>
  );
}
