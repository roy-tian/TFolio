import { useTranslation } from "react-i18next"

import { PageNumberField } from "@/components/PageNumberField"
import { useCurrentPage, type CurrentPage } from "@/hooks/useCurrentPage"
import { sheetNumber, type PaddingSheet } from "@/lib/padding"

type PageStatusProps = {
  currentPage: CurrentPage
  onSubmit: (value: string) => void
  padding: readonly PaddingSheet[]
  pageCount: number
}

/** The one part of the status bar that follows scrolling, so the only part
    that re-renders as the reader crosses into another page. */
export function PageStatus({ currentPage, onSubmit, padding, pageCount }: PageStatusProps) {
  const { t } = useTranslation()
  const current = sheetNumber(useCurrentPage(currentPage), padding)
  const total = pageCount + padding.length
  const status = t("statusBar.pageStatus", { current, total })

  return (
    <div
      aria-label={status}
      className="flex items-center gap-1.5 font-mono text-sm tabular-nums"
      data-slot="page-status"
      role="group"
    >
      <PageNumberField
        currentPage={current}
        onSubmit={onSubmit}
      />
      <span className="text-muted-foreground">/</span>
      <span>{total}</span>
      <span aria-live="polite" className="sr-only">
        {status}
      </span>
    </div>
  )
}
