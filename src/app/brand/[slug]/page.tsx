import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { CatalogView } from "@/components/CatalogView";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const brand = await prisma.brand.findUnique({ where: { slug } });
  if (!brand) return { title: "Brand — Lidlr" };
  return {
    title: `${brand.name} products — Lidlr`,
    description: `All tracked Lidl ${brand.name} products with per-country EUR prices, price history and availability.`,
  };
}

export default async function BrandPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const brand = await prisma.brand.findUnique({ where: { slug } });
  if (!brand) notFound();
  const sp = await searchParams;
  return (
    <CatalogView
      searchParams={sp}
      preset={{ brandSlug: brand.slug, heading: `${brand.name} products` }}
    />
  );
}
