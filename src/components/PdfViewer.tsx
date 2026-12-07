"use client";

import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";

// Client-side PDF renderer used by /view/pdf (leaflets, manuals, media
// files). Mobile browsers and installed-PWA webviews have no inline PDF
// viewer, so the document is rendered onto a canvas with pdf.js — one page
// at a time. Default mode is "fit page": the whole page is scaled to fit
// inside the available viewing area (width AND height) so a leaflet page is
// visible in full without scrolling; "fit width" and manual zoom (a
// multiplier over the fit-page scale, 50%–300%) allow close reading.
// Everything loads lazily: the pdf.js bundle is only fetched when this
// component mounts, so the rest of the app never pays for it.
const MAX_DPR = 2;
const ZOOM_STEP = 0.25;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;

type FitMode = "page" | "width" | "custom";

const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(z.toFixed(2))));

export function PdfViewer({ src, title }: { src: string; title: string }) {
  const wrapRef = useRef<HTMLDivElement | null>(null); // .pdfjs-wrap
  const scrollRef = useRef<HTMLDivElement | null>(null); // .pdfjs-scroll
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null);
  const renderSeq = useRef(0);
  // Intrinsic (scale: 1) dimensions of the page currently rendered, so the
  // toolbar can seed "custom" zoom from the fit-page scale without re-querying.
  const baseRef = useRef<{ width: number; height: number } | null>(null);
  const lastScaleRef = useRef(0);
  const [numPages, setNumPages] = useState(0);
  const [page, setPage] = useState(1);
  const [mode, setMode] = useState<FitMode>("page");
  // Custom zoom as a multiplier over the current fit-page scale.
  const [zoom, setZoom] = useState(1);
  // Content-box size of the scrolling viewer area (padding excluded).
  const [size, setSize] = useState({ w: 0, h: 0 });
  // Measured height of the whole viewer so the scroll area gets a definite
  // height and the page itself never scrolls (fallback: CSS calc).
  const [viewerH, setViewerH] = useState<number | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setNumPages(0);
    setPage(1);
    setMode("page");
    setZoom(1);
    baseRef.current = null;
    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
        pdfjs.GlobalWorkerOptions.workerSrc = "/api/pdf-worker";
        const doc = await pdfjs.getDocument({ url: src }).promise;
        if (cancelled) {
          void doc.destroy();
          return;
        }
        docRef.current = doc;
        setNumPages(doc.numPages);
        setStatus("ready");
      } catch {
        if (!cancelled) setStatus("error");
      }
    })();
    return () => {
      cancelled = true;
      docRef.current?.destroy().catch(() => null);
      docRef.current = null;
    };
  }, [src]);

  // Track BOTH width and height of the viewing area (window resizes, device
  // rotation, viewport changes) so the fit scale can be recalculated.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (!r) return;
      const w = Math.floor(r.width);
      const h = Math.floor(r.height);
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Give the viewer its definite height: everything from the top of the
  // viewer down to the bottom of the viewport, minus the page footer (and
  // mobile bottom-nav body padding) so the page itself never scrolls.
  useEffect(() => {
    const measure = () => {
      const wrap = wrapRef.current;
      if (!wrap) return;
      const top = wrap.getBoundingClientRect().top;
      if (top <= 0) return; // page is scrolled — keep the previous height
      const footer = document.querySelector("footer.site");
      let reserve = 24;
      if (footer) {
        const style = getComputedStyle(footer);
        reserve =
          footer.getBoundingClientRect().height +
          (parseFloat(style.marginTop) || 0) +
          (parseFloat(style.marginBottom) || 0);
      }
      const bodyPad = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
      setViewerH(Math.max(300, Math.floor(window.innerHeight - top - reserve - bodyPad)));
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("orientationchange", measure);
    window.visualViewport?.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("orientationchange", measure);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, []);

  useEffect(() => {
    const doc = docRef.current;
    const canvas = canvasRef.current;
    if (status !== "ready" || !doc || !canvas || !size.w || !size.h) return;
    const seq = ++renderSeq.current;
    let disposed = false;
    (async () => {
      try {
        const pdfPage = await doc.getPage(page);
        if (disposed || seq !== renderSeq.current) return;
        const base = pdfPage.getViewport({ scale: 1 });
        baseRef.current = { width: base.width, height: base.height };
        const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
        const fitPage = Math.min(size.w / base.width, size.h / base.height);
        const scale =
          mode === "width" ? size.w / base.width : mode === "custom" ? fitPage * zoom : fitPage;
        const safeScale = Math.max(0.05, scale);
        lastScaleRef.current = safeScale;
        const viewport = pdfPage.getViewport({ scale: safeScale });
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        // Explicit CSS size: the bitmap is dpr-scaled, the layout size is the
        // CSS-pixel viewport size (no max-width clamping — larger-than-area
        // renders must overflow into the scroll container, not shrink).
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        // Cancel any render still in flight before starting a new one.
        renderTaskRef.current?.cancel();
        const task = pdfPage.render({
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        renderTaskRef.current = task;
        await task.promise;
      } catch (err) {
        // Cancelled renders (fast page flips / resizes / mode switches) are
        // expected noise; anything else would have set the error state at
        // document load, so stays silent here.
        const name = (err as { name?: string } | null)?.name;
        if (name !== "RenderingCancelledException" && !disposed) throw err;
      }
    })();
    return () => {
      disposed = true;
      renderTaskRef.current?.cancel();
    };
  }, [status, page, mode, zoom, size]);

  // Entering custom zoom from a fit mode keeps the current visual size
  // continuous: seed from the last rendered scale relative to fit-page.
  const startCustom = (dir: 1 | -1) => {
    const base = baseRef.current;
    const fitPage =
      base && size.w && size.h ? Math.min(size.w / base.width, size.h / base.height) : null;
    let current: number;
    if (mode === "custom") current = zoom;
    else if (fitPage) current = (lastScaleRef.current || fitPage) / fitPage;
    else current = 1;
    setMode("custom");
    setZoom(clampZoom(current + dir * ZOOM_STEP));
  };

  const zoomLabel =
    mode === "custom" ? `${Math.round(zoom * 100)}%` : mode === "page" ? "Fit page" : "Fit width";

  return (
    <div className="pdfjs-wrap" ref={wrapRef} style={viewerH != null ? { height: viewerH } : undefined}>
      <div className="pdfjs-nav">
        <button
          className="button ghost"
          type="button"
          disabled={status !== "ready" || page <= 1}
          onClick={() => setPage((p) => Math.max(1, p - 1))}
        >
          ‹ Prev
        </button>
        <span className="pdfjs-pages">
          {status === "loading"
            ? "Loading PDF…"
            : status === "error"
              ? title || "PDF"
              : `Page ${page} of ${numPages}`}
        </span>
        <button
          className="button ghost"
          type="button"
          disabled={status !== "ready" || page >= numPages}
          onClick={() => setPage((p) => Math.min(numPages, p + 1))}
        >
          Next ›
        </button>
        <div className="pdfjs-modes" role="group" aria-label="Viewing mode">
          <button
            type="button"
            className={`pdfjs-mode ${mode === "page" ? "active" : ""}`}
            aria-pressed={mode === "page"}
            disabled={status !== "ready"}
            onClick={() => setMode("page")}
          >
            Fit page
          </button>
          <button
            type="button"
            className={`pdfjs-mode ${mode === "width" ? "active" : ""}`}
            aria-pressed={mode === "width"}
            disabled={status !== "ready"}
            onClick={() => setMode("width")}
          >
            Fit width
          </button>
        </div>
        <span className="pdfjs-zoom">
          <button
            className="button ghost"
            type="button"
            aria-label="Zoom out"
            disabled={status !== "ready" || (mode === "custom" && zoom <= ZOOM_MIN)}
            onClick={() => startCustom(-1)}
          >
            −
          </button>
          <span className="pdfjs-zoom-label" aria-live="polite">
            {status === "ready" ? zoomLabel : ""}
          </span>
          <button
            className="button ghost"
            type="button"
            aria-label="Zoom in"
            disabled={status !== "ready" || (mode === "custom" && zoom >= ZOOM_MAX)}
            onClick={() => startCustom(1)}
          >
            +
          </button>
        </span>
      </div>
      <div ref={scrollRef} className="pdfjs-scroll">
        {status === "ready" ? (
          <canvas ref={canvasRef} className="pdfjs-canvas" aria-label={title || "PDF document"} />
        ) : null}
        {status === "loading" ? <div className="empty">Loading PDF…</div> : null}
        {status === "error" ? (
          <div className="empty">
            The PDF could not be displayed.{" "}
            <a href={src} target="_blank" rel="noreferrer">
              Open it directly ↗
            </a>
          </div>
        ) : null}
      </div>
    </div>
  );
}
