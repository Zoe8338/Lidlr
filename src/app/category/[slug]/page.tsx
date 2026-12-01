import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { CatalogView } from "@/components/CatalogView";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const category = await prisma.category.findUnique({ where: { slug } });
  if (!category) return { title: "Category — Lidlr" };
  return {
    title: `${category.name} — Lidlr`,
    description: `All tracked Lidl ${category.name.toLowerCase()} products across European shops, with per-country EUR prices and filters.`,
  };
}

export default async function CategoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const category = await prisma.category.findUnique({ where: { slug } });
  if (!category) notFound();
  const sp = await searchParams;
  return (
    <CatalogView
      searchParams={sp}
      preset={{ categorySlug: category.slug, heading: category.name }}
    />
  );
}
