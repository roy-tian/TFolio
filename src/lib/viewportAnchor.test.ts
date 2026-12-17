import { describe, expect, test } from "bun:test"

import {
  anchorCorrection,
  anchorOnPage,
  editAnchor,
  editAnchorCorrection,
  horizontalAxisFraction,
  planStructureScroll,
  scrollLeftForAxisFraction,
  verticalCentreDelta,
} from "./viewportAnchor"
import { followPage } from "./annotations"

const rect = (top: number, left = 100, width = 400, height = 500) => ({
  height,
  left,
  top,
  width,
})

describe("anchorOnPage", () => {
  test("records where in the page the point sits", () => {
    const anchor = anchorOnPage(3, rect(50), 300, 300)

    expect(anchor).toEqual({
      clientX: 300,
      clientY: 300,
      fractionX: 0.5,
      fractionY: 0.5,
      pageNumber: 3,
    })
  })

  test("keeps a point beside or above the page as a fraction outside 0..1", () => {
    const anchor = anchorOnPage(1, rect(50), 20, 0)!

    expect(anchor.fractionX).toBeCloseTo(-0.2)
    expect(anchor.fractionY).toBeCloseTo(-0.1)
  })

  test("refuses a page with no box to measure", () => {
    expect(anchorOnPage(1, rect(0, 0, 0, 0), 10, 10)).toBeNull()
  })
})

describe("anchorCorrection", () => {
  test("is nothing when the layout did not move", () => {
    const box = rect(50)
    const anchor = anchorOnPage(1, box, 300, 300)!

    expect(anchorCorrection(anchor, box)).toEqual({ left: 0, top: 0 })
  })

  // The bug this exists for: a narrower viewport re-fits every page, and the
  // document slides under an offset the browser keeps in pixels.
  test("takes up the slack of a document laid out at a new scale", () => {
    // Half of page 4 is above the reading line at clientY 0.
    const anchor = anchorOnPage(4, rect(-250), 300, 0)!
    expect(anchor.fractionY).toBe(0.5)

    // Re-fitted to half the height, and the three pages above it took the whole
    // document up with them: the same point now sits 425px below the line.
    const correction = anchorCorrection(anchor, rect(300, 100, 200, 250))

    expect(correction.top).toBe(425)
  })

  test("holds the horizontal point a narrower column re-centres", () => {
    const anchor = anchorOnPage(1, rect(0, 100, 400, 500), 300, 0)!

    // The same page, laid out 100px further left: scrolling left by that much
    // is what puts the point back under the reader's eye.
    expect(anchorCorrection(anchor, rect(0, 0, 400, 500)).left).toBe(-100)
  })

  test("reports the correction for a page that is no longer on screen", () => {
    const anchor = anchorOnPage(9, rect(-1000), 300, 0)!

    expect(anchorCorrection(anchor, rect(-500)).top).toBe(500)
  })
})

describe("editAnchor", () => {
  test("holds a page's top while it shows", () => {
    const anchor = editAnchor(5, rect(120), 40, 300)!

    expect(anchor).toEqual({ axisX: 300, clientY: 120, fractionY: 0, pageNumber: 5 })
    // Rescaled and moved down two pages: back to where its top stood.
    expect(editAnchorCorrection(anchor, rect(1500, -100, 800, 1000), 300)).toEqual({
      left: 0,
      top: 1380,
    })
  })

  test("holds the share of a page read partway down, through a rescale", () => {
    const anchor = editAnchor(5, rect(-210, 100, 400, 500), 40, 300)!

    expect(anchor.fractionY).toBeCloseTo(0.5)
    expect(editAnchorCorrection(anchor, rect(-460, 100, 800, 1000), 300).top).toBeCloseTo(0)
  })

  // The bug this exists for: zoomed past the viewer's width and centred, a
  // turn widened the column under a kept scroll offset, sliding the page aside.
  test("brings the column's axis back where it stood across", () => {
    const anchor = editAnchor(1, rect(-100, -200, 1400, 1980), 0, 500)!

    // The page and the column 824px wider, from the same left edge.
    expect(editAnchorCorrection(anchor, rect(-100, -200, 2224, 1400), 912).left).toBe(412)
  })

  test("moves nothing across while the column keeps its width", () => {
    const anchor = editAnchor(1, rect(-100, 300, 400, 560), 0, 500)!

    // A narrow page turned among wider ones: its box changes, the axis stays.
    expect(editAnchorCorrection(anchor, rect(-100, 220, 560, 400), 500).left).toBe(0)
  })

  test("hands a page taken out to the next from its top", () => {
    const anchor = editAnchor(5, rect(-210), 40, 300, true)!

    expect(anchor).toEqual({ axisX: 300, clientY: 40, fractionY: 0, pageNumber: 5 })
    expect(editAnchorCorrection(anchor, rect(-210), 300)).toEqual({ left: 0, top: -250 })
  })

  test("anchors nothing to a page with no box", () => {
    expect(editAnchor(1, rect(0, 0, 0, 0), 0, 0)).toBeNull()
  })
})

