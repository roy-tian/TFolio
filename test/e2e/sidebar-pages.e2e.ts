import { $, browser, expect } from "@wdio/globals"
import "@wdio/tauri-service"

import {
  activeSidebar,
  bandedPdf,
  minimalPdf,
  openPdfFromDisk,
  refreshApp,
  seedSettings,
  settingsHold,
  sidebarPageAction,
  tooltipOn,
} from "./helpers"

const session = "[data-document-session][data-active='true']"
const handle = `${activeSidebar} [data-slot='sidebar-resize']`
const preview = (pageNumber: number) =>
  `${activeSidebar} button[data-thumbnail-page='${pageNumber}']`

function sidebarWidth() {
  return browser.execute(
    (selector: string) => document.querySelector(selector)!.getBoundingClientRect().width,
    activeSidebar,
  )
}

function columns() {
  return browser.execute(
    (within: string) =>
      Number(
        document
          .querySelector(`${within} [data-thumbnail-columns]`)
          ?.getAttribute("data-thumbnail-columns"),
      ),
    activeSidebar,
  )
}

function pageCount() {
  return browser.execute(
    (within: string) => document.querySelectorAll(`${within} button[data-thumbnail-page]`).length,
    activeSidebar,
  )
}

/** Page numbers row by row, as the sidebar lays them out on screen. */
function rows() {
  return browser.execute((scope: string) => {
    const lines = new Map<number, number[]>()

    for (const button of document.querySelectorAll<HTMLElement>(
      `${scope} button[data-thumbnail-page]`,
    )) {
      const cell = button.closest("li")!.getBoundingClientRect()
      const top = Math.round(cell.top)

      lines.set(top, [...(lines.get(top) ?? []), Number(button.dataset.thumbnailPage)])
    }

    return [...lines.entries()].sort(([a], [b]) => a - b).map(([, pages]) => pages)
  }, activeSidebar)
}

/** The widest a docked sidebar goes here: the pages beside it keep the room
    they have in the narrowest docked window. */
function widestDocked() {
  return browser.execute(() => window.innerWidth - 640)
}

/** A reader's drag of the sidebar's edge, sent as the pointer events a press,
    a move and a release make; `escape` presses Esc before letting go. */
function dragEdge(by: number, escape = false) {
  return browser.execute(
    (selector: string, distance: number, cancel: boolean) => {
      const edge = document.querySelector<HTMLElement>(selector)!
      const box = edge.getBoundingClientRect()
      const start = { x: box.left + box.width / 2, y: box.top + 200 }

      edge.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: start.x,
          clientY: start.y,
          isPrimary: true,
        }),
      )
      document.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: start.x + distance,
          clientY: start.y,
        }),
      )

      if (cancel) {
        document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }))
      }

      document.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          clientX: start.x + distance,
          clientY: start.y,
        }),
      )
    },
    handle,
    by,
    escape,
  )
}

function doubleClickEdge() {
  return browser.execute((selector: string) => {
    document.querySelector(selector)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
  }, handle)
}

/** The reader's own scroll of the sidebar's pages, a page's cell brought near
    the top. */
function scrollPagesTo(pageNumber: number) {
  return browser.execute(
    (scope: string, selector: string) => {
      const list = document.querySelector<HTMLElement>(`${scope} [data-thumbnail-scroll-root]`)!
      const cell = document.querySelector(selector)!.closest("li")!
      const top = cell.getBoundingClientRect().top - list.getBoundingClientRect().top

      list.scrollBy({ behavior: "instant", top: top - 20 })
    },
    activeSidebar,
    preview(pageNumber),
  )
}

/** How far below the top of the sidebar's view a page's preview stands. */
function previewTop(pageNumber: number) {
  return browser.execute(
    (scope: string, selector: string) => {
      const list = document.querySelector(`${scope} [data-thumbnail-scroll-root]`)!

      return Math.round(
        document.querySelector(selector)!.getBoundingClientRect().top -
          list.getBoundingClientRect().top,
      )
    },
    activeSidebar,
    preview(pageNumber),
  )
}

/** Over the left edge of the target's cell is the gap before it. */
function dragThumbBefore(from: number, target: number) {
  return browser.execute(
    (fromSelector: string, targetSelector: string) => {
      const source = document.querySelector(fromSelector)!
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
      document.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: dest.x, clientY: dest.y }),
      )
    },
    preview(from),
    preview(target),
  )
}

