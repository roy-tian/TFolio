import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react"

import { useDebouncedValue } from "@/hooks/useDebouncedValue"
import {
  clampGridSize,
  GRID_SIZE_DEFAULT,
  GRID_SIZE_MAX,
  GRID_SIZE_MIN,
  readStoredGridSize,
  stepGridSize,
  storeGridSize,
  wheelGridSize,
} from "@/lib/gridSize"
import { subscribeSettings } from "@/lib/settings"
import { normalizeWheelDelta } from "@/lib/zoom"

// Long enough for a slider drag or a pinch to pass without every page in view
// rendering at each size on the way.
const RENDER_SETTLE_MS = 200
// A wheel gesture writes the size it ends on, not each one it passes.
const WHEEL_SETTLE_MS = 300

/**
 * The page grid's cell, the same in every tab and window: the reader's, kept
 * in the settings file. A drag or a wheel gesture shows its sizes here first
 * and keeps the one it ends on. Ctrl and the wheel, or a pinch, over `wheelRef`
 * resize the cells while `enabled`.
 */
export function useGridSize(wheelRef: RefObject<HTMLElement | null>, enabled: boolean) {
  const stored = useSyncExternalStore(subscribeSettings, readStoredGridSize)
  const [previewed, setPreviewed] = useState<number | null>(null)
  const size = previewed ?? stored
  const renderSize = useDebouncedValue(size, RENDER_SETTLE_MS)
  const sizeRef = useRef(size)
  const previewingRef = useRef(false)

  sizeRef.current = size

  const preview = useCallback((next: number) => {
    sizeRef.current = clampGridSize(next)
    previewingRef.current = true
    setPreviewed(sizeRef.current)
  }, [])

  const commit = useCallback((next: number) => {
    sizeRef.current = clampGridSize(next)
    previewingRef.current = false
    storeGridSize(sizeRef.current)
    setPreviewed(null)
  }, [])

  const step = useCallback(
    (direction: 1 | -1) => commit(stepGridSize(sizeRef.current, direction)),
    [commit],
  )

  const reset = useCallback(() => commit(GRID_SIZE_DEFAULT), [commit])

  useEffect(() => {
    const target = wheelRef.current

    if (!enabled || !target) {
      return
    }

    let frame = 0
    let settle = 0
    let pendingDelta = 0
    // The gesture's size before rounding, so sub-pixel steps add up.
    let exact: number | null = null

    const handleWheel = (event: WheelEvent) => {
      // ctrlKey is also how a browser reports a trackpad pinch; anything else
      // scrolls the grid.
      if (!event.ctrlKey && !event.metaKey) {
        return
      }

      // Without this the WebView zooms the whole app.
      event.preventDefault()
      pendingDelta += normalizeWheelDelta(event.deltaY, event.deltaMode)

      if (frame) {
        return
      }

      frame = requestAnimationFrame(() => {
        frame = 0
        // A key or the slider may have moved the size since the last frame.
        const from =
          exact !== null && clampGridSize(exact) === sizeRef.current ? exact : sizeRef.current
        exact = wheelGridSize(from, pendingDelta)
        preview(exact)
        pendingDelta = 0
        window.clearTimeout(settle)
        settle = window.setTimeout(() => {
          settle = 0
          exact = null
          commit(sizeRef.current)
        }, WHEEL_SETTLE_MS)
      })
    }

    target.addEventListener("wheel", handleWheel, { passive: false })

    return () => {
      target.removeEventListener("wheel", handleWheel)
      cancelAnimationFrame(frame)
      window.clearTimeout(settle)

      // A gesture or a slider drag cut short still keeps the size it showed:
      // a preview left standing would outrank the size every other tab takes.
      if (previewingRef.current) {
        commit(sizeRef.current)
      }
    }
  }, [commit, enabled, preview, wheelRef])

  return {
    canGrow: size < GRID_SIZE_MAX,
    canShrink: size > GRID_SIZE_MIN,
    commit,
    preview,
    renderSize,
    reset,
    size,
    step,
  }
}

export type GridSize = ReturnType<typeof useGridSize>
