import { THUMBNAIL_COLUMN_GAP, THUMBNAIL_GRID_GAP } from "@/lib/sidebar"

// A blank's way in, as tall as its plus button, where one column's gap is narrower.
export const INSERT_SEAM = 20

// Breathing room outside a paper (clearing its 4px selection ring and checkbox
// halo) so hovering near a paper keeps the page's controls lit.
const PAPER_CONTROL_BUFFER = 8

// Minimum central span reserved for `PageBar`, so a gap beside a narrow paper
// never covers the page's bottom action bar.
const PAGE_BAR_MIN_SPAN = 84

/** Empty space on one side of a paper inside its square cell that an adjacent
    insertion gap can share without touching the paper or its controls. */
export function insertGapSideReach(cell: number, paperWidth: number) {
  return Math.max(
    0,
    Math.floor((cell - Math.max(paperWidth, PAGE_BAR_MIN_SPAN)) / 2) - PAPER_CONTROL_BUFFER,
  )
}

/** Empty space above a landscape paper inside its square cell: `PageBar` sits
    at the bottom and `PageCheckbox` inside the paper, leaving the top clear. */
export function insertGapTopReach(cell: number, paperHeight: number) {
  return Math.max(0, Math.floor((cell - paperHeight) / 2) - PAPER_CONTROL_BUFFER)
}

export type InsertGapLayout =
  | {
      guideLeft: number
      height: number
      horizontal: false
      left?: number
      right?: number
      top: number
      width: number
    }
  | {
      bottom?: number
      guideTop: number
      guideWidth: number
      height: number
      horizontal: true
      top?: number
    }

/** Hit box and dashed-line guide placement for a page's blank-insertion gap,
    relative to the page's `<li>` cell. */
export function insertGapLayout({
  afterHeading = false,
  cell,
  grid,
  leadHeight = 0,
  leadReach = 0,
  paperHeight,
  paperWidth,
  side,
}: {
  /** Whether a file heading sits directly above this page: in one column the
      seam stops below the heading so it never steals the row's tools. */
  afterHeading?: boolean
  cell: number
  grid: boolean
  /** Paper height of the preceding cell in the same row, or 0 at row start. */
  leadHeight?: number
  /** Horizontal empty reach inside the preceding cell in the same row, or 0 at row start. */
  leadReach?: number
  paperHeight: number
  paperWidth: number
  side: "before" | "after"
}): InsertGapLayout {
  if (grid) {
    const selfReach = insertGapSideReach(cell, paperWidth)

    if (side === "before") {
      const height = Math.max(leadHeight, paperHeight)

      return {
        guideLeft: leadReach + THUMBNAIL_GRID_GAP / 2,
        height,
        horizontal: false,
        left: -(THUMBNAIL_GRID_GAP + leadReach),
        top: (cell - height) / 2,
        width: leadReach + THUMBNAIL_GRID_GAP + selfReach,
      }
    }

    return {
      guideLeft: selfReach + THUMBNAIL_GRID_GAP / 2,
      height: paperHeight,
      horizontal: false,
      right: -THUMBNAIL_GRID_GAP,
      top: (cell - paperHeight) / 2,
      width: selfReach + THUMBNAIL_GRID_GAP,
    }
  }

  const seamOverhang = (INSERT_SEAM - THUMBNAIL_COLUMN_GAP) / 2

  if (side === "before") {
    const upReach = afterHeading ? 0 : seamOverhang
    const downReach = Math.max(seamOverhang, insertGapTopReach(cell, paperHeight))

    return {
      guideTop: upReach + THUMBNAIL_COLUMN_GAP / 2,
      guideWidth: paperWidth,
      height: upReach + THUMBNAIL_COLUMN_GAP + downReach,
      horizontal: true,
      top: -(THUMBNAIL_COLUMN_GAP + upReach),
    }
  }

  return {
    bottom: -(THUMBNAIL_COLUMN_GAP + seamOverhang),
    guideTop: INSERT_SEAM / 2,
    guideWidth: paperWidth,
    height: INSERT_SEAM,
    horizontal: true,
  }
}
