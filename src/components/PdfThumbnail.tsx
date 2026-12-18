import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { LoaderCircle, TriangleAlert } from "lucide-react"
import { useTranslation } from "react-i18next"

import { HintTooltip } from "@/components/HintTooltip"
import { useNearViewport } from "@/hooks/useNearViewport"
import { usePageBitmap } from "@/hooks/usePageBitmap"
import { useThumbnailCell } from "@/hooks/useThumbnailCell"
import { isOutOfSight, prefersReducedMotion, TURN_MOTION } from "@/lib/motion"
import type { ParkedPreviews } from "@/lib/parkedPreviews"
import {
  dimensionsForRotation,
  heldPixelsTransform,
  MAX_THUMBNAIL_RENDER_WIDTH,
} from "@/lib/pdf"
import type { SelectionModifiers } from "@/lib/thumbnailSelection"
import { cn } from "@/lib/utils"
import { THUMBNAIL_CAPTION_HEIGHT, thumbnailPaper } from "@/lib/viewMode"

// A widened sidebar's row holds many cells; preloading whole rows would queue
// dozens of PDFium renders at once. Keep the window to what is visible.
const THUMBNAIL_ROOT_MARGIN = "0px"

// The sidebar's previews stand in view beside the pages: ranked as this far
// off, they wait for the pages the reader is looking at rather than tie them.
const SIDEBAR_PRIORITY_BIAS = 2000

/** On the square of a paper that holds controls: they show, through
    `PAPER_CONTROLS_SHOWN`, while it is hovered or one of them has the
    keyboard's focus. Not the paper's focus: WebKitGTK can keep a clicked
    paper `:focus-visible`, and its controls would stay up. A property the
    square sets, because `group-has-*` on each control costs Chromium a
    whole-document restyle for every node added anywhere. */
export const PAPER_CONTROLS_HOST =
  "[--paper-controls:0] hover:[--paper-controls:1] has-[[data-page-action]:focus-visible]:[--paper-controls:1]"
export const PAPER_CONTROLS_SHOWN = "opacity-(--paper-controls)"

type PdfThumbnailProps = {
  documentId: number
  intrinsicRotation: number
  isCurrent: boolean
  /** Whether a cut is standing over this page: it is still here, and a paste
      is what would move it. */
  isCut: boolean
  isSelected: boolean
  onSelect: (pageNumber: number, modifiers: SelectionModifiers) => void
  /** The page's size in points, taken apart rather than as a `PdfPageInfo`:
      every structure edit replaces the page list, and cells must compare equal. */
  pageHeight: number
  pageNumber: number
  pageWidth: number
  renderEpoch: number
  /** False once the cell is well away from the view: it gives its pixels back. */
  retainBitmap: boolean
  /** The view's turn, which turns every page at once and snaps. */
  rotation: number
  /** What the paper is to a screen reader: where a click goes. */
  label: string
  /** The number under the paper, where it is not the page's own: a drag's
      preview shows where the page will stand. */
  caption?: number
  /** Controls over the paper, laid out against its box, which follows the
      paper through a turn. */
  overlay?: ReactNode
  /** Controls laid out against the square the paper stands in, which a turn
      leaves standing. */
  cellOverlay?: ReactNode
  /** A sign beside the caption: over the paper it would take the page's
      clicks in its corner, where its checkbox sits. */
  mark?: ReactNode
  /** Where the preview's pixels wait, under `parkKey`, while an edit has its
      page out of the document. */
  parked?: ParkedPreviews
  parkKey?: number
}

/** A preview that selects rather than reads — no text layer, so a long column
    stays cheap. It never answers to `data-page-number`, which finds the pages
    the viewer shows. Its page menu belongs to `PageThumbnails`. */
