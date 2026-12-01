import Link from "next/link";
import { convert, fmtEur, fmtLocal, getFxRates, type FxRates } from "@/lib/fx";
import { countryFlag } from "@/lib/format";

export type CardProduct = {
  erpNumber: string;
  title: string;
  titleEn?: string | null;
  imageUrl?: string | null;
  brandName?: string | null;
  // archived/app-proxied image URLs take precedence over imageUrl
  imageSrcs?: string[];
};

export type CardListing = {
  countryCode: string;
  currentPrice: number | null;
  // EUR-normalised copies written at crawl/backfill time; conversion via the
  // current fx rates is only a fallback for rows written before these existed
  currentPriceEur?: number | null;
  oldPrice?: number | null;
  oldPriceEur?: number | null;
  currency?: string | null;
  stockOk: boolean;
  promo?: string | null;
  promoEn?: string | null;
};

export async function ProductCard({ product, listing }: { product: CardProduct; listing?: CardListing }) {
  const local = listing?.currentPrice ?? null;
  const eur =
    listing?.currentPriceEur != null
      ? listing.currentPriceEur
      : listing?.currentPrice != null && listing.currency && listing.currency !== "EUR"
        ? convert(listing.currentPrice, listing.currency, "EUR", (await getFxRates()) as FxRates)
        : listing?.currentPrice ?? null;
  const eurWas =
    listing?.oldPriceEur != null
      ? listing.oldPriceEur
      : listing?.oldPrice != null && listing.currency && listing.currency !== "EUR"
        ? convert(listing.oldPrice, listing.currency, "EUR", (await getFxRates()) as FxRates)
        : null;

  const img = product.imageSrcs?.[0] ?? product.imageUrl ?? null;
  return (
    <Link href={`/products/${product.erpNumber}`} className="card">
      {img ? <img src={img} alt={product.titleEn ?? product.title} loading="lazy" /> : null}
      <div className="title">
        {product.titleEn && product.titleEn !== product.title ? (
          <span className="title-en">{product.titleEn}</span>
        ) : (
          product.title
        )}
        {product.titleEn && product.titleEn !== product.title ? (
          <span className="title-orig">{product.title}</span>
        ) : null}
      </div>
      {listing && local != null ? (
        <div className="price-line">
          <span className="price">{eur != null ? fmtEur(eur) : `${local.toFixed(2)} ${listing.currency ?? ""}`}</span>
          {eurWas ? <span className="old">{fmtEur(eurWas)}</span> : listing.oldPrice ? <span className="old">{listing.oldPrice.toFixed(2)}</span> : null}
        </div>
      ) : listing ? (
        <div className="meta">price n/a</div>
      ) : null}
      {listing && listing.currency && listing.currency !== "EUR" && local != null ? (
        <div className="meta local-price">
          in {countryFlag(listing.countryCode)} {listing.countryCode}: {fmtLocal(local, listing.currency)}
          {listing.oldPrice ? ` · was ${listing.oldPrice.toFixed(2)}` : ""}
        </div>
      ) : null}
      <div className="meta">
        <span className={`badge ${listing && !listing.stockOk ? "out" : listing?.promo ? "deal" : ""}`}>
          {listing ? (listing.stockOk ? `${countryFlag(listing.countryCode)} ${listing.countryCode}` : "out of stock") : product.brandName || ""}
        </span>
        {listing?.promo ? <span className="meta"> {listing.promoEn ?? listing.promo}</span> : null}
      </div>
    </Link>
  );
}