describe("planStructureScroll", () => {
  test("snaps directly to the moved destination when a goTo jump has not landed", () => {
    const plan = planStructureScroll({
      axisX: 300,
      firstVisiblePage: 1,
      followPage,
      jumpPage: 8,
      movement: [1, 2, 4, 5, 6, 7, 8],
      readingTop: 40,
      trackedPage: 8,
      visiblePageRect: () => null,
    })

    expect(plan).toEqual({ kind: "snap", reading: 7 })
  })

  test("falls back to firstVisiblePage when trackedPage scrolled offscreen before an edit", () => {
    const visible = new Map([[6, rect(-100)]])
    const plan = planStructureScroll({
      axisX: 300,
      firstVisiblePage: 6,
      followPage,
      jumpPage: null,
      movement: [1, 2, 4, 5, 6, 7],
      readingTop: 40,
      trackedPage: 2,
      visiblePageRect: (page) => visible.get(page) ?? null,
    })

    expect(plan).toEqual({
      kind: "anchor",
      anchor: { axisX: 300, clientY: 40, fractionY: 0.28, pageNumber: 5 },
      reading: 5,
    })
  })

  test("holds the surviving preceding page in place when the viewed last page is deleted", () => {
    const visible = new Map([
      [4, rect(-320)],
      [5, rect(200)],
    ])
    const plan = planStructureScroll({
      axisX: 300,
      firstVisiblePage: 4,
      followPage,
      jumpPage: null,
      movement: [1, 2, 3, 4],
      readingTop: 40,
      trackedPage: 5,
      visiblePageRect: (page) => visible.get(page) ?? null,
    })

    expect(plan).toEqual({
      kind: "anchor",
      anchor: { axisX: 300, clientY: 40, fractionY: 0.72, pageNumber: 4 },
      reading: 4,
    })
  })

  test("snaps to the preceding page when the deleted last page filled the viewport alone", () => {
    const visible = new Map([[5, rect(10)]])
    const plan = planStructureScroll({
      axisX: 300,
      firstVisiblePage: 5,
      followPage,
      jumpPage: null,
      movement: [1, 2, 3, 4],
      readingTop: 40,
      trackedPage: 5,
      visiblePageRect: (page) => visible.get(page) ?? null,
    })

    expect(plan).toEqual({ kind: "snap", reading: 4 })
  })
})

describe("horizontalAxisFraction & scrollLeftForAxisFraction", () => {
  test("reports zero when the column fits without overflow or sits within half a pixel of centre", () => {
    expect(horizontalAxisFraction(0, 1000, 1000, 64)).toBe(0)
    expect(horizontalAxisFraction(0, 800, 1000, 64)).toBe(0)
    expect(horizontalAxisFraction(252, 1264, 760, 64)).toBe(0)
    // Odd overflow (101 -> centre 50.5): integer scrollLeft 50 or 51 counts as centred.
    expect(horizontalAxisFraction(50, 1101, 1000, 64)).toBe(0)
    expect(horizontalAxisFraction(51, 1101, 1000, 64)).toBe(0)
  })

  test("keeps a centred document centred as viewport width crosses into and out of overflow", () => {
    const start = horizontalAxisFraction(0, 1200, 1200, 64)
    expect(start).toBe(0)

    // Narrowed past page width + padding (857px): stays centred instead of pinning left.
    expect(scrollLeftForAxisFraction(start, 857, 600, 64)).toEqual({
      clamped: false,
      scrollLeft: 129,
    })
    // Widened back until the page fits again.
    expect(scrollLeftForAxisFraction(start, 1000, 1000, 64)).toEqual({
      clamped: true,
      scrollLeft: 0,
    })
  })

  test("preserves an off-centre reading point at the viewport centre across resize and rescale", () => {
    // 2000px column (1936px content), 800px viewport, panned 400px left of centre (scrollLeft 200).
    const fraction = horizontalAxisFraction(200, 2000, 800, 64)
    expect(fraction).toBeCloseTo(-400 / 1936)

    // Same scale, viewport narrowed to 700px -> viewport centre stays at x=600 (250 + 350).
    expect(scrollLeftForAxisFraction(fraction, 2000, 700, 64)).toEqual({
      clamped: false,
      scrollLeft: 250,
    })

    // Halved content width (968px + 64px padding = 1032px), viewport 700px (overflow 332, centre 166):
    // proportional offset is -200, which clamps at 0.
    expect(scrollLeftForAxisFraction(fraction, 1032, 700, 64)).toEqual({
      clamped: true,
      scrollLeft: 0,
    })
  })
})

describe("verticalCentreDelta", () => {
  test("computes the scroll delta that centres a page or spread in the reading bounds", () => {
    // Page 5 top at 175 (height 636, centre 493) in viewer 0..700 (centre 350) -> scroll down 143.
    expect(verticalCentreDelta({ height: 636, top: 175 }, { height: 700, top: 0 })).toBe(143)
    // Already centred with symmetric 32px margins.
    expect(verticalCentreDelta({ height: 636, top: 32 }, { height: 700, top: 0 })).toBe(0)
    // Spread above centre inside an inset viewer (top 40, height 600 -> centre 340).
    expect(verticalCentreDelta({ height: 400, top: 20 }, { height: 600, top: 40 })).toBe(-120)
  })
})