export function PdfThumbnail({
  documentId,
  intrinsicRotation,
  isCurrent,
  isCut,
  isSelected,
  onSelect,
  pageHeight,
  pageNumber,
  pageWidth,
  renderEpoch,
  retainBitmap,
  rotation,
  label,
  caption,
  overlay,
  cellOverlay,
  mark,
  parked,
  parkKey,
}: PdfThumbnailProps) {
  const { t } = useTranslation()
  const { cell, renderCell } = useThumbnailCell()
  const wrapperRef = useRef<HTMLButtonElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const spinRef = useRef<HTMLDivElement>(null)
  const isNearViewport = useNearViewport(wrapperRef, THUMBNAIL_ROOT_MARGIN)
  const page = { height: pageHeight, rotation: intrinsicRotation, width: pageWidth }
  const isPage = (other: typeof page) =>
    other.height === pageHeight &&
    other.width === pageWidth &&
    other.rotation === intrinsicRotation
  // The page as the canvas holds it. The paper takes the page's new size at
  // once, as the layout around it does; until the replacement is painted,
  // these pixels are turned and fitted to it rather than stretched.
  const [paintedPage, setPaintedPage] = useState(page)
  const shownPageRef = useRef(paintedPage)

  const { hasRendered, renderFailed } = usePageBitmap({
    canvasRef,
    command: "render_pdf_page_thumbnail",
    documentId,
    isNearViewport,
    maxRenderWidth: MAX_THUMBNAIL_RENDER_WIDTH,
    mimeType: "image/webp",
    // The canvas was replaced in this same task, already turned by PDFium:
    // drop the held turn before the browser can show it turned twice. A
    // render of an older epoch, landing before its effect is cleaned up,
    // still holds the old geometry.
    onPaint: (_, paintedEpoch) => {
      if (!isPage(paintedPage) && paintedEpoch === renderEpoch) {
        flushSync(() => setPaintedPage(page))
      }
    },
    pageHeight,
    pageNumber,
    pageWidth,
    parked,
    parkKey,
    priorityBias: SIDEBAR_PRIORITY_BIAS,
    renderEpoch,
    retainBitmap,
    // The bitmap is drawn upright and a turn keeps the thumbnail's scale, so its
    // upright width serves every rotation and a turn needs no fresh render. The
    // page as it now measures, not as last painted: this sizes the replacement.
    rotation: 0,
    targetWidth: thumbnailPaper({ height: pageHeight, width: pageWidth }, renderCell).width,
  })

  // With no bitmap on show no pixels need the old geometry: the next paint
  // then lands upright, not turned a second time until React catches up.
  if (!hasRendered && !isPage(paintedPage)) {
    setPaintedPage(page)
  }

  useLayoutEffect(() => {
    const previous = shownPageRef.current
    shownPageRef.current = {
      height: pageHeight,
      rotation: intrinsicRotation,
      width: pageWidth,
    }
    const paper = wrapperRef.current
    const spinner = spinRef.current
    // Only a page's own turn spins; the view's snaps.
    const turn = ((intrinsicRotation - previous.rotation + 540) % 360) - 180

    if (
      !hasRendered ||
      !turn ||
      !paper ||
      !spinner ||
      prefersReducedMotion() ||
      isOutOfSight(paper)
    ) {
      return
    }

    // Relative, so the replacement landing mid-turn — already turned by PDFium,
    // its static transform dropping the turn — carries on the same spin.
    const spin = spinner.animate(
      [{ transform: `rotate(${-turn}deg)` }, { transform: "rotate(0deg)" }],
      TURN_MOTION,
    )
    // The view's turn snaps, leaving the old footprint at the turn standing now.
    const oldPaper = thumbnailPaper(
      dimensionsForRotation(rotation, previous.width, previous.height),
      cell,
    )
    const newPaper = thumbnailPaper(dimensionsForRotation(rotation, pageWidth, pageHeight), cell)
    const resize = paper.animate(
      [
        { height: `${oldPaper.height}px`, width: `${oldPaper.width}px` },
        { height: `${newPaper.height}px`, width: `${newPaper.width}px` },
      ],
      TURN_MOTION,
    )

    return () => {
      spin.cancel()
      resize.cancel()
    }
  }, [cell, hasRendered, intrinsicRotation, pageHeight, pageWidth, rotation])

  // The view's turn swaps the paper's footprint around the upright bitmap.
  const paperSize = thumbnailPaper(dimensionsForRotation(rotation, pageWidth, pageHeight), cell)
  // Pixels painted before an edit turned or resized the page: a turn keeps the
  // scale, so they fit exactly once turned along; a resize letterboxes them.
  const preview = thumbnailPaper(paintedPage, cell)

  const paperBox = (
    <div className="relative">
      {/* A page that could not be drawn says so instead: the paper is a white
          card with a warning in it, and the reason is what a hover owes it.
          Otherwise the caption speaks: hundreds of tooltips would slow every
          long document. */}
      <HintTooltip
        label={renderFailed ? t("viewer.pageError", { pageNumber: caption ?? pageNumber }) : undefined}
      >
        <button
          aria-current={isCurrent ? "page" : undefined}
          aria-label={label}
          aria-pressed={isSelected}
          className={cn(
            "relative block scroll-mt-5 bg-white shadow-md outline-none ring-1 ring-black/10 transition-shadow hover:ring-2 hover:ring-foreground/30 focus-visible:ring-3 focus-visible:ring-ring/50",
            // The current page keeps its marker, faded: the selection is the
            // louder voice.
            isCurrent && "ring-2 ring-primary/40 hover:ring-primary/40",
            // Offset from the page, so the ring reads against the page's own
            // white even when the theme paints the ring light. The last page
            // clicked keeps focus, and WebKitGTK may show its focus ring, which
            // would grey that one page out of the selection's.
            isSelected &&
              "ring-2 ring-primary ring-offset-2 ring-offset-zinc-200/70 hover:ring-primary focus-visible:ring-2 focus-visible:ring-primary dark:ring-offset-zinc-950",
          )}
          data-thumbnail-page={pageNumber}
          data-rotation={rotation}
          onClick={(event) =>
            onSelect(pageNumber, {
              range: event.shiftKey,
              toggle: event.ctrlKey || event.metaKey,
            })
          }
          ref={wrapperRef}
          style={{ height: paperSize.height, width: paperSize.width }}
          type="button"
        >
          <div className="absolute inset-0" ref={spinRef}>
            <div
              className="absolute"
              style={{
                height: preview.height,
                left: "50%",
                top: "50%",
                transform: `translate(-50%, -50%) ${heldPixelsTransform(paintedPage.rotation, intrinsicRotation + rotation, preview, paperSize)}`,
                width: preview.width,
              }}
            >
              <canvas
                className="block h-full w-full"
                data-painted-rotation={paintedPage.rotation}
                data-rendered={hasRendered}
                height={1}
                ref={canvasRef}
                width={1}
              />
            </div>
          </div>
          {!hasRendered && !renderFailed ? (
            <span className="absolute inset-0 grid place-items-center bg-white text-zinc-400">
              {/* Only where a render is on its way: every spinning icon is
                  style and paint work each frame, and a long document's previews
                  would otherwise spin hundreds of them out of sight. */}
              {isNearViewport ? (
                <LoaderCircle className="size-4 animate-spin" />
              ) : null}
            </span>
          ) : null}
          {renderFailed ? (
            <span className="absolute inset-0 grid place-items-center bg-white text-zinc-500">
              <TriangleAlert className="size-4" />
            </span>
          ) : null}
        </button>
      </HintTooltip>
      {overlay}
    </div>
  )

  return (
    <div
      className={cn(
        "group/thumb flex flex-col items-center transition-opacity",
        // Faded, the way a file manager marks a cut: the page is still here,
        // and a paste is what moves it.
        isCut && "opacity-45",
      )}
      data-cut={isCut ? "" : undefined}
    >
      {/* As wide and tall as every paper's long side, which a turn keeps:
          portrait and landscape pages line up in rows, and a turn moves no
          other page and none of the square's own controls. */}
      <div
        className={cn(
          "relative grid place-items-center",
          (overlay || cellOverlay) && PAPER_CONTROLS_HOST,
        )}
        style={{ height: cell, width: cell }}
      >
        {paperBox}
        {cellOverlay}
      </div>
      <span
        className={cn(
          "flex items-end gap-1 font-mono text-xs tabular-nums",
          isCurrent ? "font-semibold text-foreground" : "text-muted-foreground",
        )}
        data-thumbnail-caption={pageNumber}
        style={{ height: THUMBNAIL_CAPTION_HEIGHT }}
      >
        {mark}
        {caption ?? pageNumber}
      </span>
    </div>
  )
}
