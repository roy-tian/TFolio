import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react"

import type { CurrentPage } from "@/hooks/useCurrentPage"

// Matches the outline viewport's padding so a revealed row clears the edge.
const OUTLINE_REVEAL_MARGIN = 8

/** Scrolls an outline viewport no further than shows `row`, never moving
    clipped ancestors or scrolling sideways. */
export function scrollOutlineRowIntoView(
  nav: HTMLElement,
  row: HTMLElement,
  behavior: ScrollBehavior,
) {
  const navBox = nav.getBoundingClientRect()
  const rowBox = row.getBoundingClientRect()

  if (rowBox.top < navBox.top + OUTLINE_REVEAL_MARGIN) {
    nav.scrollBy({ behavior, top: rowBox.top - navBox.top - OUTLINE_REVEAL_MARGIN })
  } else if (rowBox.bottom > navBox.bottom - OUTLINE_REVEAL_MARGIN) {
    nav.scrollBy({ behavior, top: rowBox.bottom - navBox.bottom + OUTLINE_REVEAL_MARGIN })
  }
}

type FollowCurrentPageOptions<K> = {
  active: boolean
  currentPage: CurrentPage
  /** Active key reflected by the current render (page number or outline row key). */
  key: K
  /** Computes the key for a page number from the latest rendered props, so
      same-key `goTo` jumps scroll imperatively without forcing a re-render. */
  keyForPage: (pageNumber: number) => K
  /** Scrolls the active item into view; returns false while the viewport or
      target is hidden or not yet laid out. */
  scroll: (behavior: ScrollBehavior) => boolean
  /** Re-runs the layout check when caller readiness changes (e.g. grid columns, drag/edit). */
  readySignal?: unknown
}

export type FollowState<K> = { jump: number; key: K; move: number }

export type FollowDecision<K> =
  | { action: "ignore" }
  | { action: "absorb"; next: FollowState<K> }
  | { action: "scroll"; behavior: ScrollBehavior; next: FollowState<K> }

export function decideFollow<K>(
  last: FollowState<K> | null,
  current: FollowState<K>,
): FollowDecision<K> {
  if (last === null) {
    return { action: "scroll", behavior: "instant", next: current }
  }

  if (last.jump === current.jump && last.move === current.move) {
    return Object.is(last.key, current.key)
      ? { action: "ignore" }
      : { action: "absorb", next: current }
  }

  if (last.jump === current.jump && Object.is(last.key, current.key)) {
    return { action: "absorb", next: current }
  }

  return { action: "scroll", behavior: "smooth", next: current }
}

/**
 * Follows the active item across a sidebar viewport: instantly on first
 * visible layout, smoothly when the active key changes, and imperatively
 * (without a React re-render) when an explicit `goTo` jump lands on the same
 * key after the reader scrolled the sidebar away.
 */
export function useFollowCurrentPage<K>({
  active,
  currentPage,
  key,
  keyForPage,
  readySignal,
  scroll,
}: FollowCurrentPageOptions<K>) {
  const followedRef = useRef<FollowState<K> | null>(null)
  const latestRef = useRef({ active, key, keyForPage, scroll })

  useLayoutEffect(() => {
    latestRef.current = { active, key, keyForPage, scroll }

    if (!active) {
      return
    }

    const decision = decideFollow(followedRef.current, {
      jump: currentPage.jumpCount(),
      key,
      move: currentPage.moveCount(),
    })

    if (decision.action === "ignore") {
      return
    }

    if (decision.action === "absorb") {
      followedRef.current = decision.next
      return
    }

    if (scroll(decision.behavior)) {
      followedRef.current = decision.next
    }
  }, [active, currentPage, key, keyForPage, readySignal, scroll])

  useEffect(() => {
    return currentPage.subscribe(() => {
      const state = latestRef.current
      const last = followedRef.current
      const jump = currentPage.jumpCount()
      const move = currentPage.moveCount()

      if (!state.active || last === null) {
        return
      }

      const nextKey = state.keyForPage(currentPage.get())

      // A same-key scroll advances no jump, so keep the baseline's `move`
      // current while the key stays unchanged (e.g., scrolling within one
      // outline section) — a later structure edit would otherwise mistake that
      // prior move for a jump to the renumbered key. Leave a changed key's
      // baseline intact so the layout effect still scrolls on commit.
      if (last.jump === jump) {
        if (last.move !== move && Object.is(nextKey, state.key)) {
          followedRef.current = { ...last, move }
        }
        return
      }

      // A key change triggers a React render whose `useLayoutEffect` scrolls
      // once the new active element is committed; only a same-key jump scrolls here.
      if (!Object.is(nextKey, state.key)) {
        return
      }

      if (state.scroll("smooth")) {
        followedRef.current = { jump, key: state.key, move }
      }
    })
  }, [currentPage])
}

/** Follows `[data-outline-current]` inside an outline `<nav>` viewport. */
export function useFollowOutlineRow({
  active,
  activeKey,
  currentPage,
  keyForPage,
  navRef,
  paused = false,
}: {
  active: boolean
  activeKey: string | null
  currentPage: CurrentPage
  keyForPage: (pageNumber: number) => string | null
  navRef: RefObject<HTMLElement | null>
  paused?: boolean
}) {
  const scroll = useCallback(
    (behavior: ScrollBehavior) => {
      const nav = navRef.current

      if (paused || !nav || nav.getClientRects().length === 0) {
        return false
      }

      const row = nav.querySelector<HTMLElement>("[data-outline-current]")

      if (!row) {
        return activeKey === null
      }

      scrollOutlineRowIntoView(nav, row, behavior)

      return true
    },
    [activeKey, navRef, paused],
  )

  useFollowCurrentPage({
    active,
    currentPage,
    key: activeKey,
    keyForPage,
    readySignal: paused,
    scroll,
  })
}
