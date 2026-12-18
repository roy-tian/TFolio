import { describe, expect, it } from "bun:test"

import {
  clampPageNumbersStart,
  draftFirstPrinted,
  draftFromConfig,
  draftFromPreferences,
  draftPlacement,
  draftWithPlacement,
  defaultPageNumbersPreferences,
  isPageNumbersPreferences,
  pageNumbersFit,
  pageNumbersLabel,
  pageNumbersPreferences,
  parsePageNumbersDraft,
  samePageNumbersConfig,
  type PageNumbersConfig,
  type PageNumbersDraft,
} from "@/lib/pageNumbers"

function config(overrides: Partial<PageNumbersConfig> = {}): PageNumbersConfig {
  return {
    mode: "single",
    position: "bottomCenter",
    range: null,
    smartColor: true,
    start: null,
    blankNumbered: true,
    blankCounted: true,
    ...overrides,
  }
}

function draft(overrides: Partial<PageNumbersDraft> = {}): PageNumbersDraft {
  return {
    mode: "single",
    position: "bottomCenter",
    smartColor: true,
    blankNumbered: true,
    blankCounted: true,
    range: "",
    start: "",
    ...overrides,
  }
}

describe("parsePageNumbersDraft", () => {
  it("round-trips a sheet range through the real pages the engine stamps", () => {
    const padding = [1, 4].map((after) => ({ after, height: 842, width: 595 }))
    const parse = (range: string) => parsePageNumbersDraft(draft({ range }), 5, padding)

    expect(parse("1-7").config?.range).toBeNull()
    expect(parse("3").config?.range).toEqual([2, 2])
    expect(parse("2-5").error).toBe("padding")
    expect(parse("3-6").error).toBe("padding")
    expect(parse("6").error).toBe("padding")
    expect(parse("8").error).toBe("range")
    const applied = parse("3-7").config!
    expect(applied.range).toEqual([2, 5])
    expect(draftFromConfig(applied, 5, padding).range).toBe("3-7")
    expect(draftFromConfig(config(), 5, padding).range).toBe("1-7")
  })

  it("numbers every page when the range is blank", () => {
    const { config: parsed, error } = parsePageNumbersDraft(draft(), 10)

    expect(error).toBeNull()
    expect(parsed).toEqual(config())
  })

  it("reads a valid range", () => {
    const { config: parsed, error } = parsePageNumbersDraft(
      draft({ range: " 2 - 4 " }),
      10,
    )

    expect(error).toBeNull()
    expect(parsed?.range).toEqual([2, 4])
  })

  it("reads the whole document as no range at all", () => {
    const { config: parsed, error } = parsePageNumbersDraft(
      draft({ range: "1-10" }),
      10,
    )

    expect(error).toBeNull()
    expect(parsed?.range).toBeNull()
  })

  it("reads a single page as a one-page range", () => {
    expect(parsePageNumbersDraft(draft({ range: "3" }), 10).config?.range).toEqual(
      [3, 3],
    )
    expect(parsePageNumbersDraft(draft({ range: "3-3" }), 10).config?.range).toEqual(
      [3, 3],
    )
    expect(parsePageNumbersDraft(draft({ range: "  " }), 10).config?.range).toBeNull()
  })

  it("rejects an unusable range", () => {
    const cases = [
      "0-4", "5-4", "1-11", "1.5-4", "11", "0", "-1", "3-", "-4",
      "1-2-3", "1,3", "abc", "1e1", "1-999999999999999999999",
    ]

    for (const range of cases) {
      const { config: parsed, error } = parsePageNumbersDraft(draft({ range }), 10)
      expect(parsed).toBeNull()
      expect(error).toBe("range")
    }
  })

  it("treats a blank start as document positions", () => {
    expect(parsePageNumbersDraft(draft({ start: "  " }), 10).config?.start).toBeNull()
  })

  it("reads a custom start up to the maximum start ceiling", () => {
    expect(parsePageNumbersDraft(draft({ start: "10" }), 10).config?.start).toBe(10)
    expect(parsePageNumbersDraft(draft({ start: "11" }), 10).config?.start).toBe(11)
    expect(parsePageNumbersDraft(draft({ start: "99999" }), 1).config?.start).toBe(99999)

    for (const start of ["0", "-1", "100000", "abc", "1.5"]) {
      const { config: parsed, error } = parsePageNumbersDraft(draft({ start }), 10)
      expect(parsed).toBeNull()
      expect(error).toBe("start")
    }
  })

  it("gives an uncounted blank page no number to print", () => {
    const parsed = parsePageNumbersDraft(
      draft({ blankCounted: false, blankNumbered: true }),
      10,
    ).config

    expect(parsed?.blankCounted).toBe(false)
    expect(parsed?.blankNumbered).toBe(false)
  })
})

