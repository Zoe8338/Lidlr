import { loadArchivedPage } from "@/lib/archives";
import { hit, limited429, clientIpFromHeaders } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

// Serves one archived Lidl product page (sanitized snapshot HTML).
//
// Isolation model: the response carries `Content-Security-Policy: sandbox`
// WITHOUT allow-same-origin, so even though this route lives on the Lidlr
// origin, the browser renders the document with an opaque origin. Archived
// content therefore cannot touch Lidlr cookies, sessions or APIs. The viewer
// iframes add sandbox="" (or sandbox="allow-scripts") on top.
//
// ARCHIVE_INTERACTIVE=1: snapshots keep the page's own scripts so galleries
// work like the live site. The CSP then grants allow-scripts + script/connect
// sources but keeps the sandbox opaque-origin and sets form-action 'none' and
// no allow-forms/allow-popups/allow-top-navigation, so archived pages can
// never submit orders, sign in or open windows. Snapshots captured with
// scripts stay inert when served with ARCHIVE_INTERACTIVE off: the strict
// sandbox denies script execution regardless of stored markup.
const INTERACTIVE = process.env.ARCHIVE_INTERACTIVE === "1";

const CSP_STATIC =
  "sandbox; default-src 'none'; img-src https: data:; style-src https: data: 'unsafe-inline'; font-src https: data:; media-src https: data:";
const CSP_INTERACTIVE =
  "sandbox allow-scripts; default-src 'none'; script-src https: data:; img-src https: data:; style-src https: data: 'unsafe-inline'; font-src https: data:; media-src https: data:; connect-src https:; form-action 'none'; frame-ancestors *";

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
      "content-security-policy": INTERACTIVE ? CSP_INTERACTIVE : CSP_STATIC,
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
      "content-disposition": "inline",
      "x-robots-tag": "noindex",
    },
  });
}
