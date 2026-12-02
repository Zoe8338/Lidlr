import { prisma } from "./db.ts";
import { decryptSecret } from "./auth.ts";
import { sendMail } from "./mail.ts";
import { siteUrl } from "./site.ts";
import { productAlertEmail, type ProductAlertKind } from "./email/templates.ts";
import { resolveLang } from "./email/i18n.ts";
import { productImageSrcs } from "./images.ts";
import { COUNTRIES } from "./lidl/catalog.ts";

type Delivery = { emailed: boolean; whatsapp: boolean };

const CC_SET = new Set(COUNTRIES.map((c) => c.code));
const CURRENCY_RE = /\b(EUR|PLN|CZK|HUF|RON|BGN|SEK|DKK|NOK|CHF|GBP)\b/;
const PRICE_PAIR_RE = /([0-9]+[.,][0-9]{2})\s*→\s*([0-9]+[.,][0-9]{2})/;

function parseMoney(s: string): number | null {
  const n = Number(s.replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

// The crawler/leaflet jobs write human-readable English messages; the email
// layer re-derives structured data from them (and from the product row) so
// alerts can render as product cards without changing the notification model.
function kindOf(message: string): ProductAlertKind {
  if (message.startsWith("Price drop")) return "price_drop";
  if (message.startsWith("Back in stock")) return "restock";
  if (message.startsWith("In the leaflet") || message.startsWith("New promo")) return "on_sale";
  return "generic";
}

function countryOf(message: string): string | null {
  const m = message.match(/\bin ([A-Z]{2})\b/);
  return m && CC_SET.has(m[1]) ? m[1] : null;
}

function pricesOf(message: string): { previous: number | null; current: number | null } {
  const pair = message.match(PRICE_PAIR_RE);
  if (pair) return { previous: parseMoney(pair[1]), current: parseMoney(pair[2]) };
  const single = message.match(/at ([0-9]+[.,][0-9]{2})/);
  return { previous: null, current: single ? parseMoney(single[1]) : null };
}

function currencyOf(message: string): string | null {
  return message.match(CURRENCY_RE)?.[1] ?? null;
}

// Prefer the app-served archived copy (absolute URL on the public site);
// fall back to the original Lidl HTTPS URL. Never expose internal paths.
function emailImageUrl(p: {
  imageUrl?: string | null;
  images?: string | null;
  storedImages?: string | null;
}): string | null {
  const [src] = productImageSrcs(p);
  if (!src) {
    return p.imageUrl && /^https:\/\//i.test(p.imageUrl) ? p.imageUrl : null;
  }
  return `${siteUrl()}${src}`;
}

export async function deliverPendingNotifications(): Promise<{ sent: number; failed: number }> {
  const events = await prisma.notification.findMany({
    where: { emailed: false, whatsapp: false },
    include: { user: true, product: true },
    orderBy: { createdAt: "asc" },
    take: 100,
  });
  let sent = 0;
  let failed = 0;
  for (const n of events) {
    const delivery: Delivery = { emailed: false, whatsapp: false };
    const link = n.erpNumber ? `${siteUrl()}/products/${n.erpNumber}` : siteUrl();
    if (n.viaEmail) {
      const lang = resolveLang(n.user.language);
      const kind = kindOf(n.message);
      const country = countryOf(n.message);
      const parsed = pricesOf(n.message);

      const card = {
        erpNumber: n.erpNumber,
        title: n.product ? (n.product.titleEn || n.product.title) : n.title,
        brand: n.product?.brandName ?? null,
        imageUrl: n.product ? emailImageUrl(n.product) : null,
        country,
        currency: currencyOf(n.message),
        currentPrice: parsed.current,
        previousPrice: parsed.previous,
        availability: kind === "restock" ? ("available" as const) : null,
        promo: kind === "on_sale" ? n.message.replace(/^New promo in [A-Z]{2}: /, "") : null,
        lastChecked: n.product?.lastSeen ?? n.createdAt,
      };

      // Enrich from the listing when we can pin the storefront: its currency
      // and current price are authoritative over the parsed message text.
      if (n.product && country) {
        const listing = await prisma.listing.findUnique({
          where: { erpNumber_countryCode: { erpNumber: n.product.erpNumber, countryCode: country } },
          select: { currentPrice: true, currency: true, oldPrice: true, stockTextEn: true, stockText: true },
        });
        if (listing) {
          if (listing.currentPrice != null) card.currentPrice = listing.currentPrice;
          if (listing.oldPrice != null && card.previousPrice == null) card.previousPrice = listing.oldPrice;
          card.currency = listing.currency ?? card.currency;
        }
      }

      const msg = productAlertEmail(kind, card, {
        lang,
        siteUrl: siteUrl(),
        manageUrl: `${siteUrl()}/alerts`,
        supportEmail: process.env.SUPPORT_EMAIL || process.env.MAIL_FROM || process.env.ALERT_FROM_EMAIL || null,
      });
      delivery.emailed = await sendMail(n.user.email, msg.subject, msg.text, msg.html, {
        headers: { "List-Unsubscribe": `<${siteUrl()}/alerts>` },
      });
    }
    const whatsappKey = decryptSecret(n.user.whatsappKey);
    if (n.viaWhatsapp && n.user.notifyWhatsapp && n.user.whatsappPhone && whatsappKey) {
      delivery.whatsapp = await sendWhatsapp(
        n.user.whatsappPhone,
        whatsappKey,
        `Lidlr: ${n.title}\n${n.message}`,
      );
    }
    await prisma.notification.update({
      where: { id: n.id },
      data: { emailed: n.viaEmail ? delivery.emailed : true, whatsapp: delivery.whatsapp },
    });
    if (delivery.emailed || delivery.whatsapp) sent++;
    else failed++;
  }
  return { sent, failed };
}

// WhatsApp delivery via CallMeBot's free personal gateway.
// Each user registers their number once with @CallMeBot to get a personal key.
async function sendWhatsapp(phone: string, key: string, text: string): Promise<boolean> {
  try {
    const u = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}&apikey=${encodeURIComponent(key)}&text=${encodeURIComponent(text.slice(0, 900))}`;
    const r = await fetch(u, { method: "GET", signal: AbortSignal.timeout(10000) });
    return r.ok;
  } catch {
    return false;
  }
}
