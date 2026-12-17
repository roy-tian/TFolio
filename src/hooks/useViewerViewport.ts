import { useCallback, useLayoutEffect, useRef, useState } from "react"
import type { RefObject } from "react"
import { flushSync } from "react-dom"

import type { CurrentPage } from "@/hooks/useCurrentPage"
import {
  anchorCorrection,
  anchorOnPage,
  horizontalAxisFraction,
  scrollLeftForAxisFraction,
  type ViewportAnchor,
} from "@/lib/viewportAnchor"
import type { ViewMode } from "@/lib/viewMode"
import {
  centreViewerHorizontally,
  seekPageTop,
  VIEWER_WILL_MOVE_EVENT,
  viewerLayoutSize,
  viewerReadingBounds,
  viewerSizeCommitted,
  viewerTopInset,
} from "@/lib/viewerViewport"
import { CONTENT_PADDING_X } from "@/lib/zoom"

const RESIZE_COMPOSITOR_SETTLE_MS = 150

type PendingScroll = {
  /** View-mode switches change the horizontal coordinate system (single page vs
      spread spine) and always re-centre; a returning hidden tab keeps whatever
      horizontal offset from the column axis it held before hiding. */
  horizontal: "center" | "preserve"
  pageNumber: number
}

type UseViewerViewportOptions = {
  active: boolean
  currentPage: CurrentPage
  restoringRecentView: boolean
  viewMode: ViewMode
  viewerRef: RefObject<HTMLElement | null>
}

/**
 * The viewer's box and the reading position that survives its changes: the
 * resize compositor, the anchor that pays the reader's place back after a
 * resize, and the queued seeks a view swap or returning tab owes.
 */
