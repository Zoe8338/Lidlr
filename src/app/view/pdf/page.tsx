import Link from "next/link";
import { headers } from "next/headers";
import { BackButton } from "@/components/BackButton";

export const metadata = { title: "PDF viewer" };

export default async function PdfViewPage({
  searchParams,
}: {
  searchParams: Promise<{ url?: string; title?: string }>;
}) {
  const { url, title } = await searchParams;
  const sameOrigin = !!url && url.startsWith("/") && !url.startsWith("//");
  const src = sameOrigin ? url : null;

  // Mobile browsers (iOS Safari, Android Chrome) don't render PDFs inside
  // <object> — they just show a blank frame. Offer a full-screen open button
  // there instead of a dead viewer.
  const ua = (await headers()).get("user-agent") ?? "";
  const mobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua);

  return (
    <div className="pdf-viewer">
      <div className="pdf-bar">
        <BackButton fallback="/" label="Back" />
        <div className="pdf-title">{title || "PDF"}</div>
        {src ? (
          <a className="button ghost pdf-open" href={src} target="_blank" rel="noreferrer">
            Open in new tab &nearr;
          </a>
        ) : null}
      </div>
      {src ? (
        mobile ? (
          <div className="card pdf-mobile-card">
            <div className="media-pdf">
              <em>PDF</em>
              {title || "Document"}
            </div>
            <p className="meta" style={{ margin: "10px 0" }}>
              Mobile browsers can&apos;t display PDFs inside this page. Open the document in a
              browser tab or your PDF reader app:
            </p>
            <a className="button" href={src} target="_blank" rel="noreferrer">
              Open PDF &nearr;
            </a>
          </div>
        ) : (
          <object data={src} type="application/pdf" className="pdf-frame" aria-label={title || "PDF document"}>
            <div className="notice">
              Your browser can&apos;t display PDFs inline on this device.{" "}
              <a href={src} target="_blank" rel="noreferrer">
                Open the PDF in a new tab &nearr;
              </a>
            </div>
          </object>
        )
      ) : (
        <div className="empty">
          No PDF specified. <Link href="/">Go home</Link>
        </div>
      )}
    </div>
  );
}