describe("pageNumbersFit", () => {
  it("holds a whole-document config at any length, a range only while it fits", () => {
    expect(pageNumbersFit(config(), 1)).toBe(true)
    expect(pageNumbersFit(config({ range: [2, 5] }), 5)).toBe(true)
    expect(pageNumbersFit(config({ range: [2, 5] }), 4)).toBe(false)
    expect(pageNumbersFit(config({ start: 15 }), 2)).toBe(true)
    expect(pageNumbersFit(config({ start: 100_000 }), 2)).toBe(false)
  })
})

describe("clampPageNumbersStart", () => {
  it("snaps a start back within the allowed start range", () => {
    expect(clampPageNumbersStart("100000")).toBe("99999")
    expect(clampPageNumbersStart("0")).toBe("1")
    expect(clampPageNumbersStart("-4")).toBe("1")
    expect(clampPageNumbersStart(" 1.5 ")).toBe("2")
  })

  it("leaves a valid start alone, including continuation starts past page count", () => {
    expect(clampPageNumbersStart("1")).toBe("1")
    expect(clampPageNumbersStart("11")).toBe("11")
    expect(clampPageNumbersStart("99999")).toBe("99999")
  })

  it("keeps a blank field blank, and anything unreadable as it is", () => {
    expect(clampPageNumbersStart("")).toBe("")
    expect(clampPageNumbersStart("   ")).toBe("")
    expect(clampPageNumbersStart("abc")).toBe("abc")
  })
})

describe("samePageNumbersConfig", () => {
  it("compares by field, including the range tuple", () => {
    expect(samePageNumbersConfig(config(), config())).toBe(true)
    expect(
      samePageNumbersConfig(config({ range: [1, 3] }), config({ range: [1, 3] })),
    ).toBe(true)
    expect(
      samePageNumbersConfig(config({ range: [1, 3] }), config({ range: [1, 4] })),
    ).toBe(false)
    expect(samePageNumbersConfig(config(), config({ smartColor: false }))).toBe(
      false,
    )
    expect(samePageNumbersConfig(config(), config({ blankCounted: false }))).toBe(
      false,
    )
    expect(samePageNumbersConfig(null, null)).toBe(true)
    expect(samePageNumbersConfig(config(), null)).toBe(false)
  })
})

describe("draft round trips", () => {
  it("restores an existing config into an editable draft", () => {
    for (const position of ["bottomLeft", "bottomRight"] as const) {
      const source = config({ position, range: [2, 5], start: 3 })
      const { config: parsed } = parsePageNumbersDraft(draftFromConfig(source, 10), 10)

      expect(parsed).toEqual(source)
    }
  })

  it("opens fresh from preferences on the whole document", () => {
    const fresh = draftFromPreferences(defaultPageNumbersPreferences, 10)

    expect(fresh.range).toBe("1-10")
    expect(fresh.start).toBe("1")
    expect(fresh.smartColor).toBe(true)
    expect(fresh.blankNumbered).toBe(true)
    expect(fresh.blankCounted).toBe(true)
    expect(parsePageNumbersDraft(fresh, 10).config?.range).toBeNull()
  })

  it("spells the document out for a config that numbers every page", () => {
    expect(draftFromConfig(config(), 10)).toMatchObject({
      range: "1-10",
    })
  })

  it("leaves the range blank with no document to measure", () => {
    const fresh = draftFromPreferences(defaultPageNumbersPreferences, 0)

    expect(fresh.range).toBe("")
  })
})

