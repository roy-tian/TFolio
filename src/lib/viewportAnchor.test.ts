import { describe, expect, test } from "bun:test"

import {
  anchorCorrection,
  anchorOnPage,
  editAnchor,
  editAnchorCorrection,
  planStructureScroll,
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
