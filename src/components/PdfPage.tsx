import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { invoke } from "@tauri-apps/api/core"
import { LoaderCircle, TriangleAlert } from "lucide-react"
import { useTranslation } from "react-i18next"

import { RectDraftOverlay } from "@/components/RectDraftOverlay"
import { TextNotePreview } from "@/components/TextNotePreview"
import { useNearViewport, ViewportHoldContext } from "@/hooks/useNearViewport"
import { usePageBitmap } from "@/hooks/usePageBitmap"
import { useSelectionBands } from "@/hooks/useSelectionBands"
import type { RectDraft } from "@/hooks/useRectTool"
import type { TextNotePreview as HeldNote } from "@/hooks/useTextNoteTool"
import { cachedPageText, rememberPageText } from "@/lib/pageText"
import { distanceFromView, pageWork } from "@/lib/pageWork"
import {
  dimensionsForRotation,
  heldPixelsTransform,
  MAX_RENDER_WIDTH,
  MIN_PAGE_OUTPUT_SCALE,
  MIN_PAGE_RENDER_WIDTH,
  type PdfPageInfo,
  type PdfSearchMatch,
  type PdfTextSpan,
} from "@/lib/pdf"
import { pageDisplayWidth, POINT_TO_PX } from "@/lib/zoom"
import { searchHighlightRects } from "@/lib/searchHighlightGeometry"
import { buildTextLayer } from "@/lib/textLayerBuild"
import { registerPageRuns, registerTextPage, textPageLayout } from "@/lib/textSelectionPage"

// Stable, so a page awaiting its text does not redo memos and registration.
const NO_TEXT_SPANS: PdfTextSpan[] = []
// Spans follow the view more closely than the surface, whose 800px lead is
// for the bitmap: see `buildTextLayer` for what a page's spans cost.
const TEXT_LAYER_MARGIN = "200px 0px"

type IndexedSearchMatch = {
  index: number
  match: PdfSearchMatch
}

type PdfPageProps = {
  activeSearchIndex: number | null
  caption: number
  documentId: number
  /** Live and released rectangles awaiting this page's pixels: its own only. */
  drafts: RectDraft[]
  pageLabel: (caption: number) => string
  /** Written notes awaiting this page's pixels: its own only. */
  notes: HeldNote[]
  onPagePaint: (pageNumber: number, renderEpoch: number) => void
  page: PdfPageInfo
  pageNumber: number
  renderEpoch: number
  /** Viewer-level settled zoom used only to choose the bitmap resolution. */
  renderScale: number
  searchMatches: IndexedSearchMatch[]
  textEpoch: number
  /** The app's own select-all stands: its bands paint here, not per-span. */
  textSelectAll: boolean
  rotation: number
  scale: number
}

type PdfPageSurfaceProps = {
  activeSearchIndex: number | null
  caption: number
  documentId: number
  drafts: RectDraft[]
  notes: HeldNote[]
  onPagePaint: (pageNumber: number, renderEpoch: number) => void
  footprintHeight: number
  footprintWidth: number
  page: PdfPageInfo
  pageNumber: number
  renderEpoch: number
  renderWidth: number
  rotation: number
  searchMatches: IndexedSearchMatch[]
  textEpoch: number
  textSelectAll: boolean
  /** Near enough to the view, or holding the selection, to want its spans. */
  textWanted: boolean
}

/** Exists only around the viewport: leaving a page releases its canvas backing
    store, extracted text, and annotation preview instead of retaining them. */
