import { RotateCwSquare } from "lucide-react"
import { useTranslation } from "react-i18next"

import { PageStatus } from "@/components/PageStatus"
import { StatusBar, StatusBarDivider } from "@/components/StatusBar"
import { ToolbarTooltip } from "@/components/ToolbarTooltip"
import { ViewModeToggle } from "@/components/ViewModeToggle"
import { ZoomControls } from "@/components/ZoomControls"
import { Button } from "@/components/ui/button"
import type { CurrentPage } from "@/hooks/useCurrentPage"
import type { GridSize } from "@/hooks/useGridSize"
import type { useZoom } from "@/hooks/useZoom"
import type { PaddingSheet } from "@/lib/padding"
import type { ViewMode } from "@/lib/viewMode"

type ViewerControlsProps = {
  bookApplies: boolean
  /** The page grid lies over the reading view, which it shows the pages of
      as the file has them, at no scale of the view's: the zoom's place in the
      bar sizes its cells (`gridSize`) instead. */
  gridShown: boolean
  gridSize: GridSize
  onChangeViewMode: (mode: ViewMode) => void
  onRotate: () => void
  onShowGrid: () => void
  page: {
    count: number
    current: CurrentPage
    onSubmit: (value: string) => void
    padding: readonly PaddingSheet[]
  }
  viewMode: ViewMode
  zoom: ReturnType<typeof useZoom>
}

/** The status bar under the viewer: where the reader is on the left, how the
    pages are looked at — layout, zoom, turn — on the right, leaving the title
    bar to what they edit. */
export function ViewerControls({
  bookApplies,
  gridShown,
  gridSize,
  onChangeViewMode,
  onRotate,
  onShowGrid,
  page,
  viewMode,
  zoom,
}: ViewerControlsProps) {
  const { t } = useTranslation()
  const rotateLabel = t("statusBar.rotateView")

  return (
    <StatusBar
      label={t("statusBar.viewControls")}
      start={
        <PageStatus
          currentPage={page.current}
          onSubmit={page.onSubmit}
          padding={page.padding}
          pageCount={page.count}
        />
      }
    >
      <ViewModeToggle
        bookApplies={bookApplies}
        gridShown={gridShown}
        onChange={onChangeViewMode}
        onShowGrid={onShowGrid}
        value={viewMode}
      />
      <StatusBarDivider />
      <ZoomControls gridShown={gridShown} gridSize={gridSize} zoom={zoom} />
      <StatusBarDivider />
      {/* Turns only the way the pages are looked at (D2); the sidebar's bar
          turns the pages themselves, under the plain arrow this one must not
          be taken for: its hint says the file stays as it is. The grid, where
          pages are turned for good, shows them as the file has them. */}
      <ToolbarTooltip
        label={
          gridShown
            ? t("viewer.readingViewOnly", { name: rotateLabel })
            : t("statusBar.rotateViewHint")
        }
      >
        <Button
          aria-label={rotateLabel}
          data-slot="view-rotate"
          disabled={gridShown}
          onClick={onRotate}
          size="icon-sm"
          variant="ghost"
        >
          <RotateCwSquare />
        </Button>
      </ToolbarTooltip>
    </StatusBar>
  )
}
