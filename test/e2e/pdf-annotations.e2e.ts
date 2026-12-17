import { $, $$, browser, expect } from "@wdio/globals"
import "@wdio/tauri-service"

import {
  dropZoneButton,
  openPdfFromDisk,
  pageInk,
  renderedPage,
  refreshApp,
  seedSettings,
  textPdf,
  pressRedo,
} from "./helpers"

describe("TFolio annotations", () => {
  beforeEach(async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await dropZoneButton().waitForExist({ timeout: 30_000 })
    await openPdfFromDisk("text.pdf", textPdf())
    await renderedPage()
    await $("[data-page-number='1'] .pdf-text-layer span").waitForExist({
      timeout: 15_000,
    })
  })

  it("highlights the selected text, and undo takes it back", async () => {
    await expect($$(".pdf-text-layer span")).not.toBeElementsArrayOfSize(0)

    const clean = await pageInk()

    await $("button[aria-label='Highlight text']").click()
    await expect($("button[aria-label='Highlight text']")).toHaveAttribute(
      "aria-pressed",
      "true",
    )

    // The press matters — letting go only commits when the gesture began on the
    // text — so a bare pointerup would prove nothing a reader could reproduce.
    const selectedText = await browser.execute(() => {
      const span = document.querySelector(".pdf-text-layer span")

      if (!span) {
        return null
      }

      span.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))

      const range = document.createRange()
      range.selectNodeContents(span)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)

      return span.textContent
    })
    expect(selectedText).toContain("Highlight")

    await browser.execute(() => {
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
    })

    // The page is re-rastered by PDFium, so the ink arrives a beat after the
    // command does.
    await browser.waitUntil(async () => (await pageInk()) > clean, {
      timeout: 15_000,
      timeoutMsg: "the highlight never reached the page",
    })

    const highlighted = await pageInk()

    // Committing a mark clears the selection, so the tint left behind is the
    // drawn highlight rather than the browser's own.
    const stillSelected = await browser.execute(
      () => window.getSelection()?.toString() ?? "",
    )
    expect(stillSelected).toBe("")

    await $("button[aria-label^='Undo']").click()
    await browser.waitUntil(async () => (await pageInk()) === clean, {
      timeout: 15_000,
      timeoutMsg: "undo did not take the highlight back off the page",
    })

    // Exact, because a redo that ran the command twice would stack two highlights
    // and still pass any "more ink than clean" bar.
    await pressRedo()
    await browser.waitUntil(async () => (await pageInk()) === highlighted, {
      timeout: 15_000,
      timeoutMsg: "redo did not restore the highlight exactly",
    })
  })

  it("leaves undo alone until there is something to take back", async () => {
    await expect($("button[aria-label^='Undo']")).toBeDisabled()
  })

  // A selection outlives its drag, and committing on any release would mark that
  // stale one — pressing Undo would add a highlight with nothing left to undo.
  it("does not mark a stale selection when a toolbar button is clicked", async () => {
    const clean = await pageInk()

    await browser.execute(() => {
      const span = document.querySelector(".pdf-text-layer span")!
      const range = document.createRange()
      range.selectNodeContents(span)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    })

    await $("button[aria-label='Highlight text']").click()
    // The layout already shown: a press that changes nothing on the page.
    await $("button[aria-label='Single page']").click()
    await browser.pause(2500)

    await expect($("button[aria-label^='Undo']")).toBeDisabled()
    expect(await pageInk()).toBe(clean)
  })

  // A right-click is no drag: marking on its release would leave the page
  // menu's own highlight item to mark the same text a second time.
  it("leaves a right-clicked selection to the page menu", async () => {
    const clean = await pageInk()

    await $("button[aria-label='Highlight text']").click()
    await browser.execute(() => {
      const span = document.querySelector(".pdf-text-layer span")!
      const range = document.createRange()
      range.selectNodeContents(span)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)

      span.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2 }))
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 2 }))
    })
    await browser.pause(2500)

    await expect($("button[aria-label^='Undo']")).toBeDisabled()
    expect(await pageInk()).toBe(clean)
  })

  it("keeps both ends of a cross-page selection mounted until highlight commit", async () => {
    await refreshApp()
    await dropZoneButton().waitForExist({ timeout: 30_000 })
    await openPdfFromDisk("cross-page-text.pdf", textPdf(6))
    await renderedPage()
    await $("[data-page-number='1'] .pdf-text-layer span").waitForExist({
      timeout: 15_000,
    })
    const cleanFirst = await pageInk(1)

    await $("button[aria-label='Highlight text']").click()
    await browser.execute(() => {
      const span = document.querySelector<HTMLElement>(
        "[data-page-number='1'] .pdf-text-layer span",
      )!
      const text = span.firstChild!
      const range = document.createRange()

      span.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
      range.setStart(text, 0)
      range.collapse(true)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    })
    // Let the selection-drag retention reach every page shell before the
    // programmatic scroll stands in for native selection auto-scroll.
    await browser.pause(100)

    await browser.execute(() => {
      document
        .querySelector("[data-page-number='6']")!
        .scrollIntoView({ block: "center" })
    })
    await $("[data-page-number='6'] .pdf-text-layer span").waitForExist({
      timeout: 15_000,
    })
    await expect(
      $("[data-page-number='1'] .pdf-text-layer span"),
    ).toBeExisting()
    const cleanLast = await pageInk(6)

    await browser.execute(() => {
      const first = document.querySelector<HTMLElement>(
        "[data-page-number='1'] .pdf-text-layer span",
      )!.firstChild!
      const last = document.querySelector<HTMLElement>(
        "[data-page-number='6'] .pdf-text-layer span",
      )!.firstChild!
      const range = document.createRange()
      range.setStart(first, 0)
      range.setEnd(last, last.textContent!.length)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
    })

    await browser.waitUntil(async () => (await pageInk(6)) > cleanLast, {
      timeout: 15_000,
      timeoutMsg: "the last selected page was not highlighted",
    })
    await browser.execute(() => {
      document
        .querySelector("[data-page-number='1']")!
        .scrollIntoView({ block: "center" })
    })
    await $("[data-page-number='1'] canvas").waitForExist({ timeout: 15_000 })
    await browser.waitUntil(async () => (await pageInk(1)) > cleanFirst, {
      timeout: 15_000,
      timeoutMsg: "the evicted selection start was not highlighted",
    })
  })

  // Text runs ask for an I-beam while the rest of the page keeps the default
  // pointer; any active drawing tool must override both across the whole page.
  it("gives every drawing tool a pointer of its own over the page", async () => {
    // The rectangle takes the system crosshair; the other three carry a glyph
    // of their own, which reaches the page as an inlined image.
    const tools = [
      ["highlight", "Highlight text", "data:image/svg+xml"],
      ["rect", "Draw a rectangle", "crosshair"],
      ["textNote", "Add a note", "data:image/svg+xml"],
      ["eraser", "Erase a mark", "data:image/svg+xml"],
    ] as const
    const seen: string[] = []

    for (const [tool, label, pointer] of tools) {
      const toggle = $(`button[aria-label='${label}']`)

      await toggle.click()
      // The pointer follows the tool's state, so read it only once the toggle
      // says the press landed.
      await expect(toggle).toHaveAttribute("aria-pressed", "true")

      const cursors = await browser.execute(() => {
        const layer = document.querySelector(".pdf-text-layer")!
        const span = layer.querySelector("span")!
        const viewer = layer.closest("main")!

        return {
          layer: getComputedStyle(layer).cursor,
          span: getComputedStyle(span).cursor,
          tool: viewer.getAttribute("data-tool-cursor"),
          viewer: getComputedStyle(viewer).cursor,
        }
      })

      expect(cursors.tool).toBe(tool)
      expect(cursors.viewer).toContain(pointer)
      expect(cursors.layer).toBe(cursors.viewer)
      expect(cursors.span).toBe(cursors.viewer)
      seen.push(cursors.viewer)

      await toggle.click()
      await expect(toggle).toHaveAttribute("aria-pressed", "false")
    }

    // Four tools, four pointers: one shared with another would say nothing.
    expect(new Set(seen).size).toBe(tools.length)

    // With every tool off, blank areas on the page show the default arrow
    // pointer while selectable text runs show the I-beam.
    const idle = await browser.execute(() => {
      const layer = document.querySelector(".pdf-text-layer")!
      const span = layer.querySelector("span")!
      const layerBox = layer.getBoundingClientRect()
      const spanBox = span.getBoundingClientRect()
      const blankHit = document.elementFromPoint(layerBox.left + 8, layerBox.top + 8)!
      const textHit = document.elementFromPoint(
        spanBox.left + spanBox.width / 2,
        spanBox.top + spanBox.height / 2,
      )!

      return {
        blankCursor: getComputedStyle(blankHit).cursor,
        blankIsLayer: blankHit === layer,
        layer: getComputedStyle(layer).cursor,
        span: getComputedStyle(span).cursor,
        textCursor: getComputedStyle(textHit).cursor,
        textIsSpan: textHit === span,
      }
    })

    expect(idle.layer).toBe("default")
    expect(idle.span).toBe("text")
    expect(idle.blankIsLayer).toBe(true)
    expect(idle.blankCursor).toBe("default")
    expect(idle.textIsSpan).toBe(true)
    expect(idle.textCursor).toBe("text")

    // Clicking blank space does not flash the I-beam, whereas dragging out a
    // text selection holds it across blank margins until release.
    const drag = await browser.execute(() => {
      const layer = document.querySelector(".pdf-text-layer")!
      const span = layer.querySelector("span")!
      const viewer = layer.closest("main")!
      const layerBox = layer.getBoundingClientRect()
      const spanBox = span.getBoundingClientRect()

      const blankDown = {
        bubbles: true,
        button: 0,
        buttons: 1,
        cancelable: true,
        clientX: layerBox.left + 8,
        clientY: layerBox.top + 8,
        detail: 1,
      }
      layer.dispatchEvent(new MouseEvent("mousedown", blankDown))
      const blankClickCursor = getComputedStyle(layer).cursor
      document.dispatchEvent(new MouseEvent("mouseup", { ...blankDown, buttons: 0 }))

      const start = {
        bubbles: true,
        button: 0,
        buttons: 1,
        cancelable: true,
        clientX: spanBox.left + 2,
        clientY: spanBox.top + spanBox.height / 2,
        detail: 1,
      }
      span.dispatchEvent(new MouseEvent("mousedown", start))
      document.dispatchEvent(
        new MouseEvent("mousemove", { ...start, clientX: spanBox.left + 24 }),
      )
      const whileDragging = {
        layer: getComputedStyle(layer).cursor,
        viewer: getComputedStyle(viewer).cursor,
      }
      document.dispatchEvent(new MouseEvent("mouseup", { ...start, buttons: 0 }))
      const afterRelease = {
        layer: getComputedStyle(layer).cursor,
        span: getComputedStyle(span).cursor,
        viewer: getComputedStyle(viewer).cursor,
      }

      return { afterRelease, blankClickCursor, whileDragging }
    })

    expect(drag.blankClickCursor).toBe("default")
    expect(drag.whileDragging).toEqual({ layer: "text", viewer: "text" })
    expect(drag.afterRelease).toEqual({ layer: "default", span: "text", viewer: "default" })

    // A highlight drag still wears the highlighter, not the plain I-beam.
    await $("button[aria-label='Highlight text']").click()
    await expect($("button[aria-label='Highlight text']")).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    const highlightDrag = await browser.execute(() => {
      const layer = document.querySelector(".pdf-text-layer")!
      const span = layer.querySelector("span")!
      const viewer = layer.closest("main")!
      const spanBox = span.getBoundingClientRect()
      const start = {
        bubbles: true,
        button: 0,
        buttons: 1,
        cancelable: true,
        clientX: spanBox.left + 2,
        clientY: spanBox.top + spanBox.height / 2,
        detail: 1,
      }

      span.dispatchEvent(new MouseEvent("mousedown", start))
      document.dispatchEvent(
        new MouseEvent("mousemove", { ...start, clientX: spanBox.left + 24 }),
      )
      const active = {
        layer: getComputedStyle(layer).cursor,
        span: getComputedStyle(span).cursor,
        viewer: getComputedStyle(viewer).cursor,
      }
      document.dispatchEvent(new MouseEvent("mouseup", { ...start, buttons: 0 }))
      return active
    })

    expect(highlightDrag.viewer).toContain("data:image/svg+xml")
    expect(highlightDrag.layer).toBe(highlightDrag.viewer)
    expect(highlightDrag.span).toBe(highlightDrag.viewer)
  })
})
