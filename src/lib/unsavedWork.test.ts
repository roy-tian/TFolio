import { afterEach, describe, expect, test } from "bun:test"
import { clearMocks } from "@tauri-apps/api/mocks"

import { mockUpdateWindows } from "./test-support/updateWindows"
import { unsavedWorkElsewhere, updateNeedsConfirmation, workElsewhere } from "./unsavedWork"

afterEach(() => {
  clearMocks()
  Reflect.deleteProperty(globalThis, "window")
})

describe("update confirmation across windows", () => {
  test("skips confirmation in a clean single window", async () => {
    mockUpdateWindows({})
    expect(await updateNeedsConfirmation(() => false)).toBe(false)
  })

  test("keeps confirmation for local edits", async () => {
    const { requests } = mockUpdateWindows({ "window-1": false })
    expect(await updateNeedsConfirmation(() => true)).toBe(true)
    expect(requests).toEqual([])
  })

  test("skips confirmation only after every other window answers clean", async () => {
    const { listeners, requests } = mockUpdateWindows({
      "window-1": false, "window-2": false,
    })
    expect(await updateNeedsConfirmation(() => false)).toBe(false)
    expect(requests).toEqual(["window-1", "window-2"])
    expect(listeners.size).toBe(0)
  })

  test("keeps confirmation when another window has edits", async () => {
    mockUpdateWindows({ "window-1": false, "window-2": true })
    expect(await updateNeedsConfirmation(() => false)).toBe(true)
  })

  test("keeps confirmation when another window cannot answer", async () => {
    const { listeners } = mockUpdateWindows({ "window-1": null })
    expect(await updateNeedsConfirmation(() => false)).toBe(true)
    expect(listeners.size).toBe(0)
  })

  test("rechecks local work after collecting other windows' answers", async () => {
    mockUpdateWindows({ "window-1": false })
    let reads = 0
    expect(await updateNeedsConfirmation(() => ++reads > 1)).toBe(true)
  })
})

describe("unsaved work in other windows", () => {
  test("finds none where every other window answers clean", async () => {
    mockUpdateWindows({ "window-1": false })
    expect(await unsavedWorkElsewhere()).toBe(false)
  })

  test("asks nobody in a single window", async () => {
    const { requests } = mockUpdateWindows({})
    expect(await unsavedWorkElsewhere()).toBe(false)
    expect(requests).toEqual([])
  })

  test("finds it in the window that holds it", async () => {
    mockUpdateWindows({ "window-1": false, "window-2": true })
    expect(await unsavedWorkElsewhere()).toBe(true)
  })
})

describe("workElsewhere", () => {
  test("reports clean when no other window has unsaved edits or saves", async () => {
    mockUpdateWindows({ "window-1": false })
    expect(await workElsewhere()).toEqual({ saving: false, unsaved: false })
  })

  test("distinguishes saving-only from unsaved-edits windows", async () => {
    mockUpdateWindows({ "window-1": { saving: true, unsaved: false } })
    expect(await workElsewhere()).toEqual({ saving: true, unsaved: false })

    mockUpdateWindows({ "window-1": { saving: false, unsaved: true } })
    expect(await workElsewhere()).toEqual({ saving: false, unsaved: true })
  })

  test("merges saving and unsaved across multiple windows", async () => {
    mockUpdateWindows({
      "window-1": { saving: true, unsaved: false },
      "window-2": { saving: false, unsaved: true },
    })
    expect(await workElsewhere()).toEqual({ saving: true, unsaved: true })
  })

  test("answers without waiting out the timeout when requests cannot be sent", async () => {
    mockUpdateWindows({ "window-1": "unreachable", "window-2": "unreachable" })
    const started = performance.now()

    expect(await workElsewhere()).toEqual({ saving: false, unsaved: true })
    expect(performance.now() - started).toBeLessThan(500)
  })

  test("still learns of a save elsewhere when another window is unreachable", async () => {
    mockUpdateWindows({
      "window-1": "unreachable",
      "window-2": { saving: true, unsaved: false },
    })
    const started = performance.now()

    expect(await workElsewhere()).toEqual({ saving: true, unsaved: true })
    expect(performance.now() - started).toBeLessThan(500)
  })
})