export function useViewerViewport({
  active,
  currentPage,
  restoringRecentView,
  viewMode,
  viewerRef,
}: UseViewerViewportOptions) {
  const [viewerWidth, setViewerWidth] = useState(0)
  const [viewerHeight, setViewerHeight] = useState(0)
  // The mode the last commit actually laid out, so a switch can be told from a
  // re-render — the layout is what strands an offset, not the stored choice.
  const laidOutViewModeRef = useRef(viewMode)
  // Where the reader was vertically when the viewport last changed size, taken
  // before the layout that change resolves to, and paid back once it is made.
  const resizeAnchorRef = useRef<ViewportAnchor | null>(null)
  // Where the viewer's horizontal centre sat relative to the column axis before
  // any resize (0 when centred, including while fitting without overflow). Kept
  // continuously across scrolls and layout commits because OS window resizes
  // and sidebar drags give no pre-layout warning before the browser shifts the
  // viewport with a stale `scrollLeft`.
  const horizontalFractionRef = useRef(0)
  // Snapshot of `horizontalFractionRef` taken when a resize commits, applied in
  // the layout effect of the resulting render.
  const resizeHorizontalRef = useRef<number | null>(null)
  // The `scrollLeft` our own resize/seek correction last wrote, so its async
  // `scroll` event does not overwrite the unrounded fraction with rounding noise.
  const lastAppliedScrollLeftRef = useRef<number | null>(null)
  // The last geometry the viewer really had, which a hidden tab keeps.
  const committedSizeRef = useRef({ height: 0, width: 0 })
  // A seek waiting for the layout that can land it; between request and commit
  // the reader's place is that page, not wherever the scroll currently sits.
  const pendingScrollRef = useRef<PendingScroll | null>(null)
  const commitSizeRef = useRef(() => {})
  // Spans the viewer's client box, so it resizes as its scrollbars come and go.
  const clientBoxRef = useRef<HTMLDivElement>(null)

  const applyHorizontalFraction = useCallback(
    (viewer: HTMLElement, fraction: number) => {
      const { clamped, scrollLeft } = scrollLeftForAxisFraction(
        fraction,
        viewer.scrollWidth,
        viewer.clientWidth,
        CONTENT_PADDING_X,
      )

      if (viewer.scrollLeft !== scrollLeft) {
        viewer.scrollLeft = scrollLeft
        lastAppliedScrollLeftRef.current = viewer.scrollLeft
      }

      if (clamped) {
        horizontalFractionRef.current = horizontalAxisFraction(
          viewer.scrollLeft,
          viewer.scrollWidth,
          viewer.clientWidth,
          CONTENT_PADDING_X,
        )
      }
    },
    [],
  )

  const syncHorizontal = useCallback(() => {
    const viewer = viewerRef.current

    if (
      !viewer ||
      pendingScrollRef.current !== null ||
      !viewerSizeCommitted(viewer, committedSizeRef.current)
    ) {
      return
    }

    lastAppliedScrollLeftRef.current = null
    horizontalFractionRef.current = horizontalAxisFraction(
      viewer.scrollLeft,
      viewer.scrollWidth,
      viewer.clientWidth,
      CONTENT_PADDING_X,
    )
  }, [viewerRef])

  const queueViewModeScroll = useCallback((pageNumber: number) => {
    pendingScrollRef.current = { horizontal: "center", pageNumber }
  }, [])

  const hasPendingScroll = useCallback(
    () => pendingScrollRef.current !== null,
    [],
  )

  // Ahead of the activation effect below, which commits through what this sets.
  useLayoutEffect(() => {
    const viewer = viewerRef.current

    if (!viewer) {
      return
    }

    // Taken while the pages keep their old scale: fitting them to a new width
    // slides the page away. The reading line is the viewer's own top edge.
    const readingAnchor = () => {
      const page = viewer.querySelector<HTMLElement>(
        `[data-page-number="${currentPage.get()}"]`,
      )
      const rect = viewerReadingBounds(viewer)
      const pageRect = page?.getBoundingClientRect()

      // Only a page on screen can hold the reader's place: mid-seek the tracked
      // page is pages off, and anchoring to it lands nowhere the reader was. A
      // background tab has no boxes at all, so it takes none either.
      return pageRect && pageRect.bottom > rect.top && pageRect.top < rect.bottom
        ? anchorOnPage(
            currentPage.get(),
            pageRect,
            rect.left + rect.width / 2,
            rect.top,
          )
        : null
    }

    const recordHorizontal = () => {
      if (
        pendingScrollRef.current !== null ||
        !viewerSizeCommitted(viewer, committedSizeRef.current)
      ) {
        return
      }

      if (lastAppliedScrollLeftRef.current !== null) {
        const applied = lastAppliedScrollLeftRef.current

        if (Math.abs(viewer.scrollLeft - applied) < 0.5) {
          return
        }

        lastAppliedScrollLeftRef.current = null
      }

      horizontalFractionRef.current = horizontalAxisFraction(
        viewer.scrollLeft,
        viewer.scrollWidth,
        viewer.clientWidth,
        CONTENT_PADDING_X,
      )
    }

    const handleScroll = () => {
      if (
        pendingScrollRef.current !== null ||
        !viewerSizeCommitted(viewer, committedSizeRef.current)
      ) {
        return
      }

      if (lastAppliedScrollLeftRef.current !== null) {
        const applied = lastAppliedScrollLeftRef.current
        lastAppliedScrollLeftRef.current = null

        if (Math.abs(viewer.scrollLeft - applied) < 0.5) {
          return
        }
      }

      horizontalFractionRef.current = horizontalAxisFraction(
        viewer.scrollLeft,
        viewer.scrollWidth,
        viewer.clientWidth,
        CONTENT_PADDING_X,
      )
    }

    // A hidden tab has no layout box and the observer reports 0x0; committing
    // that loses the reader's place. Hold the last real geometry instead.
    const commitSize = () => {
      const { height, width } = viewerLayoutSize(viewer, true)

      if (width <= 0 || height <= 0) {
        return
      }

      const committed = committedSizeRef.current

      if (width === committed.width && height === committed.height) {
        return
      }

      // Skip the first size, which has no reading position behind it, and any
      // pending seek — a returning tab finds its page its own way.
      if (committed.width > 0 && pendingScrollRef.current === null) {
        resizeAnchorRef.current = readingAnchor()
        resizeHorizontalRef.current = horizontalFractionRef.current
      }

      if (width !== committed.width) {
        committed.width = width
        setViewerWidth(width)
      }

      if (height !== committed.height) {
        committed.height = height
        setViewerHeight(Math.max(0, height - viewerTopInset(viewer)))
      }
    }

    commitSizeRef.current = commitSize
    let compositorTimer: ReturnType<typeof setTimeout> | undefined

    // Layout tracks the window in real time; only the PDFium renders are
    // debounced.
    const resizeObserver = new ResizeObserver(() => {
      if (!viewer.dataset.resizeCompositing) {
        viewer.dataset.resizeCompositing = "true"
      }
      clearTimeout(compositorTimer)
      compositorTimer = setTimeout(() => {
        delete viewer.dataset.resizeCompositing
      }, RESIZE_COMPOSITOR_SETTLE_MS)
      // Observers run between layout and paint; a scheduled render lands after
      // the paint, which would show the new window holding the old layout.
      flushSync(commitSize)
    })
    // The render flushed above adds and removes scrollbars, which resize the
    // viewer's content box; reported off the viewer itself, that change would
    // wait a frame behind a loop error. Its border box no render moves, and the
    // client box is watched one level down, where the same frame reports it.
    resizeObserver.observe(viewer, { box: "border-box" })

    if (clientBoxRef.current) {
      resizeObserver.observe(clientBoxRef.current)
    }

    viewer.addEventListener("scroll", handleScroll, { passive: true })
    window.addEventListener(VIEWER_WILL_MOVE_EVENT, recordHorizontal)

    return () => {
      viewer.removeEventListener("scroll", handleScroll)
      window.removeEventListener(VIEWER_WILL_MOVE_EVENT, recordHorizontal)
      resizeObserver.disconnect()
      clearTimeout(compositorTimer)
      delete viewer.dataset.resizeCompositing
    }
  }, [])

  // A layout effect, so the correction lands in the same frame as the new size
  // and the reader sees the column change width, not the document jump.
  useLayoutEffect(() => {
    const anchor = resizeAnchorRef.current
    const horizontal = resizeHorizontalRef.current
    const viewer = viewerRef.current

    resizeAnchorRef.current = null
    resizeHorizontalRef.current = null

    // A queued seek owns the offset instead: it names a page in the layout just
    // made, while the anchor describes one that was never committed.
    if (!viewer || pendingScrollRef.current !== null) {
      return
    }

    if (horizontal !== null) {
      applyHorizontalFraction(viewer, horizontal)
    }

    if (anchor) {
      const page = viewer.querySelector<HTMLElement>(
        `[data-page-number="${anchor.pageNumber}"]`,
      )

      if (page) {
        const correction = anchorCorrection(anchor, page.getBoundingClientRect())

        if (Math.abs(correction.top) >= 0.5) {
          viewer.scrollTop = Math.round(viewer.scrollTop + correction.top)
        }

        // The offset a jump landed at belongs to the old layout.
        currentPage.reland()
      }
    }
  }, [applyHorizontalFraction, currentPage, viewerHeight, viewerRef, viewerWidth])

  useLayoutEffect(() => {
    const viewer = viewerRef.current

    if (!active || !viewer) {
      return
    }

    // A tab hidden through a resize holds an offset into a stale layout; seek the
    // page once the new size is committed, as a layout effect or never at all.
    if (
      !restoringRecentView &&
      !viewerSizeCommitted(viewer, committedSizeRef.current)
    ) {
      pendingScrollRef.current = {
        horizontal: "preserve",
        pageNumber: currentPage.get(),
      }
    }

    // The observer's report lands after the browser paints the old layout: for a
    // tab never shown, pages fitted to no width at all, so at the minimum zoom.
    commitSizeRef.current()
  }, [active, currentPage, restoringRecentView])

  // For the switch nobody pressed: a merge past a one-page document's spread
  // brings book view back. A seek already queued is the more specific target.
  // Runs ahead of the commit below, which settles the seek this may queue.
  useLayoutEffect(() => {
    if (laidOutViewModeRef.current === viewMode) {
      return
    }

    laidOutViewModeRef.current = viewMode

    if (pendingScrollRef.current === null) {
      pendingScrollRef.current = {
        horizontal: "center",
        pageNumber: currentPage.get(),
      }
    } else {
      pendingScrollRef.current.horizontal = "center"
    }
  }, [currentPage, viewMode])

  // The target exists only once the new layout has mounted, so the scroll waits
  // for the commit — or, for a tab returning to a resized window, the geometry.
  useLayoutEffect(() => {
    const pending = pendingScrollRef.current
    const viewer = viewerRef.current

    if (pending === null || !viewer) {
      return
    }

    // The jump reads as a view swap rather than a scroll, so it lands instantly.
    // It keeps the reader's page rather than going to one: the sidebar follows a
    // `goTo`, and would pull back a column the reader scrolled on.
    currentPage.reland(pending.pageNumber)
    seekPageTop(viewer, pending.pageNumber, "auto")

    if (pending.horizontal === "center") {
      centreViewerHorizontally(viewer)
      horizontalFractionRef.current = 0
      lastAppliedScrollLeftRef.current = viewer.scrollLeft
    } else {
      applyHorizontalFraction(viewer, horizontalFractionRef.current)
    }

    // The viewer may still be resizing after the seek was measured; hold the
    // page until settled, so the last seek stands.
    if (viewerSizeCommitted(viewer, committedSizeRef.current)) {
      pendingScrollRef.current = null
    }
  }, [applyHorizontalFraction, currentPage, viewerHeight, viewerRef, viewerWidth, viewMode])

  return {
    clientBoxRef,
    committedSizeRef,
    hasPendingScroll,
    queueViewModeScroll,
    syncHorizontal,
    viewerHeight,
    viewerWidth,
  }
}
