import { rememberSettings, storedSettings } from "@/lib/settings"

/** The long side of a page grid cell's paper, in CSS pixels: the sidebar's
    stays `THUMBNAIL_WIDTH`, and the grid is where pages are told apart. */
export const GRID_SIZE_DEFAULT = 240
export const GRID_SIZE_MIN = 120
export const GRID_SIZE_MAX = 480

/** The minus and plus buttons' stops, a quarter of the default apart, so the
    readout lands on round percentages. */
const GRID_SIZE_RUNG = GRID_SIZE_DEFAULT / 4

/** The slider's grain, 5% of the default: a pixel an arrow key would be
    unseen, and every rung lies on it. */
export const GRID_SIZE_SLIDER_STEP = GRID_SIZE_DEFAULT / 20

export function clampGridSize(size: number) {
  return Math.min(GRID_SIZE_MAX, Math.max(GRID_SIZE_MIN, Math.round(size)))
}

/** A hand-edited size need only be a number. */
export function gridSizeOf(stored: unknown) {
  return typeof stored === "number" && Number.isFinite(stored)
    ? clampGridSize(stored)
    : GRID_SIZE_DEFAULT
}

/** The next rung up or down from `size`, which a drag may have left between
    two. */
export function stepGridSize(size: number, direction: 1 | -1) {
  const rung = (direction > 0 ? Math.floor : Math.ceil)(size / GRID_SIZE_RUNG) + direction

  return clampGridSize(rung * GRID_SIZE_RUNG)
}

export function gridSizePercent(size: number) {
  return Math.round((size / GRID_SIZE_DEFAULT) * 100)
}

/** Ctrl and the wheel, or a pinch: a notch of a mouse wheel (100 pixels)
    grows or shrinks the cells by a quarter. Unrounded: a slow pinch moves
    less than a pixel a frame, which rounding each frame would lose. */
export function wheelGridSize(size: number, deltaPixels: number) {
  const next = size * Math.pow(1.25, -deltaPixels / 100)

  return Math.min(GRID_SIZE_MAX, Math.max(GRID_SIZE_MIN, next))
}

export function readStoredGridSize() {
  return gridSizeOf(storedSettings().ui?.gridThumbnailSize)
}

export function storeGridSize(size: number) {
  if (readStoredGridSize() !== size) {
    void rememberSettings({ ui: { gridThumbnailSize: size } })
  }
}
