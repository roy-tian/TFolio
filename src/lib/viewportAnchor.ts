/**
 * A point on a page, not a scroll offset: only the page scales, so an
 * offset cannot predict where the point lands after a new layout.
 */

/** A page's box on screen, the part of `getBoundingClientRect` this needs. */
export type AnchorRect = {
  height: number
  left: number
  top: number
  width: number
}

export type ViewportAnchor = {
  /** Where on screen the point sat when it was taken. */
  clientX: number
  clientY: number
  /** Where in the page the point sits, as a fraction of its box; outside 0..1
      if the point sat beside the page, which still corrects the right way. */
  fractionX: number
  fractionY: number
  pageNumber: number
}

/** Null for a page with no box to measure — still mounting, or collapsed
    by a hidden tab — since nothing can be anchored to it. */
export function anchorOnPage(
  pageNumber: number,
  rect: AnchorRect,
  clientX: number,
  clientY: number,
): ViewportAnchor | null {
  if (rect.width <= 0 || rect.height <= 0) {
    return null
  }

  return {
    clientX,
    clientY,
    fractionX: (clientX - rect.left) / rect.width,
    fractionY: (clientY - rect.top) / rect.height,
    pageNumber,
  }
}

/** What to add to scroll for the anchored point to sit where it did, given
    the page's box in the layout made since. */
export function anchorCorrection(anchor: ViewportAnchor, rect: AnchorRect) {
  return {
    left: rect.left + anchor.fractionX * rect.width - anchor.clientX,
    top: rect.top + anchor.fractionY * rect.height - anchor.clientY,
  }
}

/**
 * How far the viewer's horizontal centre sits from the pages' column axis, as a
 * share of the column's content width (padding excluded). Zero means centred —
 * including whenever the column fits without scrolling, and within half a pixel
 * of centre so integer scroll offsets never drift across resizes.
 */
export function horizontalAxisFraction(
  scrollLeft: number,
  scrollWidth: number,
  clientWidth: number,
  paddingX: number,
): number {
  const overflow = scrollWidth - clientWidth
  const innerWidth = scrollWidth - paddingX

  if (overflow <= 0 || innerWidth <= 0) {
    return 0
  }

  const offset = scrollLeft - overflow / 2

  return Math.abs(offset) <= 0.5 ? 0 : offset / innerWidth
}

/**
 * Integer `scrollLeft` that places the saved `fraction` of the column's content
 * width back at the viewer's horizontal centre, clamped to the scrollable range.
 * Reports whether clamping occurred so a widening viewport lets go of a pinned
 * pan instead of snapping back to it on the next narrow.
 */
export function scrollLeftForAxisFraction(
  fraction: number,
  scrollWidth: number,
  clientWidth: number,
  paddingX: number,
): { clamped: boolean; scrollLeft: number } {
  const overflow = scrollWidth - clientWidth

  if (overflow <= 0) {
    return { clamped: true, scrollLeft: 0 }
  }

  const innerWidth = Math.max(0, scrollWidth - paddingX)
  const raw = Math.round(overflow / 2 + fraction * innerWidth)
  const scrollLeft = Math.min(overflow, Math.max(0, raw))

  return { clamped: scrollLeft !== raw, scrollLeft }
}

/** What to add to `scrollTop` so a page or spread sits vertically centred in
    the viewer's reading bounds. */
export function verticalCentreDelta(
  target: Pick<AnchorRect, "height" | "top">,
  viewer: Pick<AnchorRect, "height" | "top">,
): number {
  return target.top + target.height / 2 - (viewer.top + viewer.height / 2)
}

/**
 * Where the page being read stands through an edit. Down, the line it is read
 * from: its own top while that shows, else the viewer's top edge, at the same
 * share of the page however a fit rescales it. Across, the column's axis, on
 * which every page and spread is centred, where it stood on screen: a page
 * centred stays centred as a turn widens or narrows it, and nothing moves
 * while the column keeps its width.
 */
export type EditAnchor = Pick<ViewportAnchor, "clientY" | "fractionY" | "pageNumber"> & {
  axisX: number
}

/** A page taken out (`replaced`) hands its place to `pageNumber` from that
    page's top, never from partway down another page. */
export function editAnchor(
  pageNumber: number,
  rect: AnchorRect,
  readingTop: number,
  axisX: number,
  replaced = false,
): EditAnchor | null {
  if (rect.height <= 0) {
    return null
  }

  const clientY = Math.max(rect.top, readingTop)

  return {
    axisX,
    clientY,
    fractionY: replaced ? 0 : (clientY - rect.top) / rect.height,
    pageNumber,
  }
}

/** What to add to scroll for the anchored line and axis to sit where they did,
    given the page's box and the column's axis in the layout made since. */
export function editAnchorCorrection(anchor: EditAnchor, rect: AnchorRect, axisX: number) {
  return {
    left: axisX - anchor.axisX,
    top: rect.top + anchor.fractionY * rect.height - anchor.clientY,
  }
}

export type StructureScrollPlan =
  | {
      kind: "anchor"
      anchor: EditAnchor
      reading: number
    }
  | {
      kind: "snap"
      reading: number
    }

/** Decides how the viewer holds or lands on the page being read after a page-list edit. */
export function planStructureScroll({
  axisX,
  firstVisiblePage,
  followPage,
  jumpPage,
  movement,
  readingTop,
  trackedPage,
  visiblePageRect,
}: {
  axisX: number
  firstVisiblePage: number | null
  followPage: (movement: readonly (number | null)[], pageNumber: number) => number
  jumpPage: number | null
  movement: readonly (number | null)[]
  readingTop: number
  trackedPage: number
  visiblePageRect: (pageNumber: number) => AnchorRect | null
}): StructureScrollPlan | null {
  if (jumpPage !== null) {
    return {
      kind: "snap",
      reading: followPage(movement, jumpPage),
    }
  }

  const anchorFrom = visiblePageRect(trackedPage) ? trackedPage : firstVisiblePage

  if (anchorFrom === null) {
    return null
  }

  const anchorRect = visiblePageRect(anchorFrom)

  if (!anchorRect) {
    return null
  }

  const reading = followPage(movement, anchorFrom)
  const survivingSource = movement[reading - 1]
  const replaced = survivingSource !== anchorFrom

  // When the last visible page(s) were removed, keep the preceding surviving
  // page where it already sits instead of jumping up to align its top edge.
  if (replaced && typeof survivingSource === "number" && survivingSource < anchorFrom) {
    const survivingRect = visiblePageRect(survivingSource)

    if (!survivingRect) {
      return { kind: "snap", reading }
    }

    const anchor = editAnchor(reading, survivingRect, readingTop, axisX, false)

    return anchor ? { kind: "anchor", anchor, reading } : { kind: "snap", reading }
  }

  const anchor = editAnchor(reading, anchorRect, readingTop, axisX, replaced)

  return anchor ? { kind: "anchor", anchor, reading } : null
}