/** Each page's ink, top to bottom of its band: a banded page names itself. */
function bandOrder(scope = activeSidebar) {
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
  }, scope)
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
    { timeout: 30_000, timeoutMsg: "the previews never painted" },
  )

  return current
}

/** A page's own control, pressed as the keyboard would: its controls show
    only under a real pointer, which the driver cannot make. */
function pressControl(pageNumber: number, control: string) {
  return browser.execute(
    (scope: string, page: number, name: string) => {
      const cell = document
        .querySelector(`${scope} button[data-thumbnail-page='${page}']`)!
        .closest("li")!
      const pressed = cell.querySelector<HTMLElement>(name)!

      pressed.focus()
      pressed.click()
    },
    activeSidebar,
    pageNumber,
    control,
  )
}

/** A page's own bar button: what it says, and whether it is greyed. */
function barButton(pageNumber: number, action: string) {
  return browser.execute(
    (scope: string, page: number, name: string) => {
      const button = document
        .querySelector(`${scope} button[data-thumbnail-page='${page}']`)!
        .closest("li")!
        .querySelector<HTMLButtonElement>(`[data-page-action='${name}']`)!

      return { disabled: button.disabled, label: button.getAttribute("aria-label") }
    },
    activeSidebar,
    pageNumber,
    action,
  )
}

/** Where a page's own turn button and the next page's cell stand. */
function turnLayout(pageNumber: number) {
  return browser.execute(
    (scope: string, page: number) => {
      const cell = (number: number) =>
        document.querySelector(`${scope} button[data-thumbnail-page='${number}']`)!.closest("li")!
      const button = cell(page)
        .querySelector("[data-page-action='rotate-right']")!
        .getBoundingClientRect()

      return { button: [button.left, button.top], next: cell(page + 1).getBoundingClientRect().top }
    },
    activeSidebar,
    pageNumber,
  )
}

function selectedThumbs() {
  return browser.execute(
    (scope: string) =>
      Array.from(
        document.querySelectorAll(`${scope} button[data-thumbnail-page][aria-pressed='true']`),
        (button) => Number(button.getAttribute("data-thumbnail-page")),
      ).sort((left, right) => left - right),
    activeSidebar,
  )
}

function shape(pageNumber: number) {
  return browser.execute((selector: string) => {
    const box = document.querySelector(selector)!.getBoundingClientRect()

    return box.width > box.height ? "landscape" : "portrait"
  }, preview(pageNumber))
}

/** The reader's own scroll of the pages to read, as a wheel or a key would. */
async function readPage(pageNumber: number) {
  await browser.execute(
    (scope: string, page: number) =>
      document
        .querySelector(`${scope} [data-page-number='${page}']`)!
        .scrollIntoView({ behavior: "instant", block: "start" }),
    session,
    pageNumber,
  )
  await browser.waitUntil(async () => (await pageStatus())?.startsWith(`Page ${pageNumber} of `) === true)
}

function pageStatus() {
  return $(`${session} [data-slot='page-status']`).getAttribute("aria-label")
}

/** Where the viewer shows a page, and how wide. */
function viewerPage(pageNumber: number) {
  return browser.execute(
    (scope: string, page: number) => {
      const box = document
        .querySelector(`${scope} [data-pdf-scroll-root] [data-page-number='${page}']`)!
        .getBoundingClientRect()

      return { top: Math.round(box.top), width: Math.round(box.width) }
    },
    session,
    pageNumber,
  )
}

/** How far right of the viewer's middle a page's middle stands, and whether
    the viewer scrolls across at all. */
function acrossViewer(pageNumber: number) {
  return browser.execute(
    (scope: string, page: number) => {
      const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
      const box = viewer.querySelector(`[data-page-number='${page}']`)!.getBoundingClientRect()
      const view = viewer.getBoundingClientRect()

      return {
        offCentre: Math.round(box.left + box.width / 2 - (view.left + view.width / 2)),
        overflows: viewer.scrollWidth > viewer.clientWidth,
        width: Math.round(box.width),
      }
    },
    session,
    pageNumber,
  )
}

/** Wide enough for rows of two, and no wider than the suite's window lets a
    docked sidebar go. */
const TWO_COLUMNS = 440

