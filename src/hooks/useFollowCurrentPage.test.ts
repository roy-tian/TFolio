import { describe, expect, test } from "bun:test"

import { decideFollow } from "@/hooks/useFollowCurrentPage"

describe("decideFollow", () => {
  test("scrolls instantly on first visible layout", () => {
    expect(decideFollow(null, { jump: 0, key: 1, move: 0 })).toEqual({
      action: "scroll",
      behavior: "instant",
      next: { jump: 0, key: 1, move: 0 },
    })
  })

  test("ignores re-renders with identical state", () => {
    const state = { jump: 1, key: 5, move: 2 }

    expect(decideFollow(state, { ...state })).toEqual({ action: "ignore" })
  })

  test("absorbs key changes caused solely by structure renumbering without scrolling", () => {
    const last = { jump: 1, key: 50, move: 3 }
    const next = { jump: 1, key: 51, move: 3 }

    expect(decideFollow(last, next)).toEqual({
      action: "absorb",
      next,
    })
  })

  test("absorbs moves that keep the same outline key without scrolling", () => {
    const last = { jump: 1, key: "chapter-2", move: 3 }
    const next = { jump: 1, key: "chapter-2", move: 4 }

    expect(decideFollow(last, next)).toEqual({
      action: "absorb",
      next,
    })
  })

  test("scrolls smoothly when navigation moves to a different key", () => {
    const last = { jump: 1, key: 50, move: 3 }
    const next = { jump: 1, key: 51, move: 4 }

    expect(decideFollow(last, next)).toEqual({
      action: "scroll",
      behavior: "smooth",
      next,
    })
  })

  test("scrolls smoothly on an explicit jump even when the key stays the same", () => {
    const last = { jump: 1, key: 50, move: 3 }
    const next = { jump: 2, key: 50, move: 4 }

    expect(decideFollow(last, next)).toEqual({
      action: "scroll",
      behavior: "smooth",
      next,
    })
  })
})
