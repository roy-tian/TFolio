import { $, $$, browser, expect } from "@wdio/globals"
import "@wdio/tauri-service"

import {
  activeSidebar,
  bandedPdf,
  emitDrag,
  minimalPdf,
  openPdfFromDisk,
  outlinedPdf,
  refreshApp,
  seedSettings,
  settingsHold,
  tooltipOn,
  writeScratchPdf,
} from "./helpers"
import { calibratePointer, doubleClickAt, pointer } from "./nativePointer"

const session = "[data-document-session][data-active='true']"
const grid = `${session} [data-slot='page-grid']`
const peek = "[data-slot='page-peek']"
const preview = (scope: string, pageNumber: number) =>
  `${scope} button[data-thumbnail-page='${pageNumber}']`

async function showGrid() {
  await $(`${session} [data-slot='status-bar'] button[data-view='grid']`).click()
  await $(grid).waitForExist()
}

function pageStatus() {
  return $(`${session} [data-slot='page-status']`).getAttribute("aria-label")
}

function pageCount(scope: string) {
  return browser.execute(
    (within: string) => document.querySelectorAll(`${within} button[data-thumbnail-page]`).length,
    scope,
  )
}

function selectedThumbs() {
  return browser.execute(
    (scope: string) =>
      Array.from(
        document.querySelectorAll(`${scope} button[data-thumbnail-page][aria-pressed='true']`),
        (button) => Number(button.getAttribute("data-thumbnail-page")),
      ).sort((left, right) => left - right),
    grid,
  )
}

function selectThumb(pageNumber: number, modifier: "ctrlKey" | "shiftKey") {
  return browser.execute((selector: string, key: string) => {
    document.querySelector(selector)!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, [key]: true }),
    )
  }, preview(grid, pageNumber), modifier)
}

/** Page numbers row by row, as the grid lays them out on screen. */
function rows() {
  return browser.execute((scope: string) => {
    const lines = new Map<number, number[]>()

    for (const button of document.querySelectorAll<HTMLElement>(
      `${scope} button[data-thumbnail-page]`,
    )) {
      const top = Math.round(button.closest("li")!.getBoundingClientRect().top)

      lines.set(top, [...(lines.get(top) ?? []), Number(button.dataset.thumbnailPage)])
    }

    return [...lines.entries()].sort(([a], [b]) => a - b).map(([, pages]) => pages)
  }, grid)
}

/** Hold one preview over the gap before another until the caller releases it. */
function holdThumbBefore(from: number, target: number) {
  return browser.execute(
    (fromSelector: string, targetSelector: string) => {
      const source = document.querySelector<HTMLElement>(fromSelector)!
      source.focus({ preventScroll: true })
      const fromBox = source.getBoundingClientRect()
      const targetBox = document.querySelector(targetSelector)!.getBoundingClientRect()
      const start = { x: fromBox.left + fromBox.width / 2, y: fromBox.top + fromBox.height / 2 }
      const dest = { x: targetBox.left + 6, y: targetBox.top + targetBox.height / 2 }

      source.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: start.x,
          clientY: start.y,
          isPrimary: true,
        }),
      )
      document.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: start.x, clientY: start.y + 12 }),
      )
      document.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: dest.x, clientY: dest.y }),
      )
      return dest
    },
    preview(grid, from),
    preview(grid, target),
  )
}

/** Each preview's ink, as a hash: a page's bands tell it from the others. */
function bandOrder() {
  return browser.execute((within: string) => {
    return Array.from(
      document.querySelectorAll<HTMLElement>(`${within} button[data-thumbnail-page]`),
      (button) => {
        const canvas = button.querySelector("canvas")!
        const copy = document.createElement("canvas")
        copy.width = canvas.width
        copy.height = canvas.height
        const context = copy.getContext("2d")!
        context.drawImage(canvas, 0, 0)
        const { data } = context.getImageData(0, 0, copy.width, copy.height)
        let hash = 0

        for (let index = 0; index < data.length; index += 4) {
          if (765 - data[index]! - data[index + 1]! - data[index + 2]! > 30) {
            hash = (hash * 31 + index) % 1_000_000_007
          }
        }

        return hash
      },
    )
  }, grid)
}

