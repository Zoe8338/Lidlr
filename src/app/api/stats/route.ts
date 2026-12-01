import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { clientIpFromHeaders, hit, limited429 } from "@/lib/ratelimit";

// Public catalog statistics only. Operational details (recent crawl runs,
// notification counts, internal activity) are deliberately not exposed —
// they belong to the admin dashboard.
export async function GET(req: NextRequest) {
  const limit = hit(`api:stats:${clientIpFromHeaders(req.headers)}`, 120, 60_000);
  if (!limit.ok) return limited429(limit);
  const [products, listings, snapshots, trackings] = await Promise.all([
    prisma.product.count(),
    prisma.listing.count(),
    prisma.snapshot.count(),
    prisma.tracking.count(),
  ]);
  return NextResponse.json({ products, listings, snapshots, trackings });
}
