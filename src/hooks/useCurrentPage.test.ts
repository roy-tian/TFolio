import { describe, expect, test } from "bun:test"

import { createCurrentPage } from "@/hooks/useCurrentPage"
import { JUMP_ARRIVAL_MS, pickReadingPage } from "@/lib/pdf"

describe("createCurrentPage", () => {
  test("bumps jumpCount only on goTo, never on set, reland, or renumbered", () => {
    const page = createCurrentPage(1)

    expect(page.jumpCount()).toBe(0)
    expect(page.moveCount()).toBe(0)
    page.set(1)
    expect(page.moveCount()).toBe(0)
    page.set(2)
    expect(page.jumpCount()).toBe(0)
    expect(page.moveCount()).toBe(1)

    page.goTo(2)
    expect(page.jumpCount()).toBe(1)
    expect(page.moveCount()).toBe(2)
    expect(page.jump?.page).toBe(2)

    page.reland()
    expect(page.jumpCount()).toBe(1)
    expect(page.moveCount()).toBe(2)

    page.renumbered(3, true)
    expect(page.jumpCount()).toBe(1)
    expect(page.moveCount()).toBe(2)
    expect(page.get()).toBe(3)
  })

  test("reland(pageNumber) restores an expired jump without bumping jumpCount", () => {
    const page = createCurrentPage(1)
    let notifications = 0
    page.subscribe(() => {
      notifications += 1
    })

    page.goTo(5)
    expect(page.jumpCount()).toBe(1)
    expect(page.moveCount()).toBe(1)
    // Simulates the tracker expiring the jump after JUMP_ARRIVAL_MS and
    // reverting currentPage before delayed search highlights mount.
    page.jump = null
    page.set(2)
    expect(page.get()).toBe(2)
    expect(page.moveCount()).toBe(2)

    const before = notifications
    page.reland(5)

    expect(page.get()).toBe(5)
    expect(page.jump).toMatchObject({ landedTop: null, page: 5 })
    expect(page.jumpCount()).toBe(1)
    expect(page.moveCount()).toBe(3)
    expect(notifications).toBe(before + 1)

    // Without a target page, reland remains a no-op once the jump has gone.
    page.jump = null
    const after = notifications
    page.reland()
    expect(page.jump).toBeNull()
    expect(page.moveCount()).toBe(3)
    expect(notifications).toBe(after)
  })

  test("settled reland holds the target immediately without a smooth-scroll arrival lock", () => {
    const page = createCurrentPage(5)

    page.reland(5, { settled: true })
    expect(page.jump).toEqual({ landedTop: null, page: 5, since: -JUMP_ARRIVAL_MS })
    expect(page.jumpCount()).toBe(0)
    expect(page.moveCount()).toBe(0)

    const pages = [
      { bottom: 240, pageNumber: 4, top: 60 },
      { bottom: 440, pageNumber: 5, top: 260 },
    ]
    const landed = pickReadingPage(
      pages,
      { bottom: 700, scrollTop: 500, top: 0 },
      page.jump,
      100,
    )
    expect(landed.page).toBe(5)
    expect(landed.jump?.landedTop).toBe(500)

    // Scrolling away past the hold share releases page 5 right away even at t=100ms.
    const scrolledAway = pickReadingPage(
      pages,
      { bottom: 700, scrollTop: 200, top: 0 },
      landed.jump,
      100,
    )
    expect(scrolledAway.page).toBe(4)
    expect(scrolledAway.jump).toBeNull()
  })
})
