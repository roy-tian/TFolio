import { $, browser, expect } from "@wdio/globals"
import "@wdio/tauri-service"

import {
  activeSidebar,
  bandedPdf,
  openPdfFromDisk,
  outlinedPdf,
  refreshApp,
  seedSettings,
  tooltipOn,
} from "./helpers"

const session = "[data-document-session][data-active='true']"
const grid = `${session} [data-slot='page-grid']`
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

/** A press and a drag of one preview to the gap before another, in one go. */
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

    // So does a double-click, which WebDriver makes none of on its own.
    await showGrid()
    await browser.execute((selector: string) => {
      document
        .querySelector(selector)!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }))
    }, preview(grid, 5))
    await $(grid).waitForExist({ reverse: true })
    await browser.waitUntil(async () => (await pageStatus()) === "Page 5 of 6", {
      timeoutMsg: "the reading view never came back on page 5",
    })

    // A search shows its matches in the reading view, which it goes back to.
    await showGrid()
    await browser.keys(["Control", "f"])
    await $(grid).waitForExist({ reverse: true })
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
})