const PdfPageSurface = memo(function PdfPageSurface({
  activeSearchIndex,
  caption,
  documentId,
  drafts,
  notes,
  onPagePaint,
  footprintHeight,
  footprintWidth,
  page,
  pageNumber,
  renderEpoch,
  renderWidth,
  rotation,
  searchMatches,
  textEpoch,
  textSelectAll,
  textWanted,
}: PdfPageSurfaceProps) {
  const { t } = useTranslation()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  // Null until extraction settles: search hits wait for the rows they level
  // to rather than drawing ink-tight first and then growing to full height.
  const [loadedSpans, setLoadedSpans] = useState<PdfTextSpan[] | null>(null)
  const textSpans = loadedSpans ?? NO_TEXT_SPANS
  const textLayerRef = useRef<HTMLDivElement>(null)
  const [spansRegistered, setSpansRegistered] = useState(0)
  // The page as the canvas holds it. The surface takes a turned page's size at
  // once; until the replacement is painted, these pixels are turned and fitted
  // to it rather than stretched.
  const [paintedPage, setPaintedPage] = useState(page)
  const holdsPage =
    paintedPage.width === page.width &&
    paintedPage.height === page.height &&
    paintedPage.rotation === page.rotation

  const { bitmapRevision, hasRendered, renderFailed } = usePageBitmap({
    canvasRef,
    command: "render_pdf_page",
    documentId,
    // The whole surface is virtualised; if it is mounted, it is near enough to
    // render. This keeps the bitmap hook free of a second observer/state gate.
    isNearViewport: true,
    maxRenderWidth: MAX_RENDER_WIDTH,
    mimeType: "image/png",
    minOutputScale: MIN_PAGE_OUTPUT_SCALE,
    onPaint: (paintedNumber, paintedEpoch) => {
      // The canvas was replaced in this same task, already turned by PDFium:
      // drop the held turn before the browser can show it turned twice. A
      // render of an older epoch, landing before its effect is cleaned up,
      // still holds the old geometry.
      if (!holdsPage && paintedEpoch === renderEpoch) {
        flushSync(() => setPaintedPage(page))
      }
      onPagePaint(paintedNumber, paintedEpoch)
    },
    pageHeight: page.height,
    pageNumber,
    pageWidth: page.width,
    renderEpoch,
    rotation,
    targetWidth:
      renderWidth > 0
        ? Math.round(Math.max(MIN_PAGE_RENDER_WIDTH, renderWidth))
        : 0,
  })

  useEffect(() => {
    const cached = cachedPageText(documentId, pageNumber, textEpoch)

    if (cached) {
      setLoadedSpans(cached)
      return
    }

    let cancelled = false
    const leaving = new AbortController()
    // A text epoch means these spans no longer describe the page's selectable
    // content; do not leave stale runs clickable while PDFium extracts anew.
    setLoadedSpans(null)

    // Just behind its own page's render, ahead of any page further away.
    void pageWork
      .schedule(
        () =>
          invoke<PdfTextSpan[]>("extract_pdf_page_text", {
            documentId,
            pageNumber,
          }),
        {
          priority: () => distanceFromView(surfaceRef.current) + 1,
          signal: leaving.signal,
        },
      )
      .then((spans) => {
        rememberPageText(documentId, pageNumber, textEpoch, spans)

        if (!cancelled) {
          setLoadedSpans(spans)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadedSpans([])
        }
      })

    return () => {
      cancelled = true
      leaving.abort()
    }
  }, [documentId, pageNumber, textEpoch])

  // Ahead of the bands' effect, which reads them for a page taken in whole.
  useLayoutEffect(() => {
    const element = surfaceRef.current?.closest("[data-page-number]")
    if (element && loadedSpans) return registerPageRuns(element, loadedSpans)
  }, [loadedSpans])

  // Spans are in the page's unrotated space; for 90°/270° the dimensions are
  // swapped and the layer itself is rotated to line back up with the bitmap.
  const { height: layoutHeight, width: layoutWidth } = dimensionsForRotation(
    page.rotation,
    page.width,
    page.height,
  )

  useEffect(() => {
    const layer = textLayerRef.current

    if (!layer || !textWanted) {
      return
    }

    let unregister: (() => void) | undefined
    const build = buildTextLayer(layer, textSpans, (spans) => {
      unregister = registerTextPage(layer, textSpans, spans)
      const selection = window.getSelection()

      // A selection already spanning the page takes in spans built inside its
      // range without a selectionchange, so the bands must be told. With none
      // there are no bands, and re-rendering the surface would buy nothing.
      if (selection && !selection.isCollapsed && selection.containsNode(layer, true)) {
        setSpansRegistered((count) => count + 1)
      }
    })
    // Pointer events precede the mousedown a selection starts from, so a
    // press on a page still being built selects from all of its spans.
    layer.addEventListener("pointerdown", build.finish)

    return () => {
      layer.removeEventListener("pointerdown", build.finish)
      unregister?.()
      build.release()
    }
  }, [hasRendered, textSpans, textWanted])

  const pageLayerStyle = {
    height: `${(layoutHeight / page.height) * 100}%`,
    left: "50%",
    top: "50%",
    transform: `translate(-50%, -50%) rotate(${page.rotation}deg)`,
    width: `${(layoutWidth / page.width) * 100}%`,
  }
  const heldCanvasStyle = holdsPage
    ? undefined
    : {
        height: paintedPage.height,
        left: "50%",
        position: "absolute" as const,
        top: "50%",
        transform: `translate(-50%, -50%) ${heldPixelsTransform(paintedPage.rotation, page.rotation, paintedPage, page)}`,
        width: paintedPage.width,
      }
  const positionedSearchRects = useMemo(() => {
    if (!loadedSpans) return []
    const layout = textPageLayout(loadedSpans)
    return searchMatches.flatMap(({ index, match }) =>
      searchHighlightRects(match.rects, layout).map((rect, rectIndex) => ({
        height: `${(rect.height / layoutHeight) * 100}%`,
        index,
        key: `${index}-${rectIndex}`,
        left: `${(rect.left / layoutWidth) * 100}%`,
        top: `${(rect.top / layoutHeight) * 100}%`,
        width: `${(rect.width / layoutWidth) * 100}%`,
      })),
    )
  }, [layoutHeight, layoutWidth, loadedSpans, searchMatches])
  const selectionBands = useSelectionBands({
    anchorRef: surfaceRef,
    page,
    rotation,
    selectAll: textSelectAll,
    spans: textSpans,
    spansRegistered,
  })

  return (
    <>
      <div
        className="absolute"
        ref={surfaceRef}
        style={{
          height: `${(page.height / footprintHeight) * 100}%`,
          left: "50%",
          top: "50%",
          transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
          width: `${(page.width / footprintWidth) * 100}%`,
        }}
      >
        {/* Constant so React never resizes it: usePageBitmap owns the size,
            and resizing keeps the transferred bitmap while `width` stops
            naming it. */}
        <canvas
          className="block h-full w-full"
          data-rendered={hasRendered}
          height={1}
          ref={canvasRef}
          style={heldCanvasStyle}
          width={1}
        />
        {notes.length > 0 ? (
          <div className="pointer-events-none absolute" style={pageLayerStyle}>
            {notes.map((note) => (
              <TextNotePreview
                key={note.id}
                layoutHeight={layoutHeight}
                layoutWidth={layoutWidth}
                note={note}
              />
            ))}
          </div>
        ) : null}
        {hasRendered && positionedSearchRects.length > 0 ? (
          <div
            aria-hidden
            className="pdf-search-layer"
            style={pageLayerStyle}
          >
            {positionedSearchRects.map((rect) => (
              <span
                data-active={rect.index === activeSearchIndex}
                data-search-match={rect.index}
                key={rect.key}
                style={{
                  height: rect.height,
                  left: rect.left,
                  top: rect.top,
                  width: rect.width,
                }}
              />
            ))}
          </div>
        ) : null}
        {hasRendered && selectionBands.length > 0 ? (
          <div
            aria-hidden
            className="pdf-selection-layer"
            style={pageLayerStyle}
          >
            {selectionBands.map((band, index) => (
              <span
                key={index}
                style={{
                  height: `${(band.height / layoutHeight) * 100}%`,
                  left: `${(band.left / layoutWidth) * 100}%`,
                  top: `${(band.top / layoutHeight) * 100}%`,
                  width: `${(band.width / layoutWidth) * 100}%`,
                }}
              />
            ))}
          </div>
        ) : null}
        {hasRendered && textSpans.length > 0 ? (
          // Filled by `buildTextLayer`: React owns none of the spans, so it
          // never reconciles a fragmented page's thousands. What a press on
          // them offers is the viewer's own menu (`ViewerMenu`).
          <div className="pdf-text-layer select-text" ref={textLayerRef} style={pageLayerStyle} />
        ) : null}
      </div>
      {!hasRendered && !renderFailed ? (
        <div className="absolute inset-0 grid place-items-center bg-white text-zinc-400">
          <LoaderCircle className="size-5 animate-spin" />
        </div>
      ) : null}
      {renderFailed ? (
        <div className="absolute inset-0 grid place-items-center bg-white p-6 text-center text-sm text-zinc-500">
          <span className="flex flex-col items-center gap-2">
            <TriangleAlert className="size-5" />
            {t("viewer.pageError", { pageNumber: caption })}
          </span>
        </div>
      ) : null}
      {drafts.map((draft) => (
        <RectDraftOverlay
          draft={draft}
          key={draft.id}
          pageWidth={page.width}
          rotation={rotation}
          sourceCanvasRef={canvasRef}
          sourceRevision={bitmapRevision}
        />
      ))}
    </>
  )
})

