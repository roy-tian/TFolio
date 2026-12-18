import { ChevronLeft, ChevronRight, LoaderCircle, TriangleAlert } from "lucide-react"
import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { WatermarkPreview } from "@/components/WatermarkPreview"
import { Button } from "@/components/ui/button"
import { usePageBitmap } from "@/hooks/usePageBitmap"
import type { RenderEpochs } from "@/lib/annotations"
import { NO_PADDING, sheetNumber } from "@/lib/padding"
import {
  MAX_THUMBNAIL_RENDER_WIDTH,
  type PdfDocumentInfo,
  type PdfPageInfo,
} from "@/lib/pdf"
import type { WatermarkConfig } from "@/lib/watermark"

function PageThumbnail({
  caption,
  documentId,
  page,
  pageNumber,
  renderEpoch,
}: {
  caption: number
  documentId: number
  page: PdfPageInfo
  pageNumber: number
  renderEpoch: number
}) {
  const { t } = useTranslation()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const { hasRendered, renderFailed } = usePageBitmap({
    canvasRef,
    command: "render_pdf_watermark_preview",
    documentId,
    isNearViewport: true,
    maxRenderWidth: MAX_THUMBNAIL_RENDER_WIDTH,
    mimeType: "image/webp",
    pageHeight: page.height,
    pageNumber,
    pageWidth: page.width,
    renderEpoch,
    rotation: 0,
    targetWidth: 224,
  })

  return (
    <>
      <canvas
        aria-label={t("viewer.pageLabel", { pageNumber: caption })}
        className="absolute inset-0 size-full"
        data-testid="watermark-thumbnail"
        data-ready={hasRendered}
        ref={canvasRef}
        role="img"
      />
      {renderFailed ? (
        <div
          className="absolute inset-0 flex items-center justify-center bg-white text-destructive"
          role="alert"
        >
          <TriangleAlert
            aria-label={t("viewer.pageError", { pageNumber: caption })}
            className="size-5"
          />
        </div>
      ) : !hasRendered ? (
        <div
          className="absolute inset-0 flex items-center justify-center bg-white text-muted-foreground"
          role="status"
        >
          <LoaderCircle
            aria-label={t("watermark.previewLoading")}
            className="size-5 animate-spin"
          />
        </div>
      ) : null}
    </>
  )
}

export type DocumentWatermarkPreviewProps = {
  config: WatermarkConfig
  document: PdfDocumentInfo
  initialPage: number
  renderEpochs: RenderEpochs
}

export function DocumentWatermarkPreview({
  config,
  document,
  initialPage,
  renderEpochs,
}: DocumentWatermarkPreviewProps) {
  const { t } = useTranslation()
  const [selectedPage, setSelectedPage] = useState(initialPage)
  const pageNumber = Math.max(1, Math.min(selectedPage, document.pages.length))
  const page = document.pages[pageNumber - 1]
  const padding = document.padding ?? NO_PADDING
  const caption = sheetNumber(pageNumber, padding)

  if (!page) {
    return null
  }

  // Centred by the row, not by a translate: a pressed button's own
  // `translate-y-px` would replace it and drop the button from under the
  // pointer, losing the click. Nor does a press move it at all.
  const buttonClass =
    "pointer-events-auto rounded-full shadow-md active:not-aria-[haspopup]:translate-y-0"

  return (
    <div className="flex flex-col gap-2">
      <div className="group/preview relative" data-testid="watermark-page-preview">
        <WatermarkPreview
          config={config}
          page={page}
          placeholder={t("watermark.previewPlaceholder")}
        >
          {/* Remount for each page so an in-flight render cannot paint the
              previous page beneath the new page's watermark geometry. */}
          <PageThumbnail
            caption={caption}
            documentId={document.id}
            key={`${document.id}:${pageNumber}`}
            page={page}
            pageNumber={pageNumber}
            renderEpoch={renderEpochs[pageNumber] ?? 0}
          />
        </WatermarkPreview>
        {document.pages.length > 1 ? (
          // Its own `focus-within`, as it holds the preview's only controls:
          // `group-focus-within` compiles to `:focus-within *`, for which
          // WebKit restyles the whole document on every focus change anywhere.
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-between px-2 opacity-0 transition-opacity group-hover/preview:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            <Button
              aria-label={t("watermark.previousPage")}
              className={buttonClass}
              data-testid="watermark-previous-page"
              disabled={pageNumber === 1}
              onClick={() => setSelectedPage(pageNumber - 1)}
              size="icon-sm"
              type="button"
              variant="outline"
            >
              <ChevronLeft />
            </Button>
            <Button
              aria-label={t("watermark.nextPage")}
              className={buttonClass}
              data-testid="watermark-next-page"
              disabled={pageNumber === document.pages.length}
              onClick={() => setSelectedPage(pageNumber + 1)}
              size="icon-sm"
              type="button"
              variant="outline"
            >
              <ChevronRight />
            </Button>
          </div>
        ) : null}
      </div>
      <p
        aria-live="polite"
        className="text-center text-xs text-muted-foreground"
        data-testid="watermark-page-number"
      >
        {t("watermark.previewPage", {
          page: caption,
          total: document.pages.length + padding.length,
        })}
      </p>
    </div>
  )
}
