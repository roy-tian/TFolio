import { describe, expect, test } from "bun:test"

import { isAdminPolicy } from "./adminPolicy"

describe("isAdminPolicy", () => {
  test("accepts the backend's shape", () => {
    expect(isAdminPolicy({ disableDownloads: true, disableUpdates: false })).toBe(
      true,
    )
  })

  test("rejects anything it cannot read as both switches", () => {
    expect(isAdminPolicy(null)).toBe(false)
    expect(isAdminPolicy({ disableUpdates: true })).toBe(false)
    expect(isAdminPolicy({ disableDownloads: 1, disableUpdates: 0 })).toBe(false)
  })
})
