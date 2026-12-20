import { $, browser, expect } from "@wdio/globals"

import { bandedPdf, minimalPdf, openPdfFromDisk, refreshApp, seedSettings } from "./helpers"
import { calibratePointer, pointer } from "./nativePointer"

describe("PDF scrolling", () => {
  before(async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
  })

  for (const viewMode of ["single", "book"] as const) {
    it(`lays ${viewMode} pages out below the tab strip and beside the sidebar`, async () => {
      await seedSettings({ ui: { language: "en", viewMode } })
      await refreshApp()
      await openPdfFromDisk(`beside-sidebar-${viewMode}.pdf`, bandedPdf(48))
      await browser.waitUntil(() => browser.execute(() => {
        const canvas = document.querySelector<HTMLCanvasElement>("[data-page-number='1'] canvas")
        return !!canvas && canvas.width > 100
      }))

      const layout = await browser.execute(() => {
        const session = "[data-document-session][data-active='true']"
        const viewer = document.querySelector<HTMLElement>(`${session} [data-pdf-scroll-root]`)!
        const strip = document.querySelector<HTMLElement>("[data-tab-strip]")!
        const sidebar = document.querySelector<HTMLElement>(`${session} [data-slot='app-sidebar']`)!
        const page = viewer.querySelector<HTMLElement>("[data-page-number='1']")!
        const viewerBox = viewer.getBoundingClientRect()
        const stripBox = strip.getBoundingClientRect()
        const sidebarBox = sidebar.getBoundingClientRect()

        return {
          blur: getComputedStyle(strip).backdropFilter,
          pageGap: page.getBoundingClientRect().top - viewerBox.top,
          sidebarRight: sidebarBox.right,
          stripBottom: stripBox.bottom,
          stripLeft: stripBox.left,
          stripRight: stripBox.right,
          viewerLeft: viewerBox.left,
          viewerTop: viewerBox.top,
          windowWidth: window.innerWidth,
        }
      })
      // The strip is opaque now: pages start below it rather than under it.
      expect(layout.blur).toBe("none")
      expect(layout.viewerTop).toBe(layout.stripBottom)
      expect(layout.viewerLeft).toBe(layout.sidebarRight)
      expect(layout.stripLeft).toBe(layout.sidebarRight)
      expect(layout.stripRight).toBe(layout.windowWidth)
      // An initial seek uses the page's 20px scroll margin; an untouched
      // layout keeps its 32px padding.
      expect(layout.pageGap).toBeGreaterThanOrEqual(20)
      expect(layout.pageGap).toBeLessThanOrEqual(32)
    })
  }

  it("gives the pages the sidebar's width when it is hidden, and keeps the menu in the toolbar", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await openPdfFromDisk("sidebar-toggle.pdf", minimalPdf(3, "0 0 595 842"))
    await $("[data-page-number='1'] canvas[data-rendered='true']").waitForExist()

    const session = "[data-document-session][data-active='true']"
    const viewerLeft = () => browser.execute((scope: string) =>
      document.querySelector(`${scope} [data-pdf-scroll-root]`)!.getBoundingClientRect().left, session)
    const toolbarMenu = $(`${session} [data-slot='toolbar'] [data-slot='app-menu']`)
    // The menu ends the bar, just before the window controls (this suite runs on Linux only).
    const menuEndsToolbar = () => browser.execute((scope: string) => {
      const menu = document.querySelector(`${scope} [data-slot='toolbar'] [data-slot='app-menu']`)!
      const next = menu.closest("[data-slot='toolbar'] > div > *")?.nextElementSibling
      return next?.getAttribute("data-slot") === "window-controls"
    }, session)

    expect(await viewerLeft()).toBeGreaterThan(200)
    await expect(toolbarMenu).toBeDisplayed()
    await expect($(`${session} [data-slot='app-sidebar'] [data-slot='app-menu']`)).not.toBeExisting()
    expect(await menuEndsToolbar()).toBe(true)

    await $(`${session} [data-slot='app-sidebar'] button[aria-label='Hide sidebar']`).click()
    await expect($(`${session} [data-slot='app-sidebar']`)).not.toBeExisting()
    await browser.waitUntil(async () => (await viewerLeft()) === 0)
    await expect(toolbarMenu).toBeDisplayed()
    expect(await menuEndsToolbar()).toBe(true)

    await $(`${session} [data-slot='toolbar'] button[aria-label='Show sidebar']`).click()
    await expect($(`${session} [data-slot='app-sidebar']`)).toBeDisplayed()
    await expect(toolbarMenu).toBeDisplayed()
  })

  // The browser keeps the scroll offset, so a page wider than the viewer would
  // ride the viewer's left edge across the sidebar's whole width.
  it("keeps a page wider than the viewer centred as the sidebar hides and shows", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await openPdfFromDisk("sidebar-centre.pdf", minimalPdf(3, "0 0 595 842"))
    await $("[data-page-number='1'] canvas[data-rendered='true']").waitForExist()

    const session = "[data-document-session][data-active='true']"
    await $(`${session} [data-slot='zoom-controls-readout']`).click()
    for (let rung = 0; rung < 5; rung += 1) {
      await $(`${session} button[aria-label='Zoom in']`).click()
    }
    await expect($(`${session} [data-slot='zoom-controls']`))
      .toHaveAttribute("aria-label", "Zoom 200%")

    type Centring = { left: number; offCentre: number; overflow: number }
    // Read once a frame has been drawn, as the reader sees it: the correction
    // lands in that frame's resize observer, and a script can run between the
    // click's commit and that frame.
    const centring = () => browser.execute(async (scope: string) => new Promise<Centring>((done) => {
      requestAnimationFrame(() => setTimeout(() => {
        const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
        const box = viewer.getBoundingClientRect()
        const page = viewer.querySelector("[data-page-number='1']")!.getBoundingClientRect()

        done({
          left: box.left,
          offCentre: page.left + page.width / 2 - (box.left + viewer.clientWidth / 2),
          overflow: viewer.scrollWidth - viewer.clientWidth,
        })
      }))
    }), session)

    await browser.execute((scope: string) => {
      const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
      viewer.scrollLeft = (viewer.scrollWidth - viewer.clientWidth) / 2
    }, session)
    const shown = await centring()
    expect(shown.overflow).toBeGreaterThan(0)
    expect(Math.abs(shown.offCentre)).toBeLessThanOrEqual(1)

    await $(`${session} [data-slot='app-sidebar'] button[aria-label='Hide sidebar']`).click()
    await browser.waitUntil(async () => (await centring()).left < shown.left)
    const hidden = await centring()
    expect(hidden.overflow).toBeGreaterThan(0)
    expect(Math.abs(hidden.offCentre)).toBeLessThanOrEqual(1)

    await $(`${session} [data-slot='toolbar'] button[aria-label='Show sidebar']`).click()
    await browser.waitUntil(async () => (await centring()).left > hidden.left)
    expect(Math.abs((await centring()).offCentre)).toBeLessThanOrEqual(1)
  })

  it("keeps alignment across viewport width resize, sidebar resize, and view/fit switches", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    // Page 6 is three times as wide as pages 1–5 so horizontal overflow remains
    // even when fit-page scales pages 1–5 down to fit vertically.
    await openPdfFromDisk(
      "alignment.pdf",
      minimalPdf(6, (index) => (index === 5 ? "0 0 1800 842" : "0 0 595 842")),
    )
    await $("[data-page-number='1'] canvas[data-rendered='true']").waitForExist()

    const session = "[data-document-session][data-active='true']"
    type Geometry = {
      bottom: number
      fractionX: number
      offCentreX: number
      offCentreY: number
      overflow: number
      top: number
      viewerBottom: number
      viewerTop: number
      viewerWidth: number
    }
    const measure = (pageNumber = 1, spread = false) =>
      browser.execute(
        async (scope: string, num: number, asSpread: boolean) => new Promise<Geometry>((done) => {
          requestAnimationFrame(() =>
            setTimeout(() => {
              const viewer = document.querySelector<HTMLElement>(
                `${scope} [data-pdf-scroll-root]`,
              )!
              const box = viewer.getBoundingClientRect()
              const page = viewer.querySelector<HTMLElement>(`[data-page-number='${num}']`)!
              const row = page.closest<HTMLElement>("[data-book-row]")?.dataset.bookRow
              const target = asSpread
                ? (viewer.querySelector<HTMLElement>(`[data-book-spread="${row}"]`) ?? page)
                : page
              const rect = target.getBoundingClientRect()
              const viewerCentreX = box.left + viewer.clientWidth / 2
              const viewerCentreY = box.top + viewer.clientHeight / 2

              done({
                bottom: rect.bottom,
                fractionX: (viewerCentreX - rect.left) / rect.width,
                offCentreX: rect.left + rect.width / 2 - viewerCentreX,
                offCentreY: rect.top + rect.height / 2 - viewerCentreY,
                overflow: viewer.scrollWidth - viewer.clientWidth,
                top: rect.top,
                viewerBottom: box.top + viewer.clientHeight,
                viewerTop: box.top,
                viewerWidth: viewer.clientWidth,
              })
            }),
          )
        }),
        session,
        pageNumber,
        spread,
      )

    try {
      // 1. Viewport horizontal resize & sidebar width resize keep a centred page centred,
      //    and preserve an intentional horizontal pan around the viewport's centre.
      await $(`${session} [data-slot='zoom-controls-readout']`).click()
      for (let rung = 0; rung < 5; rung += 1) {
        await $(`${session} button[aria-label='Zoom in']`).click()
      }
      await expect($(`${session} [data-slot='zoom-controls']`)).toHaveAttribute(
        "aria-label",
        "Zoom 200%",
      )
      await browser.execute((scope: string) => {
        const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
        viewer.scrollLeft = Math.round((viewer.scrollWidth - viewer.clientWidth) / 2)
      }, session)
      const beforeResize = await measure(1)
      expect(beforeResize.overflow).toBeGreaterThan(0)
      expect(Math.abs(beforeResize.offCentreX)).toBeLessThanOrEqual(1)

      // Narrow the window horizontally (no pre-resize event exists for OS window resizes).
      await browser.execute(() => {
        document.body.style.width = `${document.body.clientWidth - 180}px`
      })
      await browser.waitUntil(
        async () => (await measure(1)).viewerWidth < beforeResize.viewerWidth - 100,
      )
      expect(Math.abs((await measure(1)).offCentreX)).toBeLessThanOrEqual(1)

      // Restore window width and verify double-clicking the docked sidebar resize handle.
      await browser.execute(() => {
        document.body.style.width = ""
      })
      await browser.waitUntil(
        async () => Math.abs((await measure(1)).viewerWidth - beforeResize.viewerWidth) <= 1,
      )
      expect(Math.abs((await measure(1)).offCentreX)).toBeLessThanOrEqual(1)

      await browser.execute((scope: string) => {
        document
          .querySelector(`${scope} [data-slot='sidebar-resize']`)!
          .dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
      }, session)
      await browser.waitUntil(
        async () => (await measure(1)).viewerWidth < beforeResize.viewerWidth - 100,
      )
      expect(Math.abs((await measure(1)).offCentreX)).toBeLessThanOrEqual(1)

      await browser.execute((scope: string) => {
        document
          .querySelector(`${scope} [data-slot='sidebar-resize']`)!
          .dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
      }, session)
      await browser.waitUntil(
        async () => Math.abs((await measure(1)).viewerWidth - beforeResize.viewerWidth) <= 1,
      )
      expect(Math.abs((await measure(1)).offCentreX)).toBeLessThanOrEqual(1)

      // Deliberately panned off-centre: narrowing keeps that point at the viewport centre.
      await browser.execute((scope: string) => {
        const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
        const centre = Math.round((viewer.scrollWidth - viewer.clientWidth) / 2)
        viewer.scrollLeft = Math.max(0, centre - 240)
      }, session)
      const pannedBefore = await measure(1)
      expect(pannedBefore.offCentreX).toBeGreaterThan(100)

      await browser.execute(() => {
        document.body.style.width = `${document.body.clientWidth - 140}px`
      })
      await browser.waitUntil(
        async () => (await measure(1)).viewerWidth < pannedBefore.viewerWidth - 100,
      )
      const pannedAfter = await measure(1)
      expect(Math.abs(pannedAfter.fractionX - pannedBefore.fractionX)).toBeLessThan(0.005)

      await browser.execute(() => {
        document.body.style.width = ""
      })
      await browser.waitUntil(
        async () => Math.abs((await measure(1)).viewerWidth - beforeResize.viewerWidth) <= 1,
      )

      // 2. Switching single <-> book view at an overflowing zoom centres horizontally both ways.
      await browser.execute((scope: string) => {
        const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
        viewer.scrollLeft = 0
      }, session)
      await $(`${session} button[aria-label='Book']`).click()
      await $(`${session} [data-view-mode='book']`).waitForExist()
      const bookSpread = await measure(1, true)
      expect(bookSpread.overflow).toBeGreaterThan(0)
      expect(Math.abs(bookSpread.offCentreX)).toBeLessThanOrEqual(1)

      await browser.execute((scope: string) => {
        const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
        viewer.scrollLeft = viewer.scrollWidth
      }, session)
      await $(`${session} button[aria-label='Single page']`).click()
      await $(`${session} [data-view-mode='single']`).waitForExist()
      const backToSingle = await measure(1)
      expect(backToSingle.overflow).toBeGreaterThan(0)
      expect(Math.abs(backToSingle.offCentreX)).toBeLessThanOrEqual(1)

      // 3. Fit width and fit page centre horizontally even with wider pages elsewhere,
      //    and fit page also frames the current page vertically centred inside the viewport.
      const pageInput = $(`${session} input[aria-label='Page number']`)
      await pageInput.setValue("3")
      await browser.keys("Enter")
      await browser.waitUntil(async () => (await pageInput.getValue()) === "3")
      // Settle on page 3's top edge before toggling fit presets.
      await browser.execute((scope: string) => {
        const page = document.querySelector<HTMLElement>(`${scope} [data-page-number='3']`)!
        page.scrollIntoView({ behavior: "auto", block: "start" })
      }, session)

      const fitWidth = $(`${session} button[aria-label='Fit width']`)
      const fitPage = $(`${session} button[aria-label='Fit page']`)

      await fitWidth.click()
      await expect(fitWidth).toHaveAttribute("aria-pressed", "true")
      const fittedWidth = await measure(3)
      expect(fittedWidth.overflow).toBeGreaterThan(0)
      expect(Math.abs(fittedWidth.offCentreX)).toBeLessThanOrEqual(1)

      // Pan horizontally off-centre while reading page 3's top: re-applying Fit width
      // re-centres horizontally without jumping vertically away from the reading line.
      await browser.execute((scope: string) => {
        const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
        const page = viewer.querySelector<HTMLElement>("[data-page-number='3']")!
        page.scrollIntoView({ behavior: "auto", block: "start" })
        viewer.scrollLeft = 0
      }, session)
      const pannedAtTop = await measure(3)
      expect(Math.abs(pannedAtTop.offCentreX)).toBeGreaterThan(20)

      await fitWidth.click()
      const recentredWidth = await measure(3)
      expect(Math.abs(recentredWidth.offCentreX)).toBeLessThanOrEqual(1)
      expect(Math.abs(recentredWidth.top - pannedAtTop.top)).toBeLessThanOrEqual(1)

      // Pan horizontally off-centre again, then switch to Fit page: centres on both axes.
      await browser.execute((scope: string) => {
        const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
        viewer.scrollLeft = 0
      }, session)
      expect(Math.abs((await measure(3)).offCentreX)).toBeGreaterThan(20)

      await fitPage.click()
      await expect(fitPage).toHaveAttribute("aria-pressed", "true")
      const fittedPage = await measure(3)
      expect(fittedPage.overflow).toBeGreaterThan(0)
      expect(Math.abs(fittedPage.offCentreX)).toBeLessThanOrEqual(1)
      expect(Math.abs(fittedPage.offCentreY)).toBeLessThanOrEqual(1)
      expect(fittedPage.top).toBeGreaterThanOrEqual(fittedPage.viewerTop - 1)
      expect(fittedPage.bottom).toBeLessThanOrEqual(fittedPage.viewerBottom + 1)

      // Switching back from fit page to fit width keeps horizontal centre too.
      await browser.execute((scope: string) => {
        const viewer = document.querySelector<HTMLElement>(`${scope} [data-pdf-scroll-root]`)!
        viewer.scrollLeft = 0
      }, session)
      await fitWidth.click()
      await expect(fitWidth).toHaveAttribute("aria-pressed", "true")
      const refittedWidth = await measure(3)
      expect(refittedWidth.overflow).toBeGreaterThan(0)
      expect(Math.abs(refittedWidth.offCentreX)).toBeLessThanOrEqual(1)
    } finally {
      await browser.execute(() => {
        document.body.style.width = ""
      })
    }
  })

  it("keeps page navigation and fit-page below the tabs", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await openPdfFromDisk("tab-inset-fit.pdf", bandedPdf(3))
    await $("[data-page-number='1'] canvas[data-rendered='true']").waitForExist()
    await $("button[aria-label='Fit page']").click()
    const pageInput = $("input[aria-label='Page number']")
    await pageInput.setValue("2")
    await browser.keys("Enter")
    await browser.waitUntil(() => browser.execute(() => {
      const strip = document.querySelector("[data-tab-strip]")!.getBoundingClientRect()
      const page = document.querySelector("[data-page-number='2']")!.getBoundingClientRect()
      const viewer = document.querySelector("[data-pdf-scroll-root]")!.getBoundingClientRect()
      return Math.abs(page.top - strip.bottom - 20) <= 1 && page.bottom <= viewer.bottom
    }))
    await expect(pageInput).toHaveValue("2")
  })

  it("renders the next page before it reaches the viewer", async () => {
    await openPdfFromDisk("prefetch.pdf", minimalPdf(3, "0 0 595 842"))
    const nextPage = $(
      "[data-document-session][data-active='true'] [data-page-number='2']",
    )
    await nextPage.waitForExist()

    const before = await browser.execute(() => {
      const viewer = document.querySelector<HTMLElement>(
        "[data-document-session][data-active='true'] main",
      )!
      const page = viewer.querySelector<HTMLElement>("[data-page-number='2']")!

      return {
        gap:
          page.getBoundingClientRect().top -
          viewer.getBoundingClientRect().bottom,
        scrollTop: viewer.scrollTop,
      }
    })
    expect(before.gap).toBeGreaterThan(0)
    expect(before.gap).toBeLessThan(800)

    await nextPage.$("canvas[data-rendered='true']").waitForExist({
      timeout: 30_000,
      timeoutMsg: "the next page was not rendered ahead of the viewport",
    })
    const after = await browser.execute(() => {
      const viewer = document.querySelector<HTMLElement>(
        "[data-document-session][data-active='true'] main",
      )!
      const page = viewer.querySelector<HTMLElement>("[data-page-number='2']")!

      return {
        gap:
          page.getBoundingClientRect().top -
          viewer.getBoundingClientRect().bottom,
        scrollTop: viewer.scrollTop,
      }
    })
    expect(after.scrollTop).toBe(before.scrollTop)
    expect(after.gap).toBeGreaterThan(0)
  })

  it("names the page gone to at the end, though the view cannot bring it to the top", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await openPdfFromDisk("end-jump.pdf", bandedPdf(16))
    await $("[data-page-number='1'] canvas[data-rendered='true']").waitForExist()
    // Zoomed all the way out: many pages show at once, and still overflow.
    while (await $("button[aria-label='Zoom out']").isEnabled()) {
      await $("button[aria-label='Zoom out']").click()
    }
    const status = $("[data-slot='page-status']")
    const scrollBy = (by: number) =>
      browser.execute((distance: number) => {
        document.querySelector("[data-pdf-scroll-root]")!.scrollBy({ behavior: "instant", top: distance })
      }, by)

    await $("input[aria-label='Page number']").setValue("15")
    await browser.keys("Enter")
    await expect(status).toHaveAttribute("aria-label", "Page 15 of 16")
    // Past the time a jump has to arrive (a smooth one takes about 0.3 s,
    // however far), landed short of the top.
    await browser.pause(1800)
    await expect(status).toHaveAttribute("aria-label", "Page 15 of 16")

    // A nudge keeps the page gone to; reading on lets it go.
    await scrollBy(-8)
    await browser.pause(300)
    await expect(status).toHaveAttribute("aria-label", "Page 15 of 16")
    await scrollBy(-400)
    await browser.waitUntil(async () => (await status.getAttribute("aria-label")) !== "Page 15 of 16", {
      timeoutMsg: "the page gone to held on after the reader scrolled away",
    })
  })

  // Pressed for real: the bridge's click never let go of the selection the
  // way a released button does, which left the caret before the number.
  it("keeps a focused page field on the page read until something is typed", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await openPdfFromDisk("page-field.pdf", bandedPdf(12))
    await $("[data-page-number='1'] canvas[data-rendered='true']").waitForExist()
    const offset = await calibratePointer()
    const field = () => browser.execute(() => {
      const input = document.querySelector<HTMLInputElement>("input[aria-label='Page number']")!

      return {
        focused: document.activeElement === input,
        selected: input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0),
        value: input.value,
      }
    })
    const press = async () => {
      const at = await browser.execute(() => {
        const box = document.querySelector("input[aria-label='Page number']")!.getBoundingClientRect()

        return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
      })
      pointer({ x: at.x + offset.x, y: at.y + offset.y })
      pointer({ down: true })
      pointer({ down: false })
      await browser.waitUntil(async () => (await field()).focused)
    }
    const readTo = async (page: number) => {
      await browser.execute((page) => {
        document.querySelector(`[data-page-number='${page}']`)!.scrollIntoView({ block: "start" })
      }, page)
      await expect($("[data-slot='page-status']")).toHaveAttribute("aria-label", `Page ${page} of 12`)
    }

    await press()
    expect(await field()).toEqual({ focused: true, selected: "1", value: "1" })

    await readTo(5)
    expect(await field()).toEqual({ focused: true, selected: "5", value: "5" })

    // Not `setValue`: the bridge's clear blurs the field, which drops the
    // draft, and its typing then appends to the restored number ("59").
    await browser.execute(() => {
      const input = document.querySelector<HTMLInputElement>("input[aria-label='Page number']")!

      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "9")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await readTo(3)
    expect((await field()).value).toBe("9")
    await browser.keys("Enter")
    await expect($("[data-slot='page-status']")).toHaveAttribute("aria-label", "Page 9 of 12")

    // Untyped, Enter stands on the page the field has followed to.
    await press()
    await readTo(4)
    await browser.keys("Enter")
    await browser.pause(500)
    await expect($("[data-slot='page-status']")).toHaveAttribute("aria-label", "Page 4 of 12")
    expect(await field()).toMatchObject({ focused: false, value: "4" })
  })
})
