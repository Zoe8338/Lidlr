"use client";

import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";

// Client-side PDF renderer used by /view/pdf (leaflets, manuals, media
// files). Mobile browsers and installed-PWA webviews have no inline PDF
// viewer, so the document is rendered onto a canvas with pdf.js — one page at
// a time, sized to the container width (with pinch-free zoom buttons).
// Everything loads lazily: the pdf.js bundle is only fetched when this
// component mounts, so the rest of the app never pays for it.
const MAX_DPR = 2;
const ZOOM_STEP = 0.25;
const ZOOM_MIN = 1;
const ZOOM_MAX = 3;

export function PdfViewer({ src, title }: { src: string; title: string }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const renderSeq = useRef(0);
  const [numPages, setNumPages] = useState(0);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setNumPages(0);
    setPage(1);
    setZoom(1);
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

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0]?.contentRect.width ?? 0);
      if (w > 0) setWidth(w);
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [status]);

  useEffect(() => {
    const doc = docRef.current;
    const canvas = canvasRef.current;
    if (status !== "ready" || !doc || !canvas || !width) return;
    const seq = ++renderSeq.current;
    let cancelled = false;
    (async () => {
      try {
        const pdfPage = await doc.getPage(page);
        if (cancelled || seq !== renderSeq.current) return;
        const base = pdfPage.getViewport({ scale: 1 });
        const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
        const viewport = pdfPage.getViewport({ scale: (width / base.width) * zoom });
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        await pdfPage.render({
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        }).promise;
      } catch {
        // cancelled renders (fast page flips / resizes) are expected noise
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [status, page, zoom, width, numPages]);

  return (
    <div className="pdfjs-wrap">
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
        <span className="pdfjs-zoom">
          <button
            className="button ghost"
            type="button"
            aria-label="Zoom out"
            disabled={status !== "ready" || zoom <= ZOOM_MIN}
            onClick={() => setZoom((z) => Math.max(ZOOM_MIN, Number((z - ZOOM_STEP).toFixed(2))))}
          >
            −
          </button>
          <button
            className="button ghost"
            type="button"
            aria-label="Zoom in"
            disabled={status !== "ready" || zoom >= ZOOM_MAX}
            onClick={() => setZoom((z) => Math.min(ZOOM_MAX, Number((z + ZOOM_STEP).toFixed(2))))}
          >
            +
          </button>
        </span>
      </div>
      <div ref={wrapRef} className="pdfjs-scroll">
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
