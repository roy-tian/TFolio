import { useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"
import { LoaderCircle, TriangleAlert } from "lucide-react"

import { useDebouncedValue } from "@/hooks/useDebouncedValue"
import { usePageBitmap } from "@/hooks/usePageBitmap"
import { prefersReducedMotion } from "@/lib/motion"
import { releaseCanvas } from "@/lib/parkedPreviews"
import {
  dimensionsForRotation,
  MAX_RENDER_WIDTH,
  MIN_PAGE_OUTPUT_SCALE,
  type PdfPageInfo,
} from "@/lib/pdf"

type PagePeekProps = {
  caption: number
  documentId: number
  onDismiss: () => void
  page: PdfPageInfo
  pageNumber: number
  renderEpoch: number
  source: HTMLElement
}

function fitWidth(page: PdfPageInfo) {
  return Math.min(window.innerWidth - 48, (window.innerHeight - 48) * page.width / page.height)
}

export function PagePeek({
  caption,
  documentId,
  onDismiss,
  page,
  pageNumber,
  renderEpoch,
  source,
}: PagePeekProps) {
  const { t } = useTranslation()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const paperRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLCanvasElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const animations = useRef<Animation[]>([])
  const [width, setWidth] = useState(() => fitWidth(page))
  const { hasRendered, renderFailed } = usePageBitmap({
    canvasRef,
    command: "render_pdf_page",
    documentId,
    isNearViewport: true,
    maxRenderWidth: MAX_RENDER_WIDTH,
    mimeType: "image/png",
    minOutputScale: MIN_PAGE_OUTPUT_SCALE,
    pageHeight: page.height,
    pageNumber,
    pageWidth: page.width,
    priorityBias: -1,
    renderEpoch,
    rotation: 0,
    targetWidth: useDebouncedValue(width, 150),
  })

  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    const paper = paperRef.current!
    const canvas = canvasRef.current!
    const preview = previewRef.current!
    const thumbnail = source.querySelector("canvas")

    // The thumbnail may still be showing its previous bitmap turned by CSS.
    // drawImage copies only the pixels, so carry that turn into the snapshot.
    if (thumbnail && thumbnail.width > 1 && thumbnail.height > 1) {
      const turn = (page.rotation - Number(thumbnail.dataset.paintedRotation) + 360) % 360
      const size = dimensionsForRotation(turn, thumbnail.width, thumbnail.height)
      preview.width = size.width
      preview.height = size.height
      const context = preview.getContext("2d")!

      context.translate(size.width / 2, size.height / 2)
      context.rotate(turn * Math.PI / 180)
      context.drawImage(thumbnail, -thumbnail.width / 2, -thumbnail.height / 2)
    }

    dialog.showModal()
    const resize = () => setWidth(fitWidth(page))
    window.addEventListener("resize", resize)

    if (!prefersReducedMotion()) {
      const from = source.getBoundingClientRect()
      const to = paper.getBoundingClientRect()
      const x = from.left + from.width / 2 - to.left - to.width / 2
      const y = from.top + from.height / 2 - to.top - to.height / 2
      const transform = `translate(${x}px, ${y}px) scale(${from.width / to.width})`
      // Hold the first frame after reversing until React unmounts the dialog.
      // Otherwise the full-size preview can flash back into view.
      const timing = { duration: 180, easing: "ease-out", fill: "backwards" } as const

      animations.current = [
        paper.animate([{ transform }, { transform: "none" }], timing),
        dialog.animate([{ opacity: 0 }, { opacity: 1 }], timing),
      ]
    }

    return () => {
      window.removeEventListener("resize", resize)
      for (const animation of animations.current) {
        animation.cancel()
      }
      animations.current = []
      dialog.close()
      releaseCanvas(canvas)
    }
  }, [page, source])

  const dismiss = () => {
    const [motion] = animations.current
    if (!motion) {
      onDismiss()
      return
    }

    // Reverse even a partly finished entrance. Keep the modal up until the
    // paper lands, so another click cannot reach a page control underneath.
    if (!motion.onfinish) {
      motion.onfinish = onDismiss
      for (const animation of animations.current) {
        animation.reverse()
      }
    }
  }

  return createPortal(
    <dialog
      aria-label={t("viewer.pagePeek", { pageNumber: caption })}
      className="fixed inset-0 m-0 size-full max-h-none max-w-none cursor-zoom-out overflow-hidden border-0 bg-black/35 p-0 outline-none backdrop:bg-transparent open:grid open:place-items-center"
      data-slot="page-peek"
      onCancel={(event) => {
        event.preventDefault()
        dismiss()
      }}
      onClick={dismiss}
      onKeyDown={(event) => {
        event.stopPropagation()
        event.preventDefault()
        if (!event.repeat && (event.key === "Escape" || event.key === " ")) {
          dismiss()
        }
      }}
      ref={dialogRef}
      role="dialog"
    >
      <div
        className="relative bg-white shadow-2xl"
        ref={paperRef}
        style={{ aspectRatio: page.width / page.height, width }}
      >
        <canvas className="absolute inset-0 size-full object-contain" ref={previewRef} />
        <canvas
          className="absolute inset-0 size-full"
          data-rendered={hasRendered}
          ref={canvasRef}
        />
        {renderFailed ? (
          <span className="absolute inset-0 grid place-items-center text-destructive" role="alert">
            <TriangleAlert aria-label={t("viewer.pageError", { pageNumber: caption })} />
          </span>
        ) : !hasRendered && !source.querySelector("canvas[data-rendered='true']") ? (
          <LoaderCircle className="absolute inset-0 m-auto animate-spin text-zinc-400" />
        ) : null}
      </div>
    </dialog>,
    document.body,
  )
}