export const PdfPage = memo(function PdfPage({
  activeSearchIndex,
  caption,
  documentId,
  drafts,
  pageLabel,
  notes,
  onPagePaint,
  page,
  pageNumber,
  renderEpoch,
  renderScale,
  rotation,
  scale,
  searchMatches,
  textEpoch,
  textSelectAll,
}: PdfPageProps) {
  const wrapperRef = useRef<HTMLDivElement>(null)
  const hold = useContext(ViewportHoldContext)
  const isNearViewport = useNearViewport(wrapperRef, "800px 0px", {
    hold,
    retainSelection: true,
  })
  const textWanted = useNearViewport(wrapperRef, TEXT_LAYER_MARGIN, {
    hold,
    retainSelection: true,
  })

  // User rotation spins the whole page clockwise on top of the bitmap's own
  // rotation, so a 90°/270° page swaps the footprint it takes in the column.
  const { height: footprintHeight, width: footprintWidth } =
    dimensionsForRotation(rotation, page.width, page.height)
  const displayWidth = pageDisplayWidth(page, rotation, scale)
  const targetRenderWidth = footprintWidth * POINT_TO_PX * renderScale
  const surfaceScale = displayWidth / footprintWidth

  return (
    <div
      aria-label={pageLabel(caption)}
      className="relative shrink-0 scroll-mt-5 overflow-hidden bg-white shadow-md ring-1 ring-black/10"
      data-page-number={pageNumber}
      data-rotation={rotation}
      ref={wrapperRef}
      style={{ aspectRatio: footprintWidth / footprintHeight, width: displayWidth }}
    >
      {isNearViewport ? (
        <div
          className="absolute left-0 top-0 origin-top-left"
          data-pdf-page-surface
          // Fixed page coordinates avoid laying out every text span on resize.
          // Canvas, selection, search and draft marks share the same transform.
          style={{
            height: footprintHeight,
            transform: `scale3d(${surfaceScale}, ${surfaceScale}, 1)`,
            width: footprintWidth,
          }}
        >
          <PdfPageSurface
            activeSearchIndex={activeSearchIndex}
            caption={caption}
            documentId={documentId}
            drafts={drafts}
            notes={notes}
            onPagePaint={onPagePaint}
            footprintHeight={footprintHeight}
            footprintWidth={footprintWidth}
            page={page}
            pageNumber={pageNumber}
            renderEpoch={renderEpoch}
            renderWidth={targetRenderWidth}
            rotation={rotation}
            searchMatches={searchMatches}
            textEpoch={textEpoch}
            textSelectAll={textSelectAll}
            textWanted={textWanted}
          />
        </div>
      ) : null}
    </div>
  )
})
