import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { fetchLeaflets } from "@/lib/leaflets";
import { hit } from "@/lib/ratelimit";
import { COUNTRIES } from "@/lib/lidl/catalog";
import { parseLeafletsBody } from "@/lib/crawlValidation";

const SECRET = process.env.CRAWL_SECRET;

// Fail closed, same policy as /api/crawl: without a configured CRAWL_SECRET
// this ingestion endpoint refuses to run. A key scoped "leaflets" is the
// least-privilege alternative to the shared crawl secret.
function authorized(req: NextRequest): boolean {
  if (!SECRET || SECRET.length < 16) return false;
  const given = req.headers.get("x-crawl-secret");
  if (!given) return false;
  const a = createHash("sha256").update(SECRET).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

async function apiKeyAuth(req: NextRequest): Promise<string | null> {
  const auth = req.headers.get("authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) return null;
  const { verifyApiKey } = await import("@/lib/apikeys");
  const key = await verifyApiKey(m[1].trim(), "leaflets");
  return key ? `key:${key.id}` : null;
}

export async function POST(req: NextRequest) {
  const authName = (await apiKeyAuth(req)) ?? (authorized(req) ? "secret" : null);
  if (!authName) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const limit = hit(`api:leaflets:${authName}`, 10, 60_000);
  if (!limit.ok) {
    return NextResponse.json({ error: "rate limited" }, { status: 429, headers: { "retry-after": String(limit.retryAfterSec) } });
  }

  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > 64 * 1024) return NextResponse.json({ ok: false, error: "body too large" }, { status: 400 });

  let raw = "";
  try {
    raw = await req.text();
  } catch {
    return NextResponse.json({ ok: false, error: "unreadable body" }, { status: 400 });
  }

  const parsed = parseLeafletsBody(raw, COUNTRIES.map((c) => c.code));
  if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  const body = parsed.body;

  try {
    const summary = await fetchLeaflets({
      countries: body.all ? undefined : body.countries,
      downloadPdf: body.downloadPdf,
    });
    return NextResponse.json({ ok: true, summary });
  } catch {
    console.error("[api/leaflets] fetch failed");
    return NextResponse.json({ ok: false, error: "leaflet fetch failed" }, { status: 500 });
  }
}
