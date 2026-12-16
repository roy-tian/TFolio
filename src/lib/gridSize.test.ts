import { describe, expect, it } from "bun:test"

import {
  GRID_SIZE_DEFAULT,
  GRID_SIZE_MAX,
  GRID_SIZE_MIN,
  gridSizeOf,
  gridSizePercent,
  stepGridSize,
  wheelGridSize,
} from "./gridSize"

describe("gridSizeOf", () => {
  it("opens at the default where nothing readable is stored", () => {
    expect(gridSizeOf(undefined)).toBe(GRID_SIZE_DEFAULT)
    expect(gridSizeOf("large")).toBe(GRID_SIZE_DEFAULT)
    expect(gridSizeOf(Number.NaN)).toBe(GRID_SIZE_DEFAULT)
  })

  it("keeps a hand-edited size within the range, in whole pixels", () => {
    expect(gridSizeOf(10)).toBe(GRID_SIZE_MIN)
    expect(gridSizeOf(5000)).toBe(GRID_SIZE_MAX)
    expect(gridSizeOf(301.6)).toBe(302)
  })
})

describe("stepGridSize", () => {
  it("steps a quarter of the default at a time, to round percentages", () => {
    expect(stepGridSize(GRID_SIZE_DEFAULT, 1)).toBe(300)
    expect(stepGridSize(GRID_SIZE_DEFAULT, -1)).toBe(180)
    expect(gridSizePercent(stepGridSize(GRID_SIZE_DEFAULT, 1))).toBe(125)
  })

  it("goes to the next rung from a size a drag left between two", () => {
    expect(stepGridSize(250, 1)).toBe(300)
    expect(stepGridSize(250, -1)).toBe(240)
  })

  it("stops at either end", () => {
    expect(stepGridSize(GRID_SIZE_MAX, 1)).toBe(GRID_SIZE_MAX)
    expect(stepGridSize(GRID_SIZE_MIN, -1)).toBe(GRID_SIZE_MIN)
  })
})

describe("wheelGridSize", () => {
  it("grows as the wheel turns away from the reader, and shrinks back", () => {
    expect(wheelGridSize(GRID_SIZE_DEFAULT, -100)).toBe(300)
    expect(wheelGridSize(300, 100)).toBe(GRID_SIZE_DEFAULT)
  })

  it("keeps a slow pinch's steps of less than a pixel", () => {
    let size = GRID_SIZE_MIN

    for (let frame = 0; frame < 100; frame += 1) {
      size = wheelGridSize(size, -1)
    }

    expect(size).toBeGreaterThan(GRID_SIZE_MIN + 20)
  })

  it("stays within the range however far it turns", () => {
    expect(wheelGridSize(GRID_SIZE_DEFAULT, -10_000)).toBe(GRID_SIZE_MAX)
    expect(wheelGridSize(GRID_SIZE_DEFAULT, 10_000)).toBe(GRID_SIZE_MIN)
  })
})
