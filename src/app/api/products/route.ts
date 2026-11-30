import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { BRANDS } from "@/lib/lidl/catalog";
import { clientIpFromHeaders, hit, limited429 } from "@/lib/ratelimit";

export async function GET(req: NextRequest) {
  const limit = hit(`api:products:${clientIpFromHeaders(req.headers)}`, 120, 60_000);
  if (!limit.ok) return limited429(limit);

  const sp = req.nextUrl.searchParams;
  const q = (sp.get("q") || "").slice(0, 120);
  const brand = sp.get("brand") || "";
  const family = BRANDS.find((b) => b.family === brand);
  if (brand && !family) {
    return NextResponse.json({ error: "unknown brand" }, { status: 400 });
  }
  const brandSlugs = family ? BRANDS.filter((b) => b.family === brand).map((b) => b.slug) : undefined;
  const takeRaw = Number(sp.get("take") || 24);
  const take = Number.isInteger(takeRaw) ? Math.min(100, Math.max(1, takeRaw)) : 24;

  const products = await prisma.product.findMany({
    where: {
      removed: false,
      ...(brandSlugs ? { brandSlug: { in: brandSlugs } } : {}),
      ...(q ? { title: { contains: q } } : {}),
    },
    include: { listings: true },
    orderBy: { lastSeen: "desc" },
    take,
  });

  return NextResponse.json({ count: products.length, products });
}