describe("placement", () => {
  it("reads the mode and position back as one choice", () => {
    const fresh = draftFromPreferences(defaultPageNumbersPreferences, 10)

    expect(draftPlacement(fresh)).toBe("auto")
    expect(draftPlacement({ ...fresh, mode: "single" })).toBe("bottomCenter")
    expect(
      draftPlacement({ ...fresh, mode: "single", position: "bottomLeft" }),
    ).toBe("bottomLeft")
    expect(
      draftPlacement({ ...fresh, mode: "single", position: "bottomRight" }),
    ).toBe("bottomRight")
  })

  it("remembers the fixed place a reader leaves for the mirrored one", () => {
    for (const position of ["bottomLeft", "bottomRight"] as const) {
      const fixed = draftWithPlacement(
        draftFromPreferences(defaultPageNumbersPreferences, 10),
        position,
      )
      const auto = draftWithPlacement(fixed, "auto")

      expect(auto.mode).toBe("duplex")
      expect(draftPlacement(draftWithPlacement(auto, position))).toBe(position)
      expect(auto.position).toBe(position)
    }
  })
})

describe("preferences", () => {
  it("keeps only the style, never the document-relative range or start", () => {
    expect(
      pageNumbersPreferences(
        config({
          position: "bottomRight",
          range: [2, 4],
          start: 9,
          smartColor: false,
          blankNumbered: false,
        }),
      ),
    ).toEqual({
      mode: "single",
      position: "bottomRight",
      smartColor: false,
      blankNumbered: false,
      blankCounted: true,
    })
  })

  it("rejects a record the stored file could have been edited into", () => {
    const stored = pageNumbersPreferences(config())

    expect(isPageNumbersPreferences(stored)).toBe(true)
    expect(isPageNumbersPreferences({ ...stored, position: "bottomLeft" })).toBe(true)
    expect(isPageNumbersPreferences(null)).toBe(false)
    expect(isPageNumbersPreferences({ ...stored, mode: "triple" })).toBe(false)
    expect(isPageNumbersPreferences({ ...stored, blankCounted: "yes" })).toBe(false)
    // A record from before the blank-page rules existed is not one either: the
    // dialog falls back to its defaults rather than to half a style.
    const { blankCounted, ...older } = stored
    expect(isPageNumbersPreferences(older)).toBe(false)
  })
})

describe("draftFirstPrinted", () => {
  it("counts preceding padding only when the numbering includes blanks", () => {
    const padding = [{ after: 1, height: 842, width: 595 }]

    expect(draftFirstPrinted(draft({ range: "2-4" }), padding)).toBe(3)
    expect(draftFirstPrinted(draft({ range: "3", blankCounted: false }), padding)).toBe(2)
    expect(draftFirstPrinted(draft({ range: "3", start: "8" }), padding)).toBe(8)
  })

  it("prefers a custom start, then the range's first page, then one", () => {
    expect(draftFirstPrinted(draft())).toBe(1)
    expect(draftFirstPrinted(draft({ range: "4-10" }))).toBe(4)
    expect(draftFirstPrinted(draft({ range: "4" }))).toBe(4)
    expect(draftFirstPrinted(draft({ range: "4-", start: "12" }))).toBe(12)
    expect(draftFirstPrinted(draft({ start: "not a number" }))).toBe(1)
    expect(draftFirstPrinted(draft({ start: "0" }))).toBe(1)
    expect(draftFirstPrinted(draft({ start: "999999999999999999999" }))).toBe(1)
    expect(draftFirstPrinted(draft({ range: "0-5" }))).toBe(1)
  })
})

describe("pageNumbersLabel", () => {
  it("wraps a number in em dashes", () => {
    expect(pageNumbersLabel(7)).toBe("— 7 —")
  })
})
