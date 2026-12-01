import { NextRequest } from "next/server";
import fs from "node:fs";
import { prisma } from "@/lib/db";
import { leafletPdfPath, validateCountryCode, validateId } from "@/lib/paths";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const numericId = Number(id);
  if (!Number.isInteger(numericId) || numericId <= 0) return new Response("Bad id", { status: 400 });

  const leaflet = await prisma.leaflet.findUnique({ where: { id: numericId } });
  if (!leaflet || !leaflet.pdfStored) return new Response("Not archived", { status: 404 });

  // Stored IDs are validated before they ever touch the filesystem: a legacy
  // row containing traversal characters 404s instead of escaping the archive.
  let file: string;
  try {
    file = leafletPdfPath(validateCountryCode(leaflet.countryCode), validateId(leaflet.flyerId, "flyer id"));
  } catch {
    return new Response("Not archived", { status: 404 });
  }
  if (!fs.existsSync(file)) return new Response("Archived file missing", { status: 410 });

  const buf = fs.readFileSync(file);
  const safeName = `${leaflet.countryCode}-${leaflet.flyerId}`.replace(/[^A-Za-z0-9_-]/g, "_");
  return new Response(new Uint8Array(buf), {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="lidlr-${safeName}.pdf"`,
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    },
  });
}
