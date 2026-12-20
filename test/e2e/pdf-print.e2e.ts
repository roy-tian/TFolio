import { $, browser, expect } from "@wdio/globals"
import "@wdio/tauri-service"

import {
  appMenuItem,
  appMenuItemEnabled,
  clickAppMenuItem,
  closeAppMenu,
  dropZoneButton,
  minimalPdf,
  openPdfFromDisk,
  pointMultiPickerAt,
  refreshApp,
  renderedPage,
  seedSettings,
  textPdf,
  tooltipOn,
  writeScratchPdf,
} from "./helpers"

type PrintCall = {
  currentPage: number
  documentId: number
  jobTitle: string
}

type PrintHarnessWindow = Window & {
  __printCalls?: PrintCall[]
  __releasePrint?: () => void
  __tfolioE2E?: {
    printPdf?: (args: PrintCall) => Promise<"printed" | "cancelled" | "busy">
  }
}

const visible = "[data-document-session]:not([hidden])"
const activeSidebar = `${visible} [data-slot='app-sidebar']`

function installPrintSpy(mode: "ok" | "hold" | "fail" = "ok") {
  return browser.execute((selectedMode: string) => {
    const win = window as PrintHarnessWindow
    win.__printCalls = []
    win.__releasePrint = undefined
    win.__tfolioE2E = {
      ...win.__tfolioE2E,
      printPdf: (args: PrintCall) => {
        win.__printCalls!.push(args)
        if (selectedMode === "fail") {
          return Promise.reject(new Error("simulated print failure"))
        }
        if (selectedMode === "hold") {
          return new Promise<"printed">((resolve) => {
            win.__releasePrint = () => resolve("printed")
          })
        }
        return Promise.resolve("printed")
      },
    }
  }, mode)
}

function readPrintCalls() {
  return browser.execute(() => (window as PrintHarnessWindow).__printCalls ?? [])
}

function releaseHeldPrint() {
  return browser.execute(() => {
    ;(window as PrintHarnessWindow).__releasePrint?.()
  })
}

describe("TFolio native printing", () => {
  before(async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await dropZoneButton().waitForExist({ timeout: 30_000 })
  })

  it("disables Print on Home and ignores Ctrl+P there", async () => {
    await installPrintSpy("ok")
    expect(await appMenuItemEnabled("print")).toBe(false)

    await browser.keys(["Control", "p"])
    await browser.pause(150)
    expect(await readPrintCalls()).toEqual([])
  })

  it("prints from the menu and Ctrl+P, blocks Ctrl+Shift+P, and guards re-entry while active", async () => {
    await openPdfFromDisk("print-demo.pdf", textPdf(2))
    await renderedPage(`${visible} [data-page-number='1']`)

    // Menu trigger invokes printPdf with the document's name and current sheet.
    await installPrintSpy("hold")
    await clickAppMenuItem("print")
    await browser.waitUntil(async () => (await readPrintCalls()).length === 1, {
      timeoutMsg: "menu Print did not invoke printPdf",
    })

    const [firstCall] = await readPrintCalls()
    expect(firstCall?.jobTitle).toBe("print-demo.pdf")
    expect(firstCall?.currentPage).toBe(1)

    // While printing is in flight, the menu item is disabled with a tooltip
    // and a second Ctrl+P cannot start a concurrent print job.
    const printItem = await appMenuItem("print")
    expect(await printItem.getAttribute("data-disabled")).not.toBeNull()
    expect(await tooltipOn("[data-action='print']")).toBe("Printing in progress…")
    await closeAppMenu(printItem)

    await browser.keys(["Control", "p"])
    await browser.pause(150)
    expect(await readPrintCalls()).toHaveLength(1)

    await releaseHeldPrint()
    await browser.waitUntil(async () => await appMenuItemEnabled("print"), {
      timeoutMsg: "Print menu item did not re-enable after finishing",
    })

    // Plain Ctrl+P prints; Ctrl+Shift+P is consumed without firing printPdf.
    await installPrintSpy("ok")
    await browser.keys(["Control", "Shift", "p"])
    await browser.pause(150)
    expect(await readPrintCalls()).toEqual([])

    await browser.keys(["Control", "p"])
    await browser.waitUntil(async () => (await readPrintCalls()).length === 1, {
      timeoutMsg: "Ctrl+P did not invoke printPdf",
    })
  })

  it("passes the padded sheet number for merged files and surfaces print failures", async () => {
    await openPdfFromDisk("part-one.pdf", minimalPdf())
    await renderedPage(`${visible} [data-page-number='1']`)

    const secondPath = writeScratchPdf("part-two.pdf", minimalPdf())
    await pointMultiPickerAt([secondPath])
    await clickAppMenuItem("add-files")
    await $(`${activeSidebar} [data-thumbnail-page='2']`).waitForExist({
      timeout: 15_000,
    })

    // Enable odd-page start so a virtual blank sits between file 1 (page 1) and file 2 (page 2).
    const smartPadding = $(`${activeSidebar} [data-slot='pages-smart-padding']`)
    if ((await smartPadding.getAttribute("aria-pressed")) !== "true") {
      await smartPadding.click()
    }
    await $(`${visible} [data-padding-after='1']`).waitForExist({ timeout: 15_000 })

    // Navigate to document page 2, which lands on printed sheet 3.
    await $(`${activeSidebar} button[data-thumbnail-page='2']`).click()
    await browser.waitUntil(
      async () =>
        (await $(`${visible} input[aria-label='Page number']`).getValue()) === "3",
      { timeout: 10_000, timeoutMsg: "did not navigate to padded sheet 3" },
    )

    await installPrintSpy("ok")
    await browser.keys(["Control", "p"])
    await browser.waitUntil(async () => (await readPrintCalls()).length === 1, {
      timeoutMsg: "Ctrl+P did not invoke printPdf on padded document",
    })
    const [paddedCall] = await readPrintCalls()
    expect(paddedCall?.currentPage).toBe(3)

    // Backend refusal raises the corner danger notice.
    await installPrintSpy("fail")
    await clickAppMenuItem("print")
    const alert = $("[role='alert']")
    await alert.waitForDisplayed({ timeout: 10_000 })
    await expect(alert).toHaveText(expect.stringContaining("This PDF could not be printed."))
  })
})