/** The long side of a page's paper: the cell it is sized to. */
function paperSide(scope: string, pageNumber = 1) {
  return browser.execute((selector: string) => {
    const box = document.querySelector(selector)!.getBoundingClientRect()

    return Math.round(Math.max(box.width, box.height))
  }, preview(scope, pageNumber))
}

/** How far below the top of the grid's view a page's cell stands. */
function cellTop(pageNumber: number) {
  return browser.execute(
    (scope: string, selector: string) => {
      const view = document.querySelector(scope)!.getBoundingClientRect()
      const cell = document.querySelector(selector)!.closest("[data-flip-key]")!

      return Math.round(cell.getBoundingClientRect().top - view.top)
    },
    grid,
    preview(grid, pageNumber),
  )
}

/** Ctrl and the wheel over the grid, as a mouse sends a notch of it. */
function wheelOverGrid(deltaY: number) {
  return browser.execute(
    (selector: string, delta: number) => {
      const target = document.querySelector(selector)!
      const box = target.getBoundingClientRect()

      target.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: box.left + box.width / 2,
          clientY: box.top + box.height / 2,
          ctrlKey: true,
          deltaY: delta,
        }),
      )
    },
    preview(grid, 1),
    deltaY,
  )
}

async function settledBands(count: number) {
  let previous: number[] = []
  let current: number[] = []

  await browser.waitUntil(
    async () => {
      previous = current
      current = await bandOrder()

      return (
        current.length === count &&
        new Set(current).size === count &&
        current.every((hash) => hash > 0) &&
        current.join() === previous.join()
      )
    },
    { timeout: 30_000, timeoutMsg: "the grid's previews never painted" },
  )

  return current
}