describe("TFolio sidebar pages", () => {
  beforeEach(async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
  })

  it("widens from one column into rows of pages, and keeps its width through a reload", async () => {
    await openPdfFromDisk("column.pdf", bandedPdf(4))
    await settledBands(4)

    const opening = await sidebarWidth()
    expect(await columns()).toBe(1)

    // An arrow press on the focused edge widens it a step.
    await browser.execute((selector: string) => {
      document.querySelector<HTMLElement>(selector)!.focus()
    }, handle)
    await browser.keys("ArrowRight")
    await browser.waitUntil(async () => (await sidebarWidth()) === opening + 16)

    // Dragged far past the window's room, it stops where the pages keep their own.
    const widest = await widestDocked()
    await dragEdge(900)
    await browser.waitUntil(async () => Math.round(await sidebarWidth()) === widest, {
      timeoutMsg: "the sidebar never settled at its widest",
    })
    await browser.waitUntil(async () => (await columns()) === 3, {
      timeoutMsg: "the widened sidebar never laid its pages out in rows",
    })
    expect(await rows()).toEqual([[1, 2, 3], [4]])
    await settingsHold([`sidebarWidth = ${widest}`])

    // Esc takes a drag back to where it started.
    await dragEdge(-120, true)
    expect(Math.round(await sidebarWidth())).toBe(widest)

    await refreshApp()
    await openPdfFromDisk("column.pdf", bandedPdf(4))
    await browser.waitUntil(async () => Math.round(await sidebarWidth()) === widest, {
      timeoutMsg: "the stored width did not come back",
    })
    expect(await columns()).toBe(3)
  })

  it("goes back to its narrowest on a double-click, and from there out to the pages' width", async () => {
    await openPdfFromDisk("halves.pdf", bandedPdf(4))
    await settledBands(4)
    const halves = () =>
      browser.execute((scope: string) => {
        const sidebar = document.querySelector(scope)!.getBoundingClientRect().width
        return { pages: window.innerWidth - sidebar, sidebar }
      }, activeSidebar)

    expect(await tooltipOn(handle)).toBe("Double-click to expand sidebar (1:1 with main view)")

    await dragEdge(60)
    await browser.waitUntil(async () => (await sidebarWidth()) > 300)
    expect(await tooltipOn(handle)).toBe("Double-click to restore sidebar (1-column thumbnails)")
    await doubleClickEdge()
    await browser.waitUntil(async () => (await sidebarWidth()) === 256, {
      timeoutMsg: "the sidebar never went back to its narrowest",
    })
    expect(await tooltipOn(handle)).toBe("Double-click to expand sidebar (1:1 with main view)")

    // As wide as the pages beside it, where the window leaves them their room.
    await doubleClickEdge()
    await browser.waitUntil(async () => (await sidebarWidth()) > 256)
    const { pages, sidebar } = await halves()
    expect(Math.abs(pages - sidebar)).toBeLessThanOrEqual(1)
    expect(await tooltipOn(handle)).toBe("Double-click to restore sidebar (1-column thumbnails)")

    await doubleClickEdge()
    await browser.waitUntil(async () => (await sidebarWidth()) === 256)
  })

  it("keeps distant pages focusable through renumbering without mounting their canvases", async () => {
    await openPdfFromDisk("distant.pdf", minimalPdf(120))
    await $(`${preview(2)} canvas[data-rendered='true']`).waitForExist({ timeout: 30_000 })
    await pressControl(2, "[data-insert-gap='before']")
    await $(preview(121)).waitForExist()
    expect(await $(`${preview(121)} canvas`).isExisting()).toBe(false)
    await expect($(preview(121))).toHaveAttribute("aria-label", "Go to page 121")

    await $(`${preview(1)} canvas[data-rendered='true']`).waitForExist()
    const released = await browser.executeAsync(
      (first: string, last: string, done: (released: boolean) => void) => {
        const canvas = document.querySelector<HTMLCanvasElement>(`${first} canvas`)!
        document.querySelector<HTMLElement>(last)!.focus()
        const check = () => {
          if (canvas.isConnected) {
            requestAnimationFrame(check)
          } else {
            done(canvas.width === 0 && canvas.height === 0)
          }
        }
        requestAnimationFrame(check)
      },
      preview(1),
      preview(121),
    )
    expect(released).toBe(true)
    await $(`${preview(121)} canvas[data-rendered='true']`).waitForExist({ timeout: 30_000 })
    expect(await $(preview(121)).isFocused()).toBe(true)
    await browser.execute(() => (document.activeElement as HTMLElement).click())
    await browser.waitUntil(async () => (await pageStatus()) === "Page 121 of 121")
  })

  it("keeps the pages in view, and the reader's page, where they stood as its columns change", async () => {
    await openPdfFromDisk("long.pdf", bandedPdf(90))
    await $(`${preview(1)} canvas[data-rendered='true']`).waitForExist({ timeout: 30_000 })

    // Far down the column, the reader's page left out of view above.
    await scrollPagesTo(40)
    await $(`${preview(40)} canvas[data-rendered='true']`).waitForExist({ timeout: 30_000 })
    const shown = await previewTop(40)
    await browser.execute((selector: string) => {
      const canvas = document.querySelector(`${selector} canvas`)!
      const seen = window as Window & { __released?: boolean }

      seen.__released = false
      new MutationObserver(() => {
        seen.__released ||= canvas.getAttribute("data-rendered") !== "true"
      }).observe(canvas, { attributeFilter: ["data-rendered"] })
    }, preview(40))

    await doubleClickEdge()
    await browser.waitUntil(async () => (await columns()) === 3)
    expect(Math.abs((await previewTop(40)) - shown)).toBeLessThanOrEqual(1)
    // Still in view, it keeps its pixels: none of it has to render again.
    await browser.pause(500)
    expect(
      await browser.execute(() => (window as Window & { __released?: boolean }).__released),
    ).toBe(false)

    // The reader's page, chosen lower down, holds its place rather than the first.
    await $(preview(44)).click()
    await $(`${preview(44)}[aria-current='page']`).waitForExist()
    const reading = await previewTop(44)

    await doubleClickEdge()
    await browser.waitUntil(async () => (await columns()) === 1)
    expect(Math.abs((await previewTop(44)) - reading)).toBeLessThanOrEqual(1)
  })

  it("gives book view up as the reader widens the sidebar to the pages' width", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "book" } })
    await refreshApp()
    await openPdfFromDisk("spreads.pdf", bandedPdf(4))
    await settledBands(4)
    const spreads = () =>
      browser.execute((scope: string) => document.querySelectorAll(`${scope} [data-book-spread]`).length, session)

    await browser.waitUntil(async () => (await spreads()) > 0)
    // From its narrowest out to the pages' width, which leaves them half.
    await doubleClickEdge()
    await browser.waitUntil(async () => (await spreads()) === 0, {
      timeoutMsg: "book view stayed beside a sidebar half the window wide",
    })

    // Chosen again, it stays: only the widening gives it up.
    await $(`${session} [data-slot='status-bar'] button[aria-label='Book']`).click()
    await browser.waitUntil(async () => (await spreads()) > 0)
    await browser.pause(500)
    expect(await spreads()).toBeGreaterThan(0)

    // Narrowed, then widened again: given up again.
    await doubleClickEdge()
    await browser.waitUntil(async () => (await sidebarWidth()) === 256)
    expect(await spreads()).toBeGreaterThan(0)
    await doubleClickEdge()
    await browser.waitUntil(async () => (await spreads()) === 0, {
      timeoutMsg: "book view stayed after the second widening",
    })
  })

  it("goes to the page a click chooses, the pages to read staying beside it", async () => {
    await openPdfFromDisk("read.pdf", bandedPdf(6))
    await $(preview(5)).waitForExist({ timeout: 30_000 })

    await $(preview(5)).click()
    expect(await selectedThumbs()).toEqual([5])
    await browser.waitUntil(async () => (await pageStatus()) === "Page 5 of 6", {
      timeoutMsg: "the click never went to page 5",
    })
    // Beside the view they are read in, which keeps its scale and its
    // drawing tools, the pages stay where they are: the grid is a choice.
    await expect($(`${session} [data-slot='zoom-controls']`)).toExist()
    await expect($(`${session} button[aria-label='Highlight text']`)).toBeEnabled()
    await expect($(`${session} [data-slot='page-grid']`)).not.toExist()
  })

  it("drags a page across a row of the widened sidebar", async () => {
    await seedSettings({ ui: { language: "en", sidebarWidth: TWO_COLUMNS, viewMode: "single" } })
    await refreshApp()
    await openPdfFromDisk("row-drag.pdf", bandedPdf(4))
    const [first, second, third, fourth] = await settledBands(4)
    expect(await columns()).toBe(2)

    await dragThumbBefore(4, 1)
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

  it("turns and removes the chosen pages from the bar over them, greyed with none chosen", async () => {
    await openPdfFromDisk("bar.pdf", bandedPdf(4))
    await settledBands(4)
    const bar = (slot: string) => $(`${activeSidebar} [data-slot='pages-${slot}']`)

    // One file: no blanks between files to add, greyed rather than gone, and
    // it says why.
    await expect(bar("smart-padding")).toBeDisabled()
    await expect(bar("smart-padding")).toHaveAttribute(
      "aria-label",
      "Start every file on an odd page: available once the document has several files",
    )

    // Nothing chosen, nothing to act on, and each button says so.
    for (const slot of ["rotate-left", "rotate-right", "delete"]) {
      await expect(bar(slot)).toBeDisabled()
      await expect(bar(slot)).toHaveAttribute("aria-label", "Select pages to rotate or delete them")
    }

    // One page chosen, named.
    await pressControl(1, "[data-page-action='toggle']")
    await expect(bar("rotate-right")).toHaveAttribute("aria-label", "Rotate page 1 clockwise")
    await bar("rotate-right").click()
    await browser.waitUntil(async () => (await shape(1)) === "landscape")
    expect(await shape(2)).toBe("portrait")
    await pressControl(1, "[data-page-action='toggle']")

    await pressControl(2, "[data-page-action='toggle']")
    await pressControl(3, "[data-page-action='toggle']")
    expect(await selectedThumbs()).toEqual([2, 3])
    // A tick only adds to the choice: the reader stays on the page they read.
    expect(await pageStatus()).toBe("Page 1 of 4")
    await expect(bar("rotate-right")).toHaveAttribute("aria-label", "Rotate 2 pages clockwise")

    await bar("rotate-right").click()
    await browser.waitUntil(async () => (await shape(2)) === "landscape" && (await shape(3)) === "landscape")
    expect(await shape(4)).toBe("portrait")
    // A turn keeps the choice, so the button turns them on.
    expect(await selectedThumbs()).toEqual([2, 3])

    // Pressed from the keyboard: the button greys as the choice goes, and the
    // column takes its focus.
    await browser.execute((button: string) => {
      document.querySelector<HTMLElement>(button)!.focus()
      document.querySelector<HTMLElement>(button)!.click()
    }, `${activeSidebar} [data-slot='pages-delete']`)
    await browser.waitUntil(async () => (await pageCount()) === 2, {
      timeoutMsg: "the bar's delete never took the chosen pages",
    })
    await expect(bar("delete")).toBeDisabled()
    expect(
      await browser.execute(
        () => document.activeElement?.getAttribute("data-slot") ?? null,
      ),
    ).toBe("sidebar-thumbnails")

    await browser.keys(["Control", "z"])
    await browser.waitUntil(async () => (await pageCount()) === 4)

    // Every page chosen: a document keeps one, and the button says so.
    for (const pageNumber of [1, 2, 3, 4]) {
      await pressControl(pageNumber, "[data-page-action='toggle']")
    }

    await expect(bar("delete")).toBeDisabled()
    await expect(bar("delete")).toHaveAttribute(
      "aria-label",
      "A document keeps at least one page, so they cannot all be deleted",
    )
  })

  it("turns and removes one page from its own bar, which a turn leaves in place", async () => {
    await openPdfFromDisk("own-bar.pdf", bandedPdf(4))
    await settledBands(4)

    // A turn leaves the bar where it was, so the next press finds it again,
    // and moves no page below.
    expect(await barButton(1, "rotate-right")).toEqual({
      disabled: false,
      label: "Rotate page 1 clockwise",
    })
    const before = await turnLayout(1)
    await pressControl(1, "[data-page-action='rotate-right']")
    await browser.waitUntil(async () => (await shape(1)) === "landscape")
    await browser.pause(600)
    expect(await turnLayout(1)).toEqual(before)
    expect(await shape(2)).toBe("portrait")

    // Chosen or not, the page alone: the bar over the pages takes the choice.
    await pressControl(2, "[data-page-action='toggle']")
    await pressControl(3, "[data-page-action='toggle']")
    expect(await barButton(2, "rotate-right")).toEqual({
      disabled: false,
      label: "Rotate page 2 clockwise",
    })
    await pressControl(2, "[data-page-action='rotate-left']")
    await browser.waitUntil(async () => (await shape(2)) === "landscape")
    expect(await shape(3)).toBe("portrait")
    expect(await selectedThumbs()).toEqual([2, 3])

    await pressControl(3, "[data-page-action='delete']")
    await browser.waitUntil(async () => (await pageCount()) === 3, {
      timeoutMsg: "a page's own delete never took it",
    })
    // Page 2 stays: the delete took page 3 alone.
    expect(await shape(2)).toBe("landscape")

    await browser.keys(["Control", "z"])
    await browser.waitUntil(async () => (await pageCount()) === 4)
  })

  it("lets a plain click's choice go once the reader reads on, keeping the ticked", async () => {
    await openPdfFromDisk("read-on.pdf", bandedPdf(6))
    await $(preview(4)).waitForExist({ timeout: 30_000 })
    const rotate = $(`${activeSidebar} [data-slot='pages-rotate-right']`)

    // The click's own jump passes pages 2 and 3 and keeps the choice.
    await $(preview(4)).click()
    await browser.waitUntil(async () => (await pageStatus()) === "Page 4 of 6")
    expect(await selectedThumbs()).toEqual([4])

    await readPage(2)
    await browser.waitUntil(async () => (await selectedThumbs()).length === 0, {
      timeoutMsg: "the clicked page stayed chosen after the reader left it",
    })
    await expect(rotate).toBeDisabled()

    await pressControl(5, "[data-page-action='toggle']")
    await readPage(1)
    expect(await selectedThumbs()).toEqual([5])
  })

  it("keeps the last page a click chose in view and chosen through its own turns", async () => {
    await openPdfFromDisk("last-turns.pdf", bandedPdf(4))
    await settledBands(4)
    const rotate = $(`${activeSidebar} [data-slot='pages-rotate-right']`)

    await $(preview(4)).click()
    await browser.waitUntil(async () => (await pageStatus()) === "Page 4 of 4")
    await browser.pause(600)

    // Each turn reshapes the end of the document and re-fits the view's
    // width: the page stays where it stood, a move the app made rather than
    // the reader reading on, past the time a jump has to arrive.
    await rotate.click()
    await browser.waitUntil(async () => (await shape(4)) === "landscape")
    await browser.pause(600)
    await rotate.click()
    await browser.waitUntil(async () => (await shape(4)) === "portrait")
    await browser.pause(1800)
    expect(await shape(3)).toBe("portrait")
    expect(await pageStatus()).toBe("Page 4 of 4")
    expect(await selectedThumbs()).toEqual([4])
  })

  it("keeps a zoomed page centred across through each of its turns", async () => {
    // Landscape at 100%: wider than the viewer either way up (1587 or 1123
    // px), so each turn moves the offset that centres it. Kept as it was, the
    // offset left every turn off centre, a whole turn's too, once clamped.
    // Alone, so no other page holds the column at its width.
    await openPdfFromDisk("centred-turns.pdf", minimalPdf(1, "0 0 1190 842"))
    await $(preview(1)).waitForExist({ timeout: 30_000 })
    await $(`${session} [data-slot='zoom-controls-readout']`).click()
    await expect($(`${session} [data-slot='zoom-controls']`)).toHaveAttribute(
      "aria-label",
      "Zoom 100%",
    )
    await browser.waitUntil(async () => (await acrossViewer(1)).overflows, {
      timeoutMsg: "the page never grew wider than the viewer",
    })
    await browser.execute(
      (scope: string, by: number) => {
        document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!.scrollLeft += by
      },
      session,
      (await acrossViewer(1)).offCentre,
    )
    expect(Math.abs((await acrossViewer(1)).offCentre)).toBeLessThanOrEqual(1)

    for (let turn = 1; turn <= 4; turn += 1) {
      const { width } = await acrossViewer(1)

      await pressControl(1, "[data-page-action='rotate-right']")
      await browser.waitUntil(async () => (await acrossViewer(1)).width !== width, {
        timeoutMsg: `turn ${turn} never reshaped the page`,
      })
      await browser.pause(300)
      expect(Math.abs((await acrossViewer(1)).offCentre)).toBeLessThanOrEqual(1)
    }
  })

  it("leaves the view where it stands across when a turn keeps the column's width", async () => {
    // At 100% the wide second page sets the column's width, which the first
    // page, turned, stays inside.
    await openPdfFromDisk(
      "column-held.pdf",
      minimalPdf(2, (index) => (index === 0 ? "0 0 595 842" : "0 0 1190 842")),
    )
    await $(preview(2)).waitForExist({ timeout: 30_000 })
    await $(`${session} [data-slot='zoom-controls-readout']`).click()
    await expect($(`${session} [data-slot='zoom-controls']`)).toHaveAttribute(
      "aria-label",
      "Zoom 100%",
    )
    await browser.waitUntil(async () => (await acrossViewer(1)).overflows, {
      timeoutMsg: "the second page never grew wider than the viewer",
    })
    // Off the axis, where holding a share of the turned page would move it.
    const scrolled = await browser.execute((scope: string) => {
      const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!

      viewer.scrollLeft = (viewer.scrollWidth - viewer.clientWidth) / 2 + 100

      return viewer.scrollLeft
    }, session)
    const { width } = await acrossViewer(1)

    await pressControl(1, "[data-page-action='rotate-right']")
    await browser.waitUntil(async () => (await acrossViewer(1)).width !== width, {
      timeoutMsg: "the turn never reshaped the page",
    })
    await browser.pause(300)
    expect(
      await browser.execute(
        (scope: string) =>
          document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!.scrollLeft,
        session,
      ),
    ).toBe(scrolled)
  })

  it("holds the page being read, and the page its fit measures, through edits above it", async () => {
    // Only page 2 is wide: a fit asked from it is half the scale of one from any other.
    await openPdfFromDisk(
      "held.pdf",
      minimalPdf(6, (index) => (index === 1 ? "0 0 400 300" : "0 0 200 300")),
    )
    await $(preview(6)).waitForExist({ timeout: 30_000 })
    await $(preview(2)).click()
    await browser.waitUntil(async () => (await pageStatus()) === "Page 2 of 6")
    await $(`${session} button[aria-label='Fit width']`).click()
    await browser.pause(600)
    const held = await viewerPage(2)

    await sidebarPageAction(1, "delete-pages")
    await browser.waitUntil(async () => (await pageCount()) === 5)
    await browser.pause(1800)
    expect(await pageStatus()).toBe("Page 1 of 5")
    expect(await viewerPage(1)).toEqual(held)

    await sidebarPageAction(3, "copy-pages")
    await sidebarPageAction(1, "paste-pages-before")
    await browser.waitUntil(async () => (await pageCount()) === 6)
    await browser.pause(1800)
    expect(await pageStatus()).toBe("Page 2 of 6")
    expect(await viewerPage(2)).toEqual(held)
  })

  for (const layout of ["down the column", "across a row"] as const) {
    it(`inserts a blank page from the gap before a page, ${layout}`, async () => {
      if (layout === "across a row") {
        await seedSettings({
          ui: { language: "en", sidebarWidth: TWO_COLUMNS, viewMode: "single" },
        })
        await refreshApp()
      }

      await openPdfFromDisk("gaps.pdf", bandedPdf(3))
      const [first, second, third] = await settledBands(3)
      expect(await columns()).toBe(layout === "across a row" ? 2 : 1)

      await pressControl(2, "[data-insert-gap='before']")
      await browser.waitUntil(async () => (await pageCount()) === 4, {
        timeoutMsg: "the gap's blank never came in",
      })
      await browser.waitUntil(
        async () => (await bandOrder()).join() === [first, 0, second, third].join(),
        { timeout: 15_000, timeoutMsg: "the blank is not between the first two pages" },
      )

      // The last page's gap after it adds at the end.
      await pressControl(4, "[data-insert-gap='after']")
      await browser.waitUntil(async () => (await pageCount()) === 5)
    })
  }

  it("keeps the viewer steady without jumping when deleting earlier or last pages from the sidebar", async () => {
    await openPdfFromDisk("steady-delete.pdf", bandedPdf(6))
    await $(preview(6)).waitForExist({ timeout: 30_000 })
    await $(preview(4)).click()
    await browser.waitUntil(async () => (await pageStatus()) === "Page 4 of 6")
    await browser.pause(350)

    const beforeDelete = await viewerPage(4)
    await sidebarPageAction(1, "delete-pages")
    await browser.waitUntil(async () => (await pageCount()) === 5)
    await browser.pause(300)

    expect(await pageStatus()).toBe("Page 3 of 5")
    expect(await viewerPage(3)).toEqual(beforeDelete)

    // Scroll to the end (page 5) and delete it: the preceding page 4 stays visible cleanly.
    await $(preview(5)).click()
    await browser.waitUntil(async () => (await pageStatus()) === "Page 5 of 5")
    await browser.pause(350)
    const precedingBefore = await viewerPage(4)

    await sidebarPageAction(5, "delete-pages")
    await browser.waitUntil(async () => (await pageCount()) === 4)
    await browser.pause(300)

    expect(await pageStatus()).toBe("Page 4 of 4")
    const page4Visible = await browser.execute((scope: string) => {
      const root = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
      const page = root.querySelector<HTMLElement>("[data-page-number='4']")!
      const viewport = root.getBoundingClientRect()
      const box = page.getBoundingClientRect()
      return {
        visible: box.bottom > viewport.top && box.top < viewport.bottom,
        width: Math.round(box.width),
      }
    }, session)
    expect(page4Visible).toEqual({ visible: true, width: precedingBefore.width })
  })

  it("keeps each page's pixels, and names the spread at once, as an edit pairs book view anew", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "book" } })
    await refreshApp()
    await openPdfFromDisk("repaired.pdf", bandedPdf(8))
    await $(preview(8)).waitForExist({ timeout: 30_000 })
    await readPage(5)
    await browser.waitUntil(async () => (await pageStatus()) === "Page 5 of 8")
    await browser.waitUntil(() =>
      browser.execute(
        (scope: string) =>
          document.querySelector(`${scope} [data-page-number='6'] canvas`)?.getAttribute(
            "data-rendered",
          ) === "true",
        session,
      ),
    )

    // Its canvas, and every status the edit shows from here on.
    await browser.execute((scope: string) => {
      const watched = window as Window & { __canvas?: Element; __statuses?: string[] }
      const status = document.querySelector(`${scope} [data-slot='page-status']`)!

      watched.__canvas = document.querySelector(`${scope} [data-page-number='6'] canvas`)!
      watched.__statuses = []
      new MutationObserver(() => {
        watched.__statuses!.push(status.getAttribute("aria-label") ?? "")
      }).observe(status, { attributeFilter: ["aria-label"] })
    }, session)

    // Page 1 gone, the pages read move a half spread: old 6 opens the next one.
    await sidebarPageAction(1, "delete-pages")
    await browser.waitUntil(async () => (await pageCount()) === 7)
    await browser.pause(600)

    expect(
      await browser.execute((scope: string) => {
        const watched = window as Window & { __canvas?: Element; __statuses?: string[] }
        const canvas = document.querySelector(`${scope} [data-page-number='5'] canvas`)

        return {
          same: canvas === watched.__canvas,
          rendered: canvas?.getAttribute("data-rendered"),
          statuses: watched.__statuses,
        }
      }, session),
    ).toEqual({ rendered: "true", same: true, statuses: ["Page 3 of 7"] })
  })

  it("does not jump the thumbnail scroll to the end when adding or deleting earlier pages in a large PDF", async () => {
    await openPdfFromDisk("large-steady-thumbs.pdf", minimalPdf(60))
    await $(preview(60)).waitForExist({ timeout: 30_000 })

    // Navigate to the last page so currentPage sits at the end of the document.
    const pageInput = $("input[aria-label='Page number']")
    await pageInput.click()
    await pageInput.setValue("60")
    await browser.keys("Enter")
    await browser.waitUntil(async () => (await pageStatus()) === "Page 60 of 60", {
      timeout: 15_000,
    })
    await browser.pause(350)

    // Scroll the thumbnail sidebar back to the top to add/delete near page 2.
    const thumbScrollTop = () =>
      browser.execute(
        (scope: string) =>
          Math.round(
            document.querySelector<HTMLElement>(`${scope} [data-thumbnail-scroll-root]`)!
              .scrollTop,
          ),
        activeSidebar,
      )

    await scrollPagesTo(1)
    await browser.waitUntil(async () => (await thumbScrollTop()) < 100)

    await sidebarPageAction(2, "insert-blank-before")
    await browser.waitUntil(async () => (await pageCount()) === 61)
    await browser.waitUntil(async () => (await pageStatus()) === "Page 61 of 61")
    await browser.pause(400)
    expect(await thumbScrollTop()).toBeLessThan(200)

    await sidebarPageAction(2, "delete-pages")
    await browser.waitUntil(async () => (await pageCount()) === 60)
    await browser.waitUntil(async () => (await pageStatus()) === "Page 60 of 60")
    await browser.pause(400)
    expect(await thumbScrollTop()).toBeLessThan(200)

    // Explicit navigation afterwards still brings the active thumbnail into view.
    await pageInput.click()
    await pageInput.setValue("60")
    await browser.keys("Enter")
    await browser.waitUntil(async () => (await thumbScrollTop()) > 1000, {
      timeout: 15_000,
    })
  })
})
