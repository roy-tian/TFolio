import { $, browser, expect } from "@wdio/globals"
import "@wdio/tauri-service"

import {
  appMenuItem,
  clickAppMenuItem,
  minimalPdf,
  openPdfFromDisk,
  refreshApp,
  seedSettings,
} from "./helpers"
import { calibratePointer, pointer } from "./nativePointer"

const session = "[data-document-session][data-active='true']"
const bar = `${session} [data-slot='status-bar']`

function labelsIn(scope: string) {
  return browser.execute(
    (css: string) =>
      Array.from(
        document.querySelectorAll(`${css} button[aria-label], ${css} input[aria-label]`),
        (control) => control.getAttribute("aria-label"),
      ),
    scope,
  )
}

describe("TFolio viewer controls", () => {
  let offset: { x: number; y: number }
  const moveTo = (x: number, y: number) => pointer({ x: x + offset.x, y: y + offset.y })

  before(async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await openPdfFromDisk("viewer-controls.pdf", minimalPdf(3, "0 0 595 842"))
    await $(`${session} [data-page-number='1'] canvas[data-rendered='true']`).waitForExist()
    offset = await calibratePointer()
  })

  it("puts where the reader is and how the pages are looked at in a status bar under the viewer", async () => {
    const titleBar = await labelsIn(`${session} [data-slot='toolbar']`)
    const level = await $(`${bar} [data-slot='zoom-controls-readout']`).getText()

    // The order reads left to right: the page, then the views, zoom and its
    // level (which resets it, named by what it shows), the fits, the turn.
    const viewing = [
      "Page number",
      "Single page",
      "Book",
      "Thumbnails",
      "Zoom out",
      "Zoom",
      "Zoom in",
      `Current zoom ${level}, click to reset to 100%`,
      "Fit width",
      "Fit page",
      "Rotate the view clockwise",
    ]
    expect(await labelsIn(bar)).toEqual(viewing)
    for (const label of viewing) {
      expect(titleBar).not.toContain(label)
    }

    // Right of the sidebar to the window's edges; the viewer ends where it
    // starts, so it covers no page.
    const layout = await browser.execute((css: string, scope: string) => {
      const box = document.querySelector(css)!.getBoundingClientRect()
      return {
        bottom: box.bottom,
        left: box.left,
        right: box.right,
        sidebarRight: document
          .querySelector(`${scope} [data-slot='app-sidebar']`)!
          .getBoundingClientRect().right,
        top: box.top,
        viewerBottom: document
          .querySelector(`${scope} [data-pdf-scroll-root]`)!
          .getBoundingClientRect().bottom,
        viewport: { height: innerHeight, width: innerWidth },
      }
    }, bar, session)
    expect(Math.round(layout.bottom)).toBe(layout.viewport.height)
    expect(Math.round(layout.right)).toBe(layout.viewport.width)
    expect(Math.round(layout.left)).toBe(Math.round(layout.sidebarRight))
    expect(Math.round(layout.viewerBottom)).toBe(Math.round(layout.top))
  })

  it("zooms as the slider is dragged, laying the pages out once let go", async () => {
    const zoomGroup = $(`${session} [data-slot='zoom-controls']`)
    const readout = $(`${bar} [data-slot='zoom-controls-readout']`)
    await readout.click()
    await expect(zoomGroup).toHaveAttribute("aria-label", "Zoom 100%")
    await expect(readout).toHaveText("100%")
    // At 100% a press would change nothing, so the name offers none.
    await expect(readout).toHaveAttribute("aria-label", "Current zoom 100%")

    const pageWidth = () =>
      browser.execute((css: string) =>
        document.querySelector(`${css} [data-page-number='1']`)!.getBoundingClientRect().width,
      session)
    const widthAtActualSize = await pageWidth()
    const thumb = await browser.execute((css: string) => {
      const rect = document.querySelector(`${css} [data-slot='slider-thumb']`)!.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }, bar)

    moveTo(thumb.x, thumb.y)
    pointer({ down: true })
    try {
      moveTo(thumb.x + 15, thumb.y)
      moveTo(thumb.x + 25, thumb.y)
      await browser.waitUntil(async () => (await readout.getText()) !== "100%", {
        timeoutMsg: "the readout never followed the drag",
      })
      // Held still well past the wheel's 150ms settle, the drag stays a preview.
      await browser.pause(500)
      expect(await zoomGroup.getAttribute("aria-label")).toBe("Zoom 100%")
    } finally {
      pointer({ down: false })
    }

    await browser.waitUntil(
      async () => (await zoomGroup.getAttribute("aria-label")) !== "Zoom 100%",
      { timeoutMsg: "letting go of the slider never zoomed" },
    )
    const level = Number((await zoomGroup.getAttribute("aria-label"))!.match(/\d+/)![0])
    expect(level).toBeGreaterThan(100)
    await expect(readout).toHaveText(`${level}%`)
    await browser.waitUntil(async () => (await pageWidth()) > widthAtActualSize, {
      timeoutMsg: "the pages were never laid out at the dragged zoom",
    })
  })

  it("turns every page in the view, not the file, holding the page being read", async () => {
    await $(`${bar} [data-slot='zoom-controls-readout']`).click()
    await browser.execute((css: string) => {
      document.querySelector(`${css} [data-page-number='2']`)!.scrollIntoView({ block: "start" })
    }, session)
    const pageInput = $(`${bar} input[aria-label='Page number']`)
    await browser.waitUntil(async () => (await pageInput.getValue()) === "2", {
      timeoutMsg: "scrolling never made page 2 the page being read",
    })
    const shape = () =>
      browser.execute((css: string) => {
        const viewer = document.querySelector(`${css} [data-pdf-scroll-root]`)!.getBoundingClientRect()
        const page = document.querySelector(`${css} [data-page-number='2']`)!.getBoundingClientRect()
        return {
          landscape: page.width > page.height,
          top: Math.round(page.top - viewer.top),
        }
      }, session)
    const before = await shape()
    expect(before.landscape).toBe(false)

    const rotate = $(`${bar} button[aria-label='Rotate the view clockwise']`)
    for (const turn of [90, 180, 270, 0]) {
      await rotate.click()
      await browser.waitUntil(async () => (await shape()).landscape === (turn % 180 !== 0), {
        timeoutMsg: `the view never turned to ${turn}°`,
      })
      // A page's top a pixel off is WebKit dropping the scroll's fraction.
      expect(Math.abs((await shape()).top - before.top)).toBeLessThanOrEqual(1)
      expect(await pageInput.getValue()).toBe("2")
      await expect($(`${session} [data-thumbnail-page='2']`)).toHaveAttribute(
        "data-rotation",
        String(turn),
      )
    }

    // Nothing was edited: the file stays as it is.
    await expect($(`${session} button[aria-label^='Undo']`)).toBeDisabled()
  })

  // macOS lets Liquid Glass through the docked sidebar alone, while Windows 11
  // layers Mica across the window with distinct surface tints and acrylic menus;
  // in both modes a modal turns translucent surfaces solid so its blurred copy
  // never leaves sharp UI words showing through. A menu's acrylic is a filter
  // over a solid ground for the same reason.
  it("layers native materials per platform and turns them solid under a modal", async () => {
    const isSolid = (selector: string, token: string) =>
      browser.execute(
        (css: string, cssVar: string) => {
          const element = document.querySelector<HTMLElement>(css)
          if (!element) return false
          const probe = document.createElement("div")
          probe.style.backgroundColor = `var(${cssVar})`
          document.body.append(probe)
          const solid = getComputedStyle(probe).backgroundColor
          probe.remove()
          return getComputedStyle(element).backgroundColor === solid
        },
        selector,
        token,
      )

    const dockedSidebar = `${session} [data-slot='app-sidebar'][data-sidebar-mode='docked']`
    const toolbar = `${session} [data-slot='toolbar']`
    const workspace = `${session} .workspace-background`

    // macOS Liquid Glass: only the docked sidebar lets the desktop through.
    await browser.execute(() => {
      document.documentElement.classList.add("native-workspace")
      document.documentElement.dataset.nativeMaterial = "glass"
    })
    try {
      await browser.waitUntil(async () => !(await isSolid(dockedSidebar, "--sidebar")), {
        timeoutMsg: "the docked sidebar never let the desktop through in glass mode",
      })
      expect(await isSolid(toolbar, "--background")).toBe(true)
      expect(await isSolid(workspace, "--workspace-background")).toBe(true)

      await clickAppMenuItem("settings")
      await $("[data-slot='dialog-content']").waitForDisplayed({ timeout: 15_000 })
      await browser.waitUntil(() => isSolid(dockedSidebar, "--sidebar"), {
        timeoutMsg: "the glass sidebar stayed see-through under the modal",
      })

      await browser.keys("Escape")
      await $("[data-slot='dialog-content']").waitForDisplayed({ reverse: true, timeout: 15_000 })
      await browser.waitUntil(async () => !(await isSolid(dockedSidebar, "--sidebar")), {
        timeoutMsg: "the glass sidebar stayed solid once the modal went",
      })
      expect(
        await browser.execute(() => "modalOpen" in document.documentElement.dataset),
      ).toBe(false)

      // Windows 11 Mica: sidebar, chrome, and workspace layer distinct tints
      // over Mica, turn solid under a modal, and menus wear the acrylic filter.
      await browser.execute(() => {
        document.documentElement.dataset.nativeMaterial = "mica"
      })
      await browser.waitUntil(
        async () =>
          !(await isSolid(dockedSidebar, "--sidebar")) &&
          !(await isSolid(toolbar, "--background")) &&
          !(await isSolid(workspace, "--workspace-background")),
        { timeoutMsg: "Mica surfaces never became translucent" },
      )

      const distinctGrounds = await browser.execute(
        (sidebarCss: string, workspaceCss: string) => {
          const sidebarColor = getComputedStyle(document.querySelector(sidebarCss)!).backgroundColor
          const workspaceColor = getComputedStyle(
            document.querySelector(workspaceCss)!,
          ).backgroundColor
          return sidebarColor !== workspaceColor
        },
        dockedSidebar,
        workspace,
      )
      expect(distinctGrounds).toBe(true)

      const settingsItem = await appMenuItem("settings")
      // Tinted by the filter alone: a background under it would tint twice.
      const menuMaterial = await browser.execute(() => {
        const menu = document.querySelector<HTMLElement>("[data-slot='dropdown-menu-content']")
        if (!menu || !(document.getElementById("acrylic") instanceof SVGFilterElement)) {
          return "missing"
        }
        const style = getComputedStyle(menu)
        const filter =
          style.getPropertyValue("backdrop-filter") ||
          style.getPropertyValue("-webkit-backdrop-filter")
        if (!filter.includes("#acrylic")) return `filter ${filter}`
        return style.backgroundColor === "rgba(0, 0, 0, 0)"
          ? "acrylic"
          : `background ${style.backgroundColor}`
      })
      expect(menuMaterial).toBe("acrylic")

      await settingsItem.click()
      await $("[data-slot='dialog-content']").waitForDisplayed({ timeout: 15_000 })
      await browser.waitUntil(
        async () =>
          (await isSolid(dockedSidebar, "--sidebar")) &&
          (await isSolid(toolbar, "--background")) &&
          (await isSolid(workspace, "--workspace-background")),
        { timeoutMsg: "Mica surfaces stayed see-through under the modal" },
      )

      await browser.keys("Escape")
      await $("[data-slot='dialog-content']").waitForDisplayed({ reverse: true, timeout: 15_000 })
      await browser.waitUntil(
        async () =>
          !(await isSolid(dockedSidebar, "--sidebar")) &&
          !(await isSolid(workspace, "--workspace-background")),
        { timeoutMsg: "Mica surfaces stayed solid once the modal went" },
      )

      // The page grid lies over the reading view rather than the desktop, so
      // it stays solid under Mica and hides the pages beneath.
      await $(`${bar} button[data-view='grid']`).click()
      const gridLayer = `${session} [data-page-grid-layer]`
      await $(gridLayer).waitForExist()
      expect(await isSolid(gridLayer, "--workspace-background")).toBe(true)
      await $(`${bar} button[data-view='single']`).click()
      await $(gridLayer).waitForExist({ reverse: true })
    } finally {
      await browser.execute(() => {
        document.documentElement.classList.remove("native-workspace")
        delete document.documentElement.dataset.nativeMaterial
      })
    }
  })
})
