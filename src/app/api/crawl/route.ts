import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { hit } from "@/lib/ratelimit";
import { runCrawl, evaluateTrackings } from "@/lib/lidl/crawler";
import { deliverPendingNotifications } from "@/lib/notify";
import { fetchLeaflets, evaluateLeafletOffers } from "@/lib/leaflets";
import { fetchManuals } from "@/lib/manuals";
import { BRANDS, COUNTRIES } from "@/lib/lidl/catalog";
import { parseCrawlBody } from "@/lib/crawlValidation";

const SECRET = process.env.CRAWL_SECRET;

// Scope: this credential authorizes product crawling (+ its alerting and the
// leaflet/manual sub-operations requested in the body). The leaflet-only
// endpoint /api/leaflets additionally accepts keys scoped "leaflets", and
// /api/crawl keys may be issued with scope "crawl" only — one credential
// never automatically authorizes unrelated administrative operations.

// Fail closed: machine-to-machine ingestion is disabled unless a strong
// CRAWL_SECRET is configured. Never run jobs on unauthenticated requests.
function authorized(req: NextRequest): boolean {
  if (!SECRET || SECRET.length < 16) return false;
  const given = req.headers.get("x-crawl-secret");
  if (!given) return false;
  const a = createHash("sha256").update(SECRET).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

// Alternative auth: an admin-created API key (Authorization: Bearer …) with the
// "crawl" scope. Verified by SHA-256 hash lookup; rate-limited per key.
async function apiKeyAuth(req: NextRequest): Promise<string | null> {
  const auth = req.headers.get("authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) return null;
  const { verifyApiKey } = await import("@/lib/apikeys");
  const key = await verifyApiKey(m[1].trim(), "crawl");
  return key ? `key:${key.id}` : null;
}

// Single expensive crawl at a time, process-wide: overlapping crawls would
// hammer Lidl and thrash SQLite. (Global so dev hot-reload can't reset it.)
const g = globalThis as typeof globalThis & { __lidlrCrawlBusy?: boolean };
const CRAWL_TIMEOUT_MS = Number(process.env.CRAWL_TIMEOUT_MS || 30 * 60_000);

function bad(error: string, status = 400) {
  // Only the short validation reason is returned; internal errors never leak.
  return NextResponse.json({ ok: false, error }, { status });
}

export async function POST(req: NextRequest) {
  const authName = (await apiKeyAuth(req)) ?? (authorized(req) ? "secret" : null);
  if (!authName) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // Every authentication method is rate-limited — including CRAWL_SECRET,
  // which used to bypass the limiter entirely.
  const limit = hit(`api:crawl:${authName}`, 10, 60_000);
  if (!limit.ok) {
    return NextResponse.json({ error: "rate limited" }, { status: 429, headers: { "retry-after": String(limit.retryAfterSec) } });
  }

  // Body size is capped before parsing: Content-Length when present, then the
  // raw text length is re-checked inside the validator.
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > 64 * 1024) return bad("body too large");

  let raw = "";
  try {
    raw = await req.text();
  } catch {
    return bad("unreadable body");
  }

  const parsed = parseCrawlBody(raw, COUNTRIES.map((c) => c.code), BRANDS.map((b) => b.slug));
  if (!parsed.ok) return bad(parsed.error);
  const body = parsed.body;

  if (g.__lidlrCrawlBusy) {
    return NextResponse.json({ ok: false, error: "a crawl is already running — try again later" }, { status: 409 });
  }
  g.__lidlrCrawlBusy = true;
  try {
    // Hard execution timeout: the cooperative shouldStop flag stops the crawl
    // at the next country checkpoint even if it would otherwise run forever.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
    }, CRAWL_TIMEOUT_MS);

    try {
      const summary = await runCrawl({
        countries: body.all ? undefined : body.countries,
        brands: body.brands,
        maxItemsPerBrand: body.maxItemsPerBrand,
        source: `api:${authName}`,
        shouldStop: () => timedOut,
      });
      let notifications = 0;
      if (body.alerts) {
        notifications = await evaluateTrackings();
        await deliverPendingNotifications();
      }
      let leafletSummary = null;
      let leafletNotifications = 0;
      if (body.leaflets) {
        leafletSummary = await fetchLeaflets({ countries: body.all ? undefined : body.countries, shouldStop: () => timedOut });
        leafletNotifications = await evaluateLeafletOffers();
        await deliverPendingNotifications();
      }
      let manualSummary = null;
      if (body.manuals) {
        manualSummary = await fetchManuals({ countries: body.all ? undefined : body.countries });
      }
      return NextResponse.json({
        ok: true,
        summary,
        notifications,
        leaflets: leafletSummary,
        leafletNotifications,
        manuals: manualSummary,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Generic failure only — crawl internals (URLs, DNS, stack traces) are
    // logged server-side, never returned to the client.
    console.error("[api/crawl] crawl failed");
    return NextResponse.json({ ok: false, error: "crawl failed" }, { status: 500 });
  } finally {
    g.__lidlrCrawlBusy = false;
  }
}
