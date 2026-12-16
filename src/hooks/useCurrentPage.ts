import { useSyncExternalStore } from "react"

import { JUMP_ARRIVAL_MS, type JumpTarget } from "@/lib/pdf"

/**
 * The page being read, kept outside React state: scrolling moves it every few
 * hundred pixels, and as session state each move re-rendered the session's
 * whole toolbar and viewer mid-scroll. Only what shows the number subscribes;
 * everything else reads it when it acts.
 */
export type CurrentPage = {
  get: () => number
  /** The reader went to the page: it stays the page being read while it
      shows, though the view cannot bring it to the top (`pickReadingPage`). */
  goTo: (pageNumber: number) => void
  /** The jump `goTo` last made, which the tracker carries on and lets go. */
  jump: JumpTarget | null
  /** Incremented by every `goTo` call, even onto the same page, so sidebars
      that follow explicit jumps know one happened when `get()` stays put. */
  jumpCount: () => number
  /** Incremented only when navigation moves the reading position (`set`, `goTo`,
      or target-restoring `reland`), never on `renumbered`: sidebars ignore
      page-number shifts caused solely by structure edits. */
  moveCount: () => number
  /** A move of the view the app made itself, as a turn that shortens the
      document clamping the scroll, or a zoom or resize re-anchoring it: the
      jump lands again where it leaves its page, rather than read as the
      reader reading on. Passing `pageNumber` also restores a jump whose
      arrival window expired while waiting for delayed highlights; `settled`
      skips the smooth-scroll arrival lock when the scroll already landed. */
  reland: (pageNumber?: number, options?: { settled?: boolean }) => void
  /** An edit moved the pages, and the page being read, or the one in its
      place, is now `pageNumber`. Where the view holds that page in place
      (`held`), a jump on it moves with it and lands again; else the scroll
      it started now ends on other pages, so it goes. */
  renumbered: (pageNumber: number, held: boolean) => void
  /** Where the tracker puts the page being read. */
  set: (pageNumber: number) => void
  subscribe: (listener: () => void) => () => void
}

export function createCurrentPage(initial: number): CurrentPage {
  let pageNumber = initial
  let jumps = 0
  let moves = 0
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of listeners) {
      listener()
    }
  }
  const set = (next: number) => {
    if (next === pageNumber) {
      return
    }

    moves += 1
    pageNumber = next
    notify()
  }

  const store: CurrentPage = {
    get: () => pageNumber,
    goTo: (next) => {
      jumps += 1
      moves += 1
      store.jump = { landedTop: null, page: next, since: performance.now() }
      pageNumber = next
      // Told even when the page stays: the tracker lands a jump that scrolls
      // nothing at once, not on the reader's first scroll away.
      notify()
    },
    jump: null,
    jumpCount: () => jumps,
    moveCount: () => moves,
    reland: (target?: number, options?: { settled?: boolean }) => {
      const since = options?.settled ? -JUMP_ARRIVAL_MS : performance.now()

      if (target !== undefined) {
        if (target !== pageNumber) {
          moves += 1
        }

        store.jump = { landedTop: null, page: target, since }
        pageNumber = target
        notify()
      } else if (store.jump) {
        store.jump = { ...store.jump, landedTop: null, since }
        notify()
      }
    },
    renumbered: (next, held) => {
      store.jump =
        store.jump && held ? { landedTop: null, page: next, since: performance.now() } : null

      pageNumber = next
      notify()
    },
    set,
    subscribe: (listener) => {
      listeners.add(listener)

      return () => {
        listeners.delete(listener)
      }
    },
  }

  return store
}

export function useCurrentPage(currentPage: CurrentPage) {
  return useSyncExternalStore(currentPage.subscribe, currentPage.get)
}

/** Subscribes to a primitive derived from the current page so scrolling across
    pages that map to the same value triggers no re-render. */
export function useCurrentPageSelector<T>(
  currentPage: CurrentPage,
  select: (pageNumber: number) => T,
) {
  return useSyncExternalStore(currentPage.subscribe, () => select(currentPage.get()))
}
