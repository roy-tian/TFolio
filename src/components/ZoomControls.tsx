import { Brackets, Maximize, type LucideIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { SliderStepper } from "@/components/SliderStepper"
import { StatusBarDivider } from "@/components/StatusBar"
import { ToolbarTooltip } from "@/components/ToolbarTooltip"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { GridSize } from "@/hooks/useGridSize"
import type { useZoom } from "@/hooks/useZoom"
import {
  GRID_SIZE_DEFAULT,
  GRID_SIZE_MAX,
  GRID_SIZE_MIN,
  GRID_SIZE_SLIDER_STEP,
  gridSizePercent,
} from "@/lib/gridSize"
import { shortcuts } from "@/lib/shortcuts"
import { toolbarSelectionBarClassName } from "@/lib/toolbarStyles"
import { cn } from "@/lib/utils"
import {
  isZoomFit,
  sliderValueToZoom,
  ZOOM_SLIDER_MAX,
  ZOOM_SLIDER_MIN,
  zoomToPercent,
  zoomToSliderValue,
  type ZoomFit,
} from "@/lib/zoom"

const fits: Array<{
  icon: LucideIcon
  labelKey: "statusBar.zoomFitWidth" | "statusBar.zoomFitPage"
  value: ZoomFit
}> = [
  { icon: Brackets, labelKey: "statusBar.zoomFitWidth", value: "fit-width" },
  { icon: Maximize, labelKey: "statusBar.zoomFitPage", value: "fit-page" },
]

type ZoomControlsProps = {
  /** The page grid covers the view the zoom scales: the slider sizes the
      grid's cells instead, and the fits grey. */
  gridShown: boolean
  gridSize: GridSize
  zoom: ReturnType<typeof useZoom>
}

/** The grid's cells, in the zoom's place: the same keys and the same reset to
    100%, of the size they open at. */
function GridSizeControls({ gridSize }: { gridSize: GridSize }) {
  const { t } = useTranslation()
  const percentText = (size: number) =>
    t("statusBar.zoomPercent", { percent: gridSizePercent(size) })

  return (
    <SliderStepper
      canDecrease={gridSize.canShrink}
      canIncrease={gridSize.canGrow}
      decrease={{
        atLimit: t("statusBar.gridAtMin"),
        label: t("statusBar.gridSmaller"),
        shortcut: shortcuts.zoomOut,
      }}
      groupLabel={t("statusBar.gridSizeLevel", { percent: gridSizePercent(gridSize.size) })}
      increase={{
        atLimit: t("statusBar.gridAtMax"),
        label: t("statusBar.gridLarger"),
        shortcut: shortcuts.zoomIn,
      }}
      max={GRID_SIZE_MAX}
      min={GRID_SIZE_MIN}
      onCommit={gridSize.commit}
      onDecrease={() => gridSize.step(-1)}
      onIncrease={() => gridSize.step(1)}
      onPreview={gridSize.preview}
      readout={{
        hint: t("statusBar.gridSizeReset"),
        idle: (size) => size === GRID_SIZE_DEFAULT,
        label: (size) =>
          t(size === GRID_SIZE_DEFAULT ? "statusBar.gridSizeCurrent" : "statusBar.gridSizeReadout", {
            level: percentText(size),
          }),
        onPress: gridSize.reset,
        shortcut: shortcuts.actualSize,
        text: percentText,
      }}
      sliderLabel={t("statusBar.gridSize")}
      slot="grid-size-controls"
      step={GRID_SIZE_SLIDER_STEP}
      value={gridSize.size}
      valueText={percentText}
    />
  )
}

/** The zoom half of the status bar: minus, slider, plus and the level, which
    goes back to 100% when pressed, then the fits. */
export function ZoomControls({ gridShown, gridSize, zoom }: ZoomControlsProps) {
  const { t } = useTranslation()
  const active = isZoomFit(zoom.zoomMode) ? zoom.zoomMode : null
  const percentAt = (step: number) => zoomToPercent(sliderValueToZoom(step))
  const percentText = (step: number) => t("statusBar.zoomPercent", { percent: percentAt(step) })
  // Read off the level shown: an opening fit a hair off 100% shows 100% too.
  const atActualSize = (step: number) => percentAt(step) === 100

  return (
    <>
      {gridShown ? (
        <GridSizeControls key="grid" gridSize={gridSize} />
      ) : (
        <SliderStepper
          key="zoom"
          canDecrease={zoom.canZoomOut}
          canIncrease={zoom.canZoomIn}
          decrease={{
            atLimit: t("statusBar.zoomAtMin"),
            label: t("statusBar.zoomOut"),
            shortcut: shortcuts.zoomOut,
          }}
          groupLabel={t("statusBar.zoomLevel", { percent: zoom.zoomPercent })}
          increase={{
            atLimit: t("statusBar.zoomAtMax"),
            label: t("statusBar.zoomIn"),
            shortcut: shortcuts.zoomIn,
          }}
          max={ZOOM_SLIDER_MAX}
          min={ZOOM_SLIDER_MIN}
          // The pages are only laid out again once the drag lets go.
          onCommit={zoom.commitPreview}
          onDecrease={zoom.zoomOut}
          onIncrease={zoom.zoomIn}
          onPreview={(step) => zoom.previewScale(sliderValueToZoom(step))}
          readout={{
            hint: t("statusBar.zoomReset"),
            idle: atActualSize,
            label: (step) =>
              t(atActualSize(step) ? "statusBar.zoomCurrent" : "statusBar.zoomReadout", {
                level: percentText(step),
              }),
            onPress: () => zoom.applyPreset("actual-size"),
            shortcut: shortcuts.actualSize,
            text: percentText,
          }}
          sliderLabel={t("statusBar.zoom")}
          slot="zoom-controls"
          value={zoomToSliderValue(zoom.scale)}
          valueText={percentText}
        />
      )}
      <StatusBarDivider />
      <ToggleGroup
        aria-label={t("statusBar.zoomPresets")}
        onValueChange={([next]) => {
          // Base UI empties the group when the pressed item is pressed again;
          // that re-applies it, so a fit re-measures against the page in front.
          const fit = isZoomFit(next) ? next : active

          if (fit) {
            zoom.applyPreset(fit)
          }
        }}
        spacing={0}
        value={active && !gridShown ? [active] : []}
      >
        {fits.map((fit) => {
          const Icon = fit.icon
          const label = t(fit.labelKey)

          return (
            <ToolbarTooltip
              key={fit.value}
              label={gridShown ? t("viewer.readingViewOnly", { name: label }) : label}
            >
              <ToggleGroupItem
                aria-label={label}
                className={cn(
                  toolbarSelectionBarClassName,
                  "h-7 min-w-7 group-data-[spacing=0]/toggle-group:px-1.5",
                )}
                disabled={gridShown}
                value={fit.value}
              >
                <Icon />
              </ToggleGroupItem>
            </ToolbarTooltip>
          )
        })}
      </ToggleGroup>
    </>
  )
}
