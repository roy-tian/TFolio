import { describe, expect, test } from "bun:test"

import {
  INSERT_SEAM,
  insertGapLayout,
  insertGapSideReach,
  insertGapTopReach,
} from "./insertGap"
import { THUMBNAIL_COLUMN_GAP, THUMBNAIL_GRID_GAP } from "./sidebar"

describe("insertGapSideReach", () => {
  test("shares empty horizontal cell margin while leaving room around the paper", () => {
    // Portrait A4 (~170×240) in a 240px grid cell has 35px empty on each side;
    // reserving an 8px buffer around the paper leaves 27px for the gap.
    expect(insertGapSideReach(240, 170)).toBe(27)
    // Landscape paper fills the cell width, so the gap stays strictly in columnGap.
    expect(insertGapSideReach(240, 240)).toBe(0)
  })

  test("never intrudes on the centered PageBar beside a very narrow paper", () => {
    expect(insertGapSideReach(240, 30)).toBe(insertGapSideReach(240, 84))
    expect(insertGapSideReach(120, 40)).toBe(10)
  })
})

describe("insertGapTopReach", () => {
  test("stays zero for portrait pages and shares the empty space above landscape pages", () => {
    expect(insertGapTopReach(160, 160)).toBe(0)
    expect(insertGapTopReach(160, 113)).toBe(15)
  })
})

describe("insertGapLayout", () => {
  test("spans full page height and empty margins between two portrait pages in a row", () => {
    const leadReach = insertGapSideReach(240, 170)
    const layout = insertGapLayout({
      cell: 240,
      grid: true,
      leadHeight: 240,
      leadReach,
      paperHeight: 240,
      paperWidth: 170,
      side: "before",
    })

    expect(layout).toEqual({
      guideLeft: leadReach + THUMBNAIL_GRID_GAP / 2,
      height: 240,
      horizontal: false,
      left: -(THUMBNAIL_GRID_GAP + leadReach),
      top: 0,
      width: leadReach * 2 + THUMBNAIL_GRID_GAP,
    })
    // The dashed guide stands in the exact center of the column gap (-12px).
    if (!layout.horizontal) {
      expect(layout.left! + layout.guideLeft).toBe(-THUMBNAIL_GRID_GAP / 2)
    }
  })

  test("keeps row-start and landscape gaps clear of outer padding and adjacent papers", () => {
    const rowStart = insertGapLayout({
      cell: 240,
      grid: true,
      leadHeight: 0,
      leadReach: 0,
      paperHeight: 240,
      paperWidth: 170,
      side: "before",
    })

    expect(rowStart.horizontal).toBe(false)
    if (!rowStart.horizontal) {
      expect(rowStart.left).toBe(-THUMBNAIL_GRID_GAP)
      expect(rowStart.left! + rowStart.guideLeft).toBe(-THUMBNAIL_GRID_GAP / 2)
    }

    const landscape = insertGapLayout({
      cell: 240,
      grid: true,
      leadHeight: 135,
      leadReach: 0,
      paperHeight: 135,
      paperWidth: 240,
      side: "before",
    })

    expect(landscape).toEqual({
      guideLeft: THUMBNAIL_GRID_GAP / 2,
      height: 135,
      horizontal: false,
      left: -THUMBNAIL_GRID_GAP,
      top: 52.5,
      width: THUMBNAIL_GRID_GAP,
    })
  })

  test("matches the taller adjacent page when portrait and landscape sit side by side", () => {
    const portraitBeforeLandscape = insertGapLayout({
      cell: 240,
      grid: true,
      leadHeight: 240,
      leadReach: 27,
      paperHeight: 135,
      paperWidth: 240,
      side: "before",
    })

    expect(portraitBeforeLandscape).toEqual({
      guideLeft: 27 + THUMBNAIL_GRID_GAP / 2,
      height: 240,
      horizontal: false,
      left: -(THUMBNAIL_GRID_GAP + 27),
      top: 0,
      width: 27 + THUMBNAIL_GRID_GAP,
    })
  })

  test("mirrors the guide on the trailing side of the last page in a row", () => {
    const after = insertGapLayout({
      cell: 240,
      grid: true,
      paperHeight: 240,
      paperWidth: 170,
      side: "after",
    })

    expect(after).toEqual({
      guideLeft: 27 + THUMBNAIL_GRID_GAP / 2,
      height: 240,
      horizontal: false,
      right: -THUMBNAIL_GRID_GAP,
      top: 0,
      width: 27 + THUMBNAIL_GRID_GAP,
    })
  })

  test("places a horizontal page-wide guide in single-column mode and stops below file headings", () => {
    const betweenPages = insertGapLayout({
      cell: 160,
      grid: false,
      paperHeight: 160,
      paperWidth: 113,
      side: "before",
    })

    expect(betweenPages).toEqual({
      guideTop: INSERT_SEAM / 2,
      guideWidth: 113,
      height: INSERT_SEAM,
      horizontal: true,
      top: -(THUMBNAIL_COLUMN_GAP + INSERT_SEAM) / 2,
    })

    const belowHeading = insertGapLayout({
      afterHeading: true,
      cell: 160,
      grid: false,
      paperHeight: 160,
      paperWidth: 113,
      side: "before",
    })

    expect(belowHeading.horizontal).toBe(true)
    if (belowHeading.horizontal) {
      // Flush below the heading row while the guide stays centered in rowGap.
      expect(belowHeading.top).toBe(-THUMBNAIL_COLUMN_GAP)
      expect(belowHeading.top! + belowHeading.guideTop).toBe(-THUMBNAIL_COLUMN_GAP / 2)
    }

    const landscape = insertGapLayout({
      cell: 160,
      grid: false,
      paperHeight: 113,
      paperWidth: 160,
      side: "before",
    })

    expect(landscape.horizontal).toBe(true)
    if (landscape.horizontal) {
      expect(landscape.guideWidth).toBe(160)
      expect(landscape.height).toBeGreaterThan(INSERT_SEAM)
      expect(landscape.top! + landscape.guideTop).toBe(-THUMBNAIL_COLUMN_GAP / 2)
    }

    const afterLast = insertGapLayout({
      cell: 160,
      grid: false,
      paperHeight: 160,
      paperWidth: 113,
      side: "after",
    })

    expect(afterLast).toEqual({
      bottom: -(THUMBNAIL_COLUMN_GAP + INSERT_SEAM) / 2,
      guideTop: INSERT_SEAM / 2,
      guideWidth: 113,
      height: INSERT_SEAM,
      horizontal: true,
    })
  })
})