describe("TFolio page grid", () => {
  beforeEach(async () => {
    await seedSettings({ ui: { language: "en", sidebarPanel: "thumbnails", viewMode: "single" } })
    await refreshApp()
  })

  it("lays the pages out in rows over the reading view, the sidebar keeping to the outline", async () => {
    await openPdfFromDisk("grid.pdf", bandedPdf(6))
    await $(preview(activeSidebar, 1)).waitForExist()
    await showGrid()
    await browser.waitUntil(async () => (await pageCount(grid)) === 6)

    const [firstRow] = await rows()
    expect(firstRow!.length).toBeGreaterThan(2)
    expect(firstRow).toEqual(Array.from({ length: firstRow!.length }, (_, index) => index + 1))
    // The pages bar comes along, over the grid.
    await expect($(`${session} [data-page-grid-layer] [data-slot='pages-bar']`)).toExist()

    // One home for the pages at a time: the sidebar shows the outline, its
    // thumbnails greyed in the switch, the reader's choice left standing.
    await expect($(`${activeSidebar} [data-slot='sidebar-thumbnails']`)).not.toExist()
    await expect($(`${activeSidebar} [data-slot='sidebar-panel-switch']`)).toHaveAttribute(
      "data-panel",
      "bookmarks",
    )
    await $(`${activeSidebar} [data-slot='sidebar-panel-switch']`).click()
    const thumbnailsItem = $("[data-sidebar-panel='thumbnails']")
    await thumbnailsItem.waitForDisplayed()
    await expect(thumbnailsItem).toHaveAttribute("data-disabled", "")
    await expect(thumbnailsItem).toHaveText(expect.stringContaining("Thumbnails view"))
    await browser.keys("Escape")
    await thumbnailsItem.waitForDisplayed({ reverse: true })

    // What acts on the reading view greys, and says where it works.
    await expect($(`${session} button[aria-label='Highlight text']`)).toBeDisabled()
    await expect($(`${session} button[aria-label='Fit width']`)).toBeDisabled()
    const rotate = `${session} [data-slot='view-rotate']`
    await expect($(rotate)).toBeDisabled()
    expect(await tooltipOn(rotate)).toBe(
      "Rotate the view clockwise (in single page or book view)",
    )

    // A click chooses and makes the page current, and the grid stays.
    await $(preview(grid, 5)).click()
    expect(await selectedThumbs()).toEqual([5])
    await browser.waitUntil(async () => (await pageStatus()) === "Page 5 of 6")
    await expect($(grid)).toExist()

    // Enter reads the focused page in the view the grid lay over.
    await browser.execute((selector: string) => {
      document.querySelector<HTMLElement>(selector)!.focus()
    }, preview(grid, 3))
    await browser.keys("Enter")
    await $(grid).waitForExist({ reverse: true })
    await browser.waitUntil(async () => (await pageStatus()) === "Page 3 of 6", {
      timeoutMsg: "Enter never opened page 3",
    })
    // The sidebar's own choice comes back with the reading view.
    await $(preview(activeSidebar, 3)).waitForExist()
    await expect($(`${session} button[aria-label='Highlight text']`)).toBeEnabled()

    // A search shows its matches in the reading view, which it goes back to.
    await showGrid()
    await browser.keys(["Control", "f"])
    await $(grid).waitForExist({ reverse: true })
  })

  it("peeks at a page over the grid and keeps its group, scroll position and focus", async () => {
    await openPdfFromDisk("peek.pdf", bandedPdf(24))
    await showGrid()
    const target = preview(grid, 14)
    const offset = await calibratePointer()
    await browser.execute((selector: string) => {
      document.querySelector(selector)!.scrollIntoView({ block: "center" })
    }, target)
    await $(`${target} canvas[data-rendered='true']`).waitForExist()
    // Delete would be refused even without a modal if every page were chosen.
    await selectThumb(13, "ctrlKey")
    await selectThumb(15, "shiftKey")
    const chosen = [13, 14, 15]
    expect(await selectedThumbs()).toEqual(chosen)
    await expect($(`${session} [data-slot='pages-delete']`)).toBeEnabled()
    const top = await cellTop(14)
    const center = await browser.execute((selector: string) => {
      const box = document.querySelector(selector)!.getBoundingClientRect()
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
    }, target)

    // Both real clicks precede dblclick and would normally clear the group.
    doubleClickAt({ x: center.x + offset.x, y: center.y + offset.y })
    await $(`${peek} canvas[data-rendered='true']`).waitForExist()
    await expect($(peek)).toHaveAttribute("aria-label", expect.stringContaining("page 14."))
    await expect($(grid)).toExist()
    await browser.waitUntil(() =>
      browser.execute((selector: string) => {
        const canvas = document.querySelector<HTMLCanvasElement>(selector)!
        const box = canvas.getBoundingClientRect()

        return box.height > window.innerHeight * 0.9 && box.top >= 0 &&
          box.bottom <= window.innerHeight && canvas.height >= box.height
      }, `${peek} canvas[data-rendered]`),
    )
    await browser.saveScreenshot("artifacts/e2e/page-peek.png")
    await browser.keys("Delete")
    // Sample the end of the fade before React removes the dialog. A return
    // to its normal opacity here flashes the full preview over the grid.
    const opacity = await browser.execute(async (selector: string) => {
      const dialog = document.querySelector<HTMLDialogElement>(selector)!
      dialog.querySelector<HTMLCanvasElement>("canvas[data-rendered]")!.click()
      // WebKit can take more than one frame to expose the reversed fade.
      while (dialog.open) {
        await new Promise(requestAnimationFrame)
        const fade = dialog.getAnimations().find((animation) => animation.playbackRate < 0)
        if (fade && !fade.pending) {
          await fade.finished
          return dialog.open ? Number(getComputedStyle(dialog).opacity) : 0
        }
      }
      return 0
    }, peek)
    expect(opacity).toBe(0)
    await $(peek).waitForExist({ reverse: true })
    expect(await pageCount(grid)).toBe(24)
    expect(await selectedThumbs()).toEqual(chosen)
    expect(await cellTop(14)).toBe(top)
    expect(
      await browser.execute((selector: string) => document.activeElement?.matches(selector), target),
    ).toBe(true)

    await browser.keys(" ")
    await $(peek).waitForExist()
    await browser.keys("Escape")
    await $(peek).waitForExist({ reverse: true })
    expect(await selectedThumbs()).toEqual(chosen)

    await browser.keys(" ")
    await $(peek).waitForExist()
    pointer([{ x: offset.x + 20, y: offset.y + 80 }, { down: true }, { down: false }])
    await $(peek).waitForExist({ reverse: true })
    await expect($(grid)).toExist()
    expect(await selectedThumbs()).toEqual(chosen)

    await selectThumb(12, "shiftKey")
    expect(await selectedThumbs()).toEqual([12, 13])
  })

  it("turns the held thumbnail in Peek before the new bitmap arrives", async () => {
    await openPdfFromDisk("peek-turn.pdf", bandedPdf(2))
    await showGrid()
    const target = preview(grid, 1)
    await $(`${target} canvas[data-rendered='true']`).waitForExist()
    await $(target).click()
    // Open in the same turn as the shape change, ahead of the decode worker.
    await browser.execute((selector: string) => {
      const paper = document.querySelector<HTMLElement>(selector)!
      const observer = new MutationObserver(() => {
        if (parseFloat(paper.style.width) > parseFloat(paper.style.height)) {
          observer.disconnect()
          paper.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " " }))
        }
      })
      observer.observe(paper, { attributes: true, attributeFilter: ["style"] })
    }, target)
    await $(`${session} [data-slot='pages-rotate-right']`).click()
    await $(peek).waitForExist()
    // The vertical black band on the left of page one now runs across the top.
    const snapshot = await browser.execute((selector: string) => {
      const canvas = document.querySelector<HTMLCanvasElement>(selector)!
      const context = canvas.getContext("2d")!
      const red = (y: number) =>
        context.getImageData(canvas.width / 2, canvas.height * y, 1, 1).data[0]!

      return { landscape: canvas.width > canvas.height, top: red(0.175), bottom: red(0.825) }
    }, `${peek} canvas:not([data-rendered])`)
    expect(snapshot.landscape).toBe(true)
    expect(snapshot.top).toBeLessThan(30)
    expect(snapshot.bottom).toBeGreaterThan(225)
    await $(`${peek} canvas[data-rendered='true']`).waitForExist()
    await browser.keys(" ")
    await $(peek).waitForExist({ reverse: true })
  })

  it("sizes its pages from the zoom's place, the zoom keys and the wheel, for every tab", async () => {
    await openPdfFromDisk("sized.pdf", bandedPdf(8))
    await $(preview(activeSidebar, 1)).waitForExist()
    expect(await paperSide(activeSidebar)).toBe(160)

    await showGrid()
    const controls = `${session} [data-slot='grid-size-controls']`
    const readout = `${session} [data-slot='grid-size-controls-readout']`
    await $(controls).waitForExist()
    await expect($(`${session} [data-slot='zoom-controls']`)).not.toExist()
    await expect($(readout)).toHaveText("100%")
    expect(await paperSide(grid)).toBe(240)

    await $(`${controls} button[aria-label='Larger thumbnails']`).click()
    await browser.waitUntil(async () => (await paperSide(grid)) === 300, {
      timeoutMsg: "the plus button never grew the pages",
    })
    await expect($(readout)).toHaveText("125%")

    // The keys that zoom the reading view size the grid's pages.
    await browser.keys(["Control", "-"])
    await browser.keys(["Control", "-"])
    await browser.waitUntil(async () => (await paperSide(grid)) === 180)
    await browser.keys(["Control", "0"])
    await browser.waitUntil(async () => (await paperSide(grid)) === 240)

    // A notch of the wheel away from the reader, with Ctrl, grows them a rung.
    await wheelOverGrid(-100)
    await browser.waitUntil(async () => (await paperSide(grid)) === 300, {
      timeoutMsg: "Ctrl and the wheel never grew the pages",
    })
    await settingsHold(["gridThumbnailSize = 300"])

    // The sidebar keeps its own size; another tab's grid takes the same.
    await $(readout).click()
    await settingsHold(["gridThumbnailSize = 240"])
    await $(`${controls} button[aria-label='Smaller thumbnails']`).click()
    await settingsHold(["gridThumbnailSize = 180"])
    await openPdfFromDisk("other.pdf", bandedPdf(3))
    await $(preview(activeSidebar, 1)).waitForExist()
    expect(await paperSide(activeSidebar)).toBe(160)
    await expect($(`${session} [data-slot='zoom-controls']`)).toExist()
    await showGrid()
    expect(await paperSide(grid)).toBe(180)
  })

  it("keeps a background tab's place in its grid as another tab sizes the pages", async () => {
    await openPdfFromDisk("long.pdf", bandedPdf(40))
    await showGrid()
    await browser.waitUntil(async () => (await pageCount(grid)) === 40)
    // A row's first page brought near the top, well down the grid.
    const placed = (await rows())[3]![0]!
    await browser.execute(
      (scope: string, selector: string) => {
        const view = document.querySelector(scope)!
        const cell = document.querySelector(selector)!.closest("[data-flip-key]")!
        const top = cell.getBoundingClientRect().top - view.getBoundingClientRect().top

        view.scrollBy({ behavior: "instant", top: top - 12 })
      },
      grid,
      preview(grid, placed),
    )
    const top = await cellTop(placed)

    await openPdfFromDisk("short.pdf", bandedPdf(3))
    await showGrid()
    await $(
      `${session} [data-slot='grid-size-controls'] button[aria-label='Larger thumbnails']`,
    ).click()
    await settingsHold(["gridThumbnailSize = 300"])

    await $("//button[@role='tab'][normalize-space()='long.pdf']").click()
    await browser.waitUntil(async () => (await paperSide(grid)) === 300, {
      timeoutMsg: "the background tab's grid never took the new size",
    })
    expect(Math.abs((await cellTop(placed)) - top)).toBeLessThanOrEqual(1)
  })

  it("takes files let go on it where they land, the tab strip offering to open them", async () => {
    await openPdfFromDisk("own.pdf", minimalPdf(3))
    await showGrid()
    await browser.waitUntil(async () => (await pageCount(grid)) === 3)
    // Over the first page's left edge: in front of it.
    const point = await browser.execute((selector: string) => {
      const box = document.querySelector(selector)!.getBoundingClientRect()

      return { x: box.left + 4, y: box.top + box.height / 2 }
    }, preview(grid, 1))
    const dropped = writeScratchPdf("dropped.pdf", minimalPdf(2, "0 0 300 200"))
    const offer = "[data-testid='workspace-file-drop']"
    const layer = `${session} [data-page-grid-layer]`

    await emitDrag("drag-over", point, [dropped])
    await expect($(`${layer} [data-testid='sidebar-drop']`)).toHaveAttribute("data-over", "")
    await expect($(`${layer} [data-testid='pages-drop-marker']`)).toBeDisplayed()
    await expect($(`${layer} [data-testid='pages-drop-marker']`)).toHaveAttribute(
      "data-drop-mode",
      "files",
    )
    await expect($(`${layer} [data-slot='grid-drop-hint']`)).toHaveText(
      "Drop to add as a separate file",
    )
    // No offer to open lies over the grid: the tab strip makes it.
    await expect($(offer)).toHaveAttribute("data-strip", "")
    await expect($(offer)).toHaveText("Drag here to open in new tabs instead")
    await emitDrag("drag-drop", point, [dropped])
    await browser.waitUntil(async () => (await pageCount(grid)) === 5, {
      timeout: 30_000,
      timeoutMsg: "the dropped file never joined the document",
    })
    expect(
      await browser.execute(
        (scope: string) =>
          Array.from(
            document.querySelectorAll(`${scope} [data-slot='pages-file-name']`),
            (heading) => heading.textContent ?? "",
          ),
        grid,
      ),
    ).toEqual(["dropped.pdf", "own.pdf"])
    expect((await $$("[data-document-tab]").getElements()).length).toBe(1)

    // Between own.pdf's first two pages (pages 3 and 4): inserts pages into own.pdf.
    const insideOwn = await browser.execute((selector: string) => {
      const box = document.querySelector(selector)!.getBoundingClientRect()

      return { x: box.left + 4, y: box.top + box.height / 2 }
    }, preview(grid, 4))
    const inside = writeScratchPdf("inside.pdf", minimalPdf(1))

    await emitDrag("drag-over", insideOwn, [inside])
    await expect($(`${layer} [data-testid='pages-drop-marker']`)).toHaveAttribute(
      "data-drop-mode",
      "pages",
    )
    await expect($(`${layer} [data-slot='grid-drop-hint']`)).toHaveText(
      "Drop to insert pages before page 4",
    )
    await emitDrag("drag-drop", insideOwn, [inside])
    await browser.waitUntil(async () => (await pageCount(grid)) === 6, {
      timeout: 30_000,
      timeoutMsg: "the interior dropped file never inserted into own.pdf",
    })
    expect(
      await browser.execute(
        (scope: string) =>
          Array.from(
            document.querySelectorAll(`${scope} [data-slot='pages-file-name']`),
            (heading) => heading.textContent ?? "",
          ),
        grid,
      ),
    ).toEqual(["dropped.pdf", "own.pdf"])

    // Let go on the tab strip, files open as tabs of their own.
    const strip = await browser.execute(() => {
      const box = document.querySelector("[data-tab-strip]")!.getBoundingClientRect()

      return { x: box.right - 40, y: box.top + box.height / 2 }
    })
    const opened = writeScratchPdf("opened.pdf", minimalPdf(1))

    await emitDrag("drag-over", strip, [opened])
    await expect($(offer)).toHaveText("Drop to open in new tabs")
    await emitDrag("drag-drop", strip, [opened])
    await browser.waitUntil(
      async () => (await $$("[data-document-tab]").getElements()).length === 2,
      { timeoutMsg: "the file let go on the tab strip never opened" },
    )
  })

  it("shows the pages as a save keeps them, whatever turn the reading view has", async () => {
    await openPdfFromDisk("turned.pdf", bandedPdf(2))
    await $(`${session} [data-slot='view-rotate']`).click()
    await expect($(preview(activeSidebar, 1))).toHaveAttribute("data-rotation", "90")

    await showGrid()
    await expect($(preview(grid, 1))).toHaveAttribute("data-rotation", "0")
  })

  it("keeps the grid to the tab it was chosen in: the next document opens to be read", async () => {
    await openPdfFromDisk("first.pdf", bandedPdf(2))
    await showGrid()

    await openPdfFromDisk("second.pdf", bandedPdf(3))
    await $(`${session} [data-page-number='1']`).waitForExist()
    await expect($(grid)).not.toExist()

    await $("//button[@role='tab'][normalize-space()='first.pdf']").click()
    await $(grid).waitForExist()
    await browser.waitUntil(async () => (await pageCount(grid)) === 2)
  })

  it("goes to a bookmark's page beside the grid, which follows and chooses it", async () => {
    await openPdfFromDisk("outlined.pdf", outlinedPdf())
    await showGrid()
    await $(`${activeSidebar} nav[aria-label='Bookmarks']`).waitForExist()

    await browser.execute((scope: string) => {
      Array.from(
        document.querySelectorAll<HTMLElement>(`${scope} nav[aria-label='Bookmarks'] button`),
      )
        .find((button) => button.textContent?.includes("Second half"))!
        .click()
    }, activeSidebar)
    await browser.waitUntil(async () => (await selectedThumbs()).join() === "2", {
      timeoutMsg: "the bookmark's page was never chosen",
    })
    await expect($(grid)).toExist()
  })

  it("drags a page across a row of the grid", async () => {
    await openPdfFromDisk("grid-drag.pdf", bandedPdf(4))
    await showGrid()
    const [first, second, third, fourth] = await settledBands(4)

    const dest = await holdThumbBefore(4, 1)
    await $(`${session} [data-pages-dragging]`).waitForExist()
    await browser.keys(" ")
    await expect($(peek)).not.toExist()
    await browser.execute(({ x, y }: { x: number; y: number }) => {
      document.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: x, clientY: y }),
      )
    }, dest)
    await browser.waitUntil(
      async () => (await bandOrder()).join() === [fourth, first, second, third].join(),
      { timeout: 15_000, timeoutMsg: "the dragged page never landed first" },
    )

    await browser.keys(["Control", "z"])
    await browser.waitUntil(
      async () => (await bandOrder()).join() === [first, second, third, fourth].join(),
      { timeout: 15_000, timeoutMsg: "undo never put the page back" },
    )
  })

  it("reveals a page-sized dashed insert guide anywhere in the gap between pages, in both sidebar and grid", async () => {
    await openPdfFromDisk("insert-gap-hover.pdf", bandedPdf(3))
    await $(preview(activeSidebar, 2)).waitForExist()
    const offset = await calibratePointer()
    const moveTo = (x: number, y: number) => pointer({ x: x + offset.x, y: y + offset.y })
    const clickAt = (x: number, y: number) =>
      pointer([
        { x: x + offset.x, y: y + offset.y },
        { down: true },
        { down: false },
      ])
    const gapGeometry = (scope: string, pageNumber: number) =>
      browser.execute(
        (within: string, page: number) => {
          const paper = document.querySelector<HTMLElement>(
            `${within} button[data-thumbnail-page='${page}']`,
          )!
          const cell = paper.closest("li")!
          const gap = cell.querySelector<HTMLElement>("[data-insert-gap='before']")!
          const guide = gap.querySelector<HTMLElement>("[data-insert-guide]")!
          const plus = gap.querySelector<HTMLElement>("[data-insert-plus]")!
          const toRect = (el: HTMLElement) => {
            const box = el.getBoundingClientRect()
            return {
              bottom: box.bottom,
              height: box.height,
              left: box.left,
              right: box.right,
              top: box.top,
              width: box.width,
            }
          }

          return {
            gap: toRect(gap),
            guide: toRect(guide),
            opacity: getComputedStyle(gap).opacity,
            paper: toRect(paper),
            plus: toRect(plus),
          }
        },
        scope,
        pageNumber,
      )

    try {
      // Single-column sidebar: hovering well left of the plus inside the gap
      // reveals a horizontal dashed guide matching the page's width.
      const sidebarBox = await gapGeometry(activeSidebar, 2)
      expect(Math.abs(sidebarBox.guide.width - sidebarBox.paper.width)).toBeLessThanOrEqual(2)
      const sidebarOffCenterX = sidebarBox.paper.left + 12
      const sidebarGapY = sidebarBox.gap.top + sidebarBox.gap.height / 2
      expect(sidebarOffCenterX).toBeLessThan(sidebarBox.plus.left - 10)

      moveTo(sidebarOffCenterX, sidebarGapY)
      await browser.waitUntil(
        async () => Number((await gapGeometry(activeSidebar, 2)).opacity) > 0.9,
        { timeoutMsg: "hovering off-center in the sidebar gap never revealed the insert guide" },
      )
      clickAt(sidebarOffCenterX, sidebarGapY)
      await browser.waitUntil(async () => (await pageCount(activeSidebar)) === 4, {
        timeoutMsg: "clicking off-center in the sidebar gap never inserted a page",
      })

      // Main page grid: hovering near the top of the gap (well above the plus)
      // reveals a vertical dashed guide matching the page's height.
      await showGrid()
      await browser.waitUntil(async () => (await pageCount(grid)) === 4)
      const gridBox = await gapGeometry(grid, 2)
      expect(Math.abs(gridBox.guide.height - gridBox.paper.height)).toBeLessThanOrEqual(2)
      expect(
        Math.abs(
          gridBox.plus.top + gridBox.plus.height / 2 - (gridBox.guide.top + gridBox.guide.height / 2),
        ),
      ).toBeLessThanOrEqual(2)

      const gridGapX = gridBox.gap.left + 8
      const gridOffCenterY = gridBox.paper.top + 24
      expect(gridOffCenterY).toBeLessThan(gridBox.plus.top - 40)

      moveTo(gridGapX, gridOffCenterY)
      await browser.waitUntil(
        async () => Number((await gapGeometry(grid, 2)).opacity) > 0.9,
        { timeoutMsg: "hovering near the top of the grid gap never revealed the insert guide" },
      )
      clickAt(gridGapX, gridOffCenterY)
      await browser.waitUntil(async () => (await pageCount(grid)) === 5, {
        timeoutMsg: "clicking near the top of the grid gap never inserted a page",
      })
    } finally {
      pointer({ x: 0, y: 0 })
    }
  })
})
