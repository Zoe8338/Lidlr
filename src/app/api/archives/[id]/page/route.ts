import { loadArchivedPage } from "@/lib/archives";
import { hit, limited429, clientIpFromHeaders } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

// Serves one archived Lidl product page (sanitized, script-free SSR HTML).
//
// Isolation model: the response carries `Content-Security-Policy: sandbox`
// WITHOUT allow-same-origin, so even though this route lives on the Lidlr
// origin, the browser renders the document with an opaque origin. Archived
// content therefore cannot touch Lidlr cookies, sessions or APIs. Combined
// with capture-time sanitizing (no scripts, iframes, forms or redirects) and
// the iframe used with sandbox="" in the viewers, archived markup is inert.
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const limit = hit(`archives:${clientIpFromHeaders(req.headers)}`, 120, 60_000);
  if (!limit.ok) return limited429(limit);

  const { id } = await params;
  const page = await loadArchivedPage(id);
  if (!page) {
    return new Response("Archive not available", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" },
    });
  }

  return new Response(page.html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // sandbox: opaque origin (no allow-same-origin, no allow-scripts) — the
      // document cannot execute scripts or reach any Lidlr origin state.
      "content-security-policy":
        "sandbox; default-src 'none'; img-src https: data:; style-src https: data: 'unsafe-inline'; font-src https: data:; media-src https: data:",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
      "content-disposition": "inline",
      "x-robots-tag": "noindex",
    },
  });
}
