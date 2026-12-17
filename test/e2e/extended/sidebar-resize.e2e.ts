import { $, browser, expect } from "@wdio/globals"
import "@wdio/tauri-service"

import { activeSidebar, bandedPdf, openPdfFromDisk, refreshApp, seedSettings } from "../helpers"

const handle = `${activeSidebar} [data-slot='sidebar-resize']`
// PageThumbnails' COLUMNS_SETTLE_MS: how long a widening drag rests before
// the column takes more columns.
const SETTLE_MS = 150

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

describe("TFolio sidebar resizing", () => {
  beforeEach(async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
  })

  it("debounces widening while dragging and settles immediately on release", async () => {
    // Observing before the document's column does: WebKit tells observers of
    // a resize in the order they first observed, and the viewer's, which
    // renders at once, would otherwise run in between. Told first, this one
    // times each resize just before the column starts its wait.
    await browser.execute(() => {
      const probe = window as Window & { __resized?: number[]; __resizes?: ResizeObserver }

      probe.__resized = []
      probe.__resizes = new ResizeObserver((entries) => {
        if (entries.some(({ target }) => target !== document.documentElement)) {
          probe.__resized!.push(performance.now())
        }
      })
      probe.__resizes.observe(document.documentElement)
    })
    await openPdfFromDisk("widening.pdf", bandedPdf(30))
    await $(`${activeSidebar} [data-thumbnail-page='1'] canvas[data-rendered='true']`).waitForExist()

    // A drag out to the widest, a move each frame. A frame slower than the
    // wait, as on a loaded machine, is a rest of its own: when each resize
    // came, and each count the column took while the drag was held.
    const result = await browser.executeAsync(
      (
        selector: string,
        scope: string,
        done: (result: {
          afterRelease: string
          changes: { at: number; columns: string }[]
          resizes: number[]
          started: number
        }) => void,
      ) => {
        const probe = window as Window & { __resized?: number[]; __resizes?: ResizeObserver }
        const edge = document.querySelector<HTMLElement>(selector)!
        const column = document.querySelector<HTMLElement>(`${scope} [data-thumbnail-columns]`)!
        const box = edge.getBoundingClientRect()
        const start = { x: box.left + box.width / 2, y: box.top + 200 }
        const changes: { at: number; columns: string }[] = []
        const started = performance.now()
        let held = true
        let shown = column.getAttribute("data-thumbnail-columns")
        let frame = 0

        probe.__resizes!.observe(column.closest("[role='navigation']")!)
        new MutationObserver(() => {
          const next = column.getAttribute("data-thumbnail-columns")!

          if (held && next !== shown) {
            changes.push({ at: performance.now(), columns: next })
          }
          shown = next
        }).observe(column, { attributeFilter: ["data-thumbnail-columns"] })

        edge.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            clientX: start.x,
            clientY: start.y,
            isPrimary: true,
          }),
        )

        const tick = () => {
          frame += 1
          document.dispatchEvent(
            new PointerEvent("pointermove", {
              bubbles: true,
              clientX: start.x + frame * 8,
              clientY: start.y,
            }),
          )

          if (frame < 50) {
            requestAnimationFrame(tick)
          } else {
            held = false
            document.dispatchEvent(
              new PointerEvent("pointerup", {
                bubbles: true,
                clientX: start.x + frame * 8,
                clientY: start.y,
              }),
            )
            // Two frames after release, well inside the drag's settle wait.
            requestAnimationFrame(() =>
              requestAnimationFrame(() =>
                done({
                  afterRelease: column.getAttribute("data-thumbnail-columns")!,
                  changes,
                  resizes: probe.__resized!,
                  started,
                }),
              ),
            )
          }
        }

        requestAnimationFrame(tick)
      },
      handle,
      activeSidebar,
    )

    // Each count taken while held follows a rest of its own: one ending at it,
    // or, as its render can land after the drag has moved on, one between two
    // resizes since the count before. Less 2 ms: the probe hears a resize just
    // before the column, on a clock WebKit keeps to the millisecond.
    const rest = SETTLE_MS - 2
    const hurried: { at: number; columns?: string }[] = []
    let lastResize = result.started
    let lastChange = -Infinity
    let rested = false

    const events: { at: number; columns?: string }[] = [
      ...result.resizes.map((at) => ({ at })),
      ...result.changes,
    ].sort((a, b) => a.at - b.at)

    for (const event of events) {
      const quiet = event.at - lastResize >= rest

      if (event.columns !== undefined) {
        if (!rested && !quiet) {
          hurried.push(event)
        }
        rested = false
        lastChange = event.at
      } else {
        rested ||= quiet && lastResize > lastChange
        lastResize = event.at
      }
    }

    expect(hurried).toEqual([])
    expect(result.afterRelease).toBe("3")
  })

  it("takes the columns of a double-click's widening at once", async () => {
    await openPdfFromDisk("stepped.pdf", bandedPdf(30))
    await $(`${activeSidebar} [data-thumbnail-page='1'] canvas[data-rendered='true']`).waitForExist()
    expect(await columns()).toBe(1)

    // Two frames after the step, well inside a drag's wait.
    const counts = await browser.executeAsync(
      (selector: string, scope: string, done: (counts: string[]) => void) => {
        const read = () =>
          document
            .querySelector(`${scope} [data-thumbnail-columns]`)!
            .getAttribute("data-thumbnail-columns")!

        document.querySelector(selector)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
        requestAnimationFrame(() => requestAnimationFrame(() => done([read()])))
      },
      handle,
      activeSidebar,
    )

    expect(counts).toEqual(["3"])
  })
})
