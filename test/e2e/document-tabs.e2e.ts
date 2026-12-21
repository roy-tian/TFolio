import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { $, $$, browser, expect } from "@wdio/globals"
import "@wdio/tauri-service"

import type { E2eOverrides } from "../../src/lib/e2e"

import {
  clickAppMenuItem,
  deletePageFromSidebar,
  dropZoneButton,
  emitDrag,
  minimalPdf,
  newDocumentButton,
  openPathViaDialog,
  openPdfFromDisk,
  recentFilesStore,
  refreshApp,
  seedSettings,
} from "./helpers"

function writePdf(name: string, pages: number) {
  const directory = mkdtempSync(path.join(tmpdir(), "tfolio-tabs-"))
  const filePath = path.join(directory, name)
  writeFileSync(filePath, minimalPdf(pages))
  return filePath
}

function tabButtons() {
  return $$("button[role='tab']")
}

function activePageStatus() {
  return $("[data-active='true'] [data-slot='page-status']").getAttribute(
    "aria-label",
  )
}

function waitForPageCount(count: number, timeoutMsg: string) {
  return browser.waitUntil(
    async () => (await activePageStatus())?.endsWith(` of ${count}`),
    { timeoutMsg },
  )
}

/** The strip's new button stays disabled while an open is still running. */
async function openAgain(filePath: string) {
  await newDocumentButton().waitForEnabled()
  await openPathViaDialog(filePath)
}

function tabButton(name: string) {
  return $(`//button[@role='tab'][normalize-space()='${name}']`)
}

/** Opens a document tab's context menu where a right-click on its title would. */
function openTabMenu(name: string) {
  return browser.execute((tabName: string) => {
    const tab = Array.from(
      document.querySelectorAll<HTMLElement>("[data-document-tab]"),
    ).find(
      (element) =>
        element.querySelector("button[role='tab']")?.textContent?.trim() ===
        tabName,
    )!
    const box = tab.getBoundingClientRect()

    tab.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: box.left + 20,
        clientY: box.top + 10,
      }),
    )
  }, name)
}

function tabNames() {
  return browser.execute(() =>
    Array.from(document.querySelectorAll("[data-document-tab]"), (tab) =>
      tab.querySelector("button[role='tab']")?.textContent?.trim() ?? "",
    ),
  )
}

/**
 * Drags the document tab at `from` onto `across` (0–1) of the tab at `to`,
 * 0-based among the documents — pointer events, the only press semantics a
 * test has under WebKitGTK. Held drags stash their release point: the strip
 * translates under the pointer mid-gesture, so a later release must restate
 * the coordinates the gesture actually rests at.
 */
function dragTab(from: number, to: number, across: number, release = true) {
  return browser.execute(
    (f: number, t: number, span: number, shouldRelease: boolean) => {
      const tab = (index: number) =>
        document.querySelector(`[data-list-index='${index}']`)!
      const fromBox = tab(f).getBoundingClientRect()
      const toBox = tab(t).getBoundingClientRect()
      // Over the tab's title, clear of its close button.
      const start = {
        x: fromBox.left + fromBox.width * 0.3,
        y: fromBox.top + fromBox.height / 2,
      }
      const dest = {
        x: toBox.left + toBox.width * span,
        y: toBox.top + toBox.height / 2,
      }

      tab(f).dispatchEvent(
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
          clientX: start.x + 12,
          clientY: start.y,
        }),
      )
      document.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: dest.x,
          clientY: dest.y,
        }),
      )

      if (shouldRelease) {
        document.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            clientX: dest.x,
            clientY: dest.y,
          }),
        )
      } else {
        ;(window as unknown as { __tabDragDest?: { x: number; y: number } }).__tabDragDest = dest
      }
    },
    from,
    to,
    across,
    release,
  )
}

function releaseHeldTab() {
  return browser.execute(() => {
    const dest = (window as unknown as { __tabDragDest: { x: number; y: number } })
      .__tabDragDest

    document.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        clientX: dest.x,
        clientY: dest.y,
      }),
    )
  })
}

/**
 * Drags the document tab at `from` past the strip's bottom edge and lets it
 * go there — the tear-off release, still inside the window as a real one
 * almost always is. The move command the release calls is the spec's own to
 * answer: a second window is not this lane's to drive.
 */
function dragTabOut(from: number) {
  return browser.execute((f: number) => {
    const tab = (index: number) =>
      document.querySelector(`[data-list-index='${index}']`)!
    const strip = document.querySelector("[data-tab-strip]")!
    const fromBox = tab(f).getBoundingClientRect()
    const stripBox = strip.getBoundingClientRect()
    const start = {
      x: fromBox.left + fromBox.width * 0.3,
      y: fromBox.top + fromBox.height / 2,
    }
    const dest = { x: start.x, y: stripBox.bottom + 160 }

    tab(f).dispatchEvent(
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
        clientX: start.x + 12,
        clientY: start.y,
      }),
    )
    document.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        clientX: dest.x,
        clientY: dest.y,
      }),
    )
    document.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        clientX: dest.x,
        clientY: dest.y,
      }),
    )
  }, from)
}

type RecordedMove = {
  at: { x: number; y: number } | null
  command: "document" | "newWindow"
  destLabel: string | null
  documentId: number
  name: string
}

type TabMoveSeam = Window & {
  __tfolioE2E?: E2eOverrides
  __tfolioMoves?: RecordedMove[]
}

/** Records the move commands the strip asks for instead of running them,
 * keeping which command ran and where it pointed, so a regression that calls
 * the wrong one or drops the release point cannot pass for a move. */
async function stubTabMoves() {
  await browser.execute(() => {
    const seam = window as TabMoveSeam

    seam.__tfolioMoves = []

    const record =
      (command: RecordedMove["command"]) =>
      (args: {
        at?: { x: number; y: number } | null
        destLabel?: string
        documentId: number
        tab: unknown
      }) => {
        seam.__tfolioMoves!.push({
          at: args.at ?? null,
          command,
          destLabel: args.destLabel ?? null,
          documentId: args.documentId,
          name: (args.tab as { name: string }).name,
        })

        return Promise.resolve()
      }

    seam.__tfolioE2E = {
      ...seam.__tfolioE2E,
      moveDocument: record("document"),
      moveDocumentNewWindow: record("newWindow"),
    }
  })
}

async function recordedMoves() {
  return browser.execute(
    () => (window as TabMoveSeam).__tfolioMoves ?? [],
  )
}

/** The document id a tab stands for, read off the strip before it goes. */
function tabDocumentId(name: string) {
  return browser.execute((tabName: string) => {
    const tab = Array.from(
      document.querySelectorAll<HTMLElement>("[data-document-tab]"),
    ).find((element) => element.textContent?.includes(tabName))

    return tab ? Number(tab.getAttribute("data-document-tab")) : null
  }, name)
}

function recentEntry(filePath: string) {
  return $(
    `//button[@data-slot='recent-file'][contains(., '${path.basename(filePath)}')]`,
  )
}

/**
 * A recent row's actions are hover-revealed and, hidden, hold no pointer
 * events, and the WebDriver can flip CSS :hover for neither, so the click is
 * dispatched in-page against the row's own button.
 */
function clickRecentAction(name: string, slot: string) {
  return browser.execute(
    (fileName: string, actionSlot: string) => {
      const row = Array.from(
        document.querySelectorAll<HTMLElement>("[data-slot='recent-file']"),
      ).find((entry) => entry.textContent?.includes(fileName))

      row
        ?.closest("li")
        ?.querySelector<HTMLElement>(`[data-slot='${actionSlot}']`)
        ?.click()
    },
    name,
    slot,
  )
}

function activeScrollTop() {
  return browser.execute(() => {
    const viewer = document.querySelector<HTMLElement>(
      "[data-document-session][data-active='true'] main",
    )

    return viewer ? Math.round(viewer.scrollTop) : -1
  })
}

async function settledScrollTop() {
  let previous = -1

  await browser.waitUntil(
    async () => {
      const current = await activeScrollTop()
      const settled = current > 0 && current === previous
      previous = current

      return settled
    },
    { interval: 200, timeoutMsg: "the viewer never settled at an offset" },
  )

  return previous
}

async function resetWorkspace() {
  await refreshApp()
  // The view mode persists, so leave it unset to start from the single view.
  await seedSettings({ ui: { language: "en" } })
  await refreshApp()
  await newDocumentButton().waitForExist({ timeout: 30_000 })
}

describe("independent document tabs", () => {
  beforeEach(resetWorkspace)

  it("creates a blank A4 PDF from the tab strip button", async () => {
    await expect(newDocumentButton()).toHaveAttribute("aria-label", "New PDF")
    await newDocumentButton().click()

    await tabButton("Untitled.pdf").waitForExist({ timeout: 15_000 })
    await expect(tabButton("Untitled.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )
    await waitForPageCount(1, "the blank PDF never showed its single page")
    const page = $("[data-active='true'] [data-page-number='1']")
    await page.waitForDisplayed()

    const ratio = await browser.execute(() => {
      const rect = document
        .querySelector("[data-active='true'] [data-page-number='1']")!
        .getBoundingClientRect()
      return rect.width / rect.height
    })
    expect(Math.abs(ratio - 595 / 842)).toBeLessThan(0.03)
  })

  it("closes the only clean document back to the home tab", async () => {
    await openPdfFromDisk("only.pdf", minimalPdf())
    const close = $("button[aria-label='Close only.pdf']")

    await close.waitForDisplayed()
    await close.click()
    await dropZoneButton().waitForDisplayed()
    await expect(tabButtons()).toBeElementsArrayOfSize(1)
    await expect($("#workspace-tab-home")).toBeFocused()
    await expect($("#workspace-tab-home")).toHaveAttribute(
      "aria-selected",
      "true",
    )
  })

  it("keeps the strip through an empty workspace and preserves per-tab state", async () => {
    const firstPath = await openPdfFromDisk("first.pdf", minimalPdf(3))
    await $("[data-page-number='1']").waitForDisplayed()
    await expect(tabButtons()).toBeElementsArrayOfSize(2)

    const pageInput = $("[data-active='true'] input[aria-label='Page number']")
    await pageInput.setValue("2")
    await browser.keys("Enter")
    await expect(pageInput).toHaveValue("2")
    // The offset as well as the page: a hidden tab measures 0x0, and laying its
    // pages out against that once left it clamped to the top of the document.
    const readingOffset = await settledScrollTop()

    const secondPath = writePdf("second.pdf", 1)
    await openPathViaDialog(secondPath)
    await tabButton("second.pdf").waitForExist()
    await expect(tabButtons()).toBeElementsArrayOfSize(3)
    await expect(tabButton("second.pdf")).toHaveAttribute(
      "aria-controls",
      expect.stringMatching(/^workspace-panel-/),
    )
    await expect($("button[aria-label='Close first.pdf']")).toHaveAttribute(
      "tabindex",
      "-1",
    )
    await expect(
      $("[data-active='true'] input[aria-label='Page number']"),
    ).toHaveValue("1")

    await tabButton("first.pdf").click()
    await expect(
      $("[data-active='true'] input[aria-label='Page number']"),
    ).toHaveValue("2")
    await browser.waitUntil(
      async () => (await activeScrollTop()) === readingOffset,
      { timeoutMsg: "the tab came back to a different reading position" },
    )

    // An exact duplicate activates its existing tab instead of opening a third.
    await tabButton("second.pdf").click()
    await openPathViaDialog(firstPath)
    await expect(tabButtons()).toBeElementsArrayOfSize(3)
    await expect(tabButton("first.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )

    await $("button[aria-label='Close second.pdf']").click()
    await expect(tabButtons()).toBeElementsArrayOfSize(2)
    await expect(tabButton("first.pdf")).toBeFocused()

    await openPathViaDialog(secondPath)
    await tabButton("first.pdf").click()
    const pageStatus = () =>
      $("[data-active='true'] [data-slot='page-status']").getAttribute("aria-label")
    // The sidebar acted on is the shown tab's, so wait until that is first.pdf.
    await browser.waitUntil(async () => (await pageStatus())?.endsWith(" of 3"), {
      timeoutMsg: "first.pdf never came to the front",
    })
    await deletePageFromSidebar(1)
    await browser.waitUntil(async () => (await pageStatus())?.endsWith(" of 2"), {
      timeoutMsg: "the page deletion never made the tab dirty",
    })

    await tabButton("second.pdf").click()
    await expect(
      $("[data-active='true'] button[aria-label^='Undo']"),
    ).toBeDisabled()
    await tabButton("first.pdf").click()
    await expect(
      $("[data-active='true'] button[aria-label^='Undo']"),
    ).toBeEnabled()

    await $("button[aria-label='Close first.pdf']").click()
    await expect($("[role='alertdialog']")).toBeDisplayed()
    await $("button=Keep editing").click()
    await expect(tabButtons()).toBeElementsArrayOfSize(3)

    await $("button[aria-label='Close first.pdf']").click()
    await $("button=Discard and close tab").click()
    await expect(tabButtons()).toBeElementsArrayOfSize(2)
  })

  it("reopens a closed document from the home tab's recent list", async () => {
    const filePath = await openPdfFromDisk("recent.pdf", minimalPdf(2))
    await $("[data-page-number='1']").waitForDisplayed()

    await $("button[aria-label='Close recent.pdf']").click()
    await dropZoneButton().waitForDisplayed()

    const entry = recentEntry(filePath)
    await entry.waitForDisplayed()
    await expect(entry).toHaveText(/recent\.pdf/)

    await entry.click()
    await tabButton("recent.pdf").waitForExist()
    await expect($("[data-page-number='1']")).toBeDisplayed()

    // A file already open is not opened twice: its recent entry just goes back
    // to the tab it is in.
    await $("#workspace-tab-home").click()
    await entry.click()
    await expect(tabButtons()).toBeElementsArrayOfSize(2)
    await expect(tabButton("recent.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )
  })

  it("finds an open file however it is named again", async () => {
    const filePath = writePdf("named.pdf", 2)
    const link = path.join(
      mkdtempSync(path.join(tmpdir(), "tfolio-tabs-")),
      "link.pdf",
    )
    symlinkSync(filePath, link)

    await openPathViaDialog(filePath)
    await tabButton("named.pdf").waitForExist()

    for (const alias of [`${path.dirname(filePath)}//named.pdf`, link]) {
      await $("#workspace-tab-home").click()
      await openAgain(alias)
      await browser.waitUntil(
        async () =>
          (await tabButton("named.pdf").getAttribute("aria-selected")) ===
          "true",
        { timeoutMsg: `${alias} did not lead back to the open tab` },
      )
      await expect(tabButtons()).toBeElementsArrayOfSize(2)
    }
  })

  it("reloads a clean tab whose file was changed elsewhere", async () => {
    const filePath = writePdf("changing.pdf", 2)

    await openPathViaDialog(filePath)
    await waitForPageCount(2, "the file never opened")
    const panel = await tabButton("changing.pdf").getAttribute("aria-controls")

    // Unchanged, an open only shows the tab the file is already in.
    await $("#workspace-tab-home").click()
    await openAgain(filePath)
    await expect(tabButton("changing.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )
    await expect(tabButton("changing.pdf")).toHaveAttribute(
      "aria-controls",
      panel,
    )

    writeFileSync(filePath, minimalPdf(5))
    await $("#workspace-tab-home").click()
    await openAgain(filePath)
    await waitForPageCount(5, "the changed file never replaced the tab's")
    await expect(tabButtons()).toBeElementsArrayOfSize(2)
    await expect($("[data-slot='reload-prompt']")).not.toBeExisting()
  })

  it("asks before a changed file replaces unsaved changes", async () => {
    const filePath = writePdf("edited.pdf", 3)
    // Queried afresh each time: the dialog unmounts between asks, and the
    // reload replaces the session the button belonged to.
    const prompt = () => $("[data-slot='reload-prompt']")
    const undo = () => $("[data-active='true'] button[aria-label^='Undo']")

    await openPathViaDialog(filePath)
    await waitForPageCount(3, "the file never opened")
    await deletePageFromSidebar(1)
    await waitForPageCount(2, "the page deletion never landed")

    writeFileSync(filePath, minimalPdf(5))

    await openAgain(filePath)
    await prompt().waitForDisplayed()
    await $("[data-action='reload-keep']").click()
    await prompt().waitForDisplayed({ reverse: true })
    expect(await activePageStatus()).toMatch(/ of 2$/)
    await expect(undo()).toBeEnabled()

    await openAgain(filePath)
    await prompt().waitForDisplayed()
    await $("[data-action='reload-confirm']").click()
    await waitForPageCount(5, "the reload never took the changed file")
    await expect(undo()).toBeDisabled()
    await expect(tabButtons()).toBeElementsArrayOfSize(2)
  })

  it("shows an image's tab when opened again, converting it afresh once changed", async () => {
    const image = path.join(
      mkdtempSync(path.join(tmpdir(), "tfolio-tabs-")),
      "scan.png",
    )
    copyFileSync(path.resolve("src-tauri/icons/32x32.png"), image)

    await openPathViaDialog(image)
    await tabButton("scan.png").waitForExist()
    const panel = await tabButton("scan.png").getAttribute("aria-controls")

    await $("#workspace-tab-home").click()
    await openAgain(image)
    await expect(tabButton("scan.png")).toHaveAttribute("aria-selected", "true")
    await expect(tabButton("scan.png")).toHaveAttribute("aria-controls", panel)
    await expect(tabButtons()).toBeElementsArrayOfSize(2)

    copyFileSync(path.resolve("src-tauri/icons/128x128.png"), image)
    await openAgain(image)
    await browser.waitUntil(
      async () =>
        (await tabButton("scan.png").getAttribute("aria-controls")) !== panel,
      { timeoutMsg: "the changed image was never converted again" },
    )
    await expect(tabButtons()).toBeElementsArrayOfSize(2)
  })

  it("removes one entry from the home tab's recent list", async () => {
    // Each open waits for the one before: the strip's open button is disabled
    // while an open is in flight, so a second click that lands early is lost.
    const removedPath = await openPdfFromDisk("removed-recent.pdf", minimalPdf(1))
    await expect(tabButton("removed-recent.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )
    await openPdfFromDisk("kept-recent.pdf", minimalPdf(1))
    await expect(tabButton("kept-recent.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )

    await $("#workspace-tab-home").click()
    const removedEntry = recentEntry(removedPath)
    await removedEntry.waitForDisplayed()

    await clickRecentAction("removed-recent.pdf", "remove-recent-file")

    await browser.waitUntil(async () => !(await removedEntry.isExisting()), {
      timeout: 15_000,
      timeoutMsg: "the removed entry never left the list",
    })

    // The store, not the page, is what the next run's home tab reads: the
    // removal must reach it while its neighbour survives.
    const store = recentFilesStore()
    await browser.waitUntil(
      () => {
        if (!existsSync(store)) {
          return false
        }

        const written = readFileSync(store, "utf8")

        return !written.includes(removedPath) && written.includes("kept-recent.pdf")
      },
      { timeout: 15_000, timeoutMsg: "the removal never reached the store" },
    )
  })

  it("reports a recent file gone before its folder could be shown", async () => {
    const filePath = await openPdfFromDisk("gone-recent.pdf", minimalPdf(1))
    await $("[data-page-number='1']").waitForDisplayed()

    await $("button[aria-label='Close gone-recent.pdf']").click()
    await dropZoneButton().waitForDisplayed()
    const entry = recentEntry(filePath)
    await entry.waitForDisplayed()

    // Gone after the home tab read the list, so its row is still on screen.
    // The reveal then fails before any file manager is asked.
    rmSync(filePath)
    await clickRecentAction("gone-recent.pdf", "reveal-recent-file")

    await expect($("[data-notice='revealFailed']")).toHaveText(
      /The file's folder could not be opened\./,
    )
    await browser.waitUntil(async () => !(await entry.isExisting()), {
      timeout: 15_000,
      timeoutMsg: "the gone file's entry never left the list",
    })
  })

  it("restores a recent file's view, zoom, and reading position", async () => {
    const filePath = await openPdfFromDisk("view-kept.pdf", minimalPdf(9))
    await $("[data-page-number='1']").waitForDisplayed()

    await $("button[aria-label='Book']").click()
    await expect($("button[aria-label='Book']")).toHaveAttribute(
      "aria-pressed",
      "true",
    )

    // Land on a known custom zoom: down to the floor, then six rungs back to
    // actual size (15%, 20%, 25%, 50%, 75%, 100%).
    const zoomOut = () => $("button[aria-label='Zoom out']")
    while (await zoomOut().isEnabled()) {
      await zoomOut().click()
    }
    for (let rung = 0; rung < 6; rung += 1) {
      await $("button[aria-label='Zoom in']").click()
    }
    await expect(
      $("[data-slot='zoom-controls']"),
    ).toHaveAttribute("aria-label", "Zoom 100%")

    const pageInput = $("[data-active='true'] input[aria-label='Page number']")
    await pageInput.setValue("5")
    await browser.keys("Enter")
    await settledScrollTop()

    // Keep a point inside the page, not merely its page number, so restoring a
    // raw "page 5" jump would not satisfy the offset assertion below.
    await browser.execute(() => {
      const viewer = document.querySelector<HTMLElement>(
        "[data-document-session][data-active='true'] main",
      )!
      viewer.scrollTop += 80
    })
    const readingOffset = await activeScrollTop()
    await expect(pageInput).toHaveValue("5")

    await $("button[aria-label='Close view-kept.pdf']").click()
    await dropZoneButton().waitForDisplayed()

    // The global default now disagrees with this file, proving that Book comes
    // from the recent entry rather than the ordinary view-mode preference.
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await dropZoneButton().waitForDisplayed()

    const entry = recentEntry(filePath)
    await entry.click()
    await tabButton("view-kept.pdf").waitForExist()
    await expect($("button[aria-label='Book']")).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await expect(
      $("[data-slot='zoom-controls']"),
    ).toHaveAttribute("aria-label", "Zoom 100%")
    await expect(
      $("[data-active='true'] input[aria-label='Page number']"),
    ).toHaveValue("5")
    await browser.waitUntil(
      async () => Math.abs((await activeScrollTop()) - readingOffset) <= 2,
      { timeoutMsg: "the recent file opened at a different reading position" },
    )
  })

  it("reorders tabs by dragging along the strip", async () => {
    await openPdfFromDisk("drag-a.pdf", minimalPdf(1))
    await openPdfFromDisk("drag-b.pdf", minimalPdf(1))
    await openPdfFromDisk("drag-c.pdf", minimalPdf(1))
    await expect(tabButtons()).toBeElementsArrayOfSize(4)

    // Held over the first tab, the dragged one rides the pointer as a ghost
    // while the strip itself still shows the order it started with.
    await dragTab(2, 0, 0.25, false)
    await expect(await tabNames()).toEqual([
      "drag-a.pdf",
      "drag-b.pdf",
      "drag-c.pdf",
    ])
    await browser.waitUntil(
      async () => (await $("[data-slot='tab-drag-ghost']").isExisting()),
      { timeoutMsg: "the dragged tab never appeared as a ghost" },
    )

    await releaseHeldTab()
    await browser.waitUntil(
      async () =>
        (await tabNames()).join() === "drag-c.pdf,drag-a.pdf,drag-b.pdf",
      { timeoutMsg: "the dragged tab never took the front place" },
    )
    // Home still leads the strip, ahead of the reordered documents.
    await expect((await tabButtons())[0]).toHaveAttribute(
      "id",
      "workspace-tab-home",
    )
    // Dragging is not activating: the tab that led the workspace still does.
    await expect(tabButton("drag-c.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )

    // The click a real press makes still activates, whatever dragged before it.
    await tabButton("drag-b.pdf").click()
    await expect(tabButton("drag-b.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )

    // And the other way: front to back.
    await dragTab(0, 2, 0.75)
    await browser.waitUntil(
      async () =>
        (await tabNames()).join() === "drag-a.pdf,drag-b.pdf,drag-c.pdf",
      { timeoutMsg: "the dragged tab never took the back place" },
    )
    await expect(tabButton("drag-b.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )
  })

  it("tears a tab dragged off the strip into a new window", async () => {
    await stubTabMoves()
    await openPdfFromDisk("tear-a.pdf", minimalPdf(1))
    await openPdfFromDisk("tear-b.pdf", minimalPdf(1))
    await expect(tabButtons()).toBeElementsArrayOfSize(3)

    const movedId = await tabDocumentId("tear-a.pdf")

    await dragTabOut(0)
    await browser.waitUntil(
      async () => (await recordedMoves()).length === 1,
      { timeoutMsg: "the release outside the strip never asked for a window" },
    )

    const [move] = await recordedMoves()
    expect(move.command).toBe("newWindow")
    expect(move.at).not.toBeNull()
    expect(move.documentId).toBe(movedId)
    expect(move.name).toBe("tear-a.pdf")
    // The tab left with the move; its document and the rest stayed.
    await browser.waitUntil(
      async () => (await tabNames()).join() === "tear-b.pdf",
      { timeoutMsg: "the torn-off tab never left the strip" },
    )
    await expect(tabButton("tear-b.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )
  })

  it("keeps a release inside the strip a reorder, spacer included", async () => {
    await stubTabMoves()
    await openPdfFromDisk("keep-a.pdf", minimalPdf(1))
    await openPdfFromDisk("keep-b.pdf", minimalPdf(1))
    await expect(tabButtons()).toBeElementsArrayOfSize(3)

    // The strip's trailing spacer is past the list but not out of the strip:
    // a release there sends the tab to the end, not to a window.
    await dragTab(0, 1, 1.6)
    await browser.waitUntil(
      async () => (await tabNames()).join() === "keep-b.pdf,keep-a.pdf",
      { timeoutMsg: "the drag into the spacer never reordered" },
    )
    expect(await recordedMoves()).toEqual([])
  })

  it("moves a tab to a new window from its context menu", async () => {
    await stubTabMoves()
    await openPdfFromDisk("menu-a.pdf", minimalPdf(1))
    await openPdfFromDisk("menu-b.pdf", minimalPdf(1))
    await expect(tabButtons()).toBeElementsArrayOfSize(3)

    const movedId = await tabDocumentId("menu-a.pdf")

    await openTabMenu("menu-a.pdf")
    await $("[data-action='tab-move-new-window']").click()

    await browser.waitUntil(
      async () => (await recordedMoves()).length === 1,
      { timeoutMsg: "the menu item never asked for a window" },
    )

    const [move] = await recordedMoves()
    // The menu has no drop point to place a window at: cascade, not a point.
    expect(move.command).toBe("newWindow")
    expect(move.at).toBeNull()
    expect(move.documentId).toBe(movedId)
    expect(move.name).toBe("menu-a.pdf")
    await browser.waitUntil(
      async () => (await tabNames()).join() === "menu-b.pdf",
      { timeoutMsg: "the moved tab never left the strip" },
    )
  })

  it("closes the tabs to the right, every other, or all from a tab's menu", async () => {
    await openPdfFromDisk("left.pdf", minimalPdf(2))
    await openPdfFromDisk("anchor.pdf", minimalPdf(1))
    await openPdfFromDisk("right-a.pdf", minimalPdf(1))
    await openPdfFromDisk("right-b.pdf", minimalPdf(1))
    await expect(tabButtons()).toBeElementsArrayOfSize(5)

    await openTabMenu("right-b.pdf")
    await $("[data-action='tab-close-others']").waitForDisplayed()
    await expect($("[data-action='tab-close-right']")).not.toExist()
    await browser.keys("Escape")
    await $("[data-action='tab-close-others']").waitForDisplayed({
      reverse: true,
    })

    // The active tab goes with them, so the one asked from takes its place.
    await openTabMenu("anchor.pdf")
    await $("[data-action='tab-close-right']").click()
    await browser.waitUntil(
      async () => (await tabNames()).join() === "left.pdf,anchor.pdf",
      { timeoutMsg: "the tabs to the right never closed" },
    )
    await expect(tabButton("anchor.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )

    // The menu's exit still holds a layer over the workspace, which defers
    // the switch: until it lands, `data-active` names anchor.pdf's panel.
    await tabButton("left.pdf").click()
    await expect(tabButton("left.pdf")).toHaveAttribute("aria-selected", "true")
    const pageStatus = () =>
      $("[data-active='true'] [data-slot='page-status']").getAttribute("aria-label")
    await browser.waitUntil(async () => (await pageStatus()) === "Page 1 of 2", {
      timeoutMsg: "left.pdf's panel never came to the front",
    })
    await deletePageFromSidebar(1)
    await browser.waitUntil(async () => (await pageStatus()) === "Page 1 of 1", {
      timeoutMsg: "the page deletion never made the tab dirty",
    })

    await openTabMenu("anchor.pdf")
    await $("[data-action='tab-close-others']").click()
    await expect($("[role='alertdialog']")).toBeDisplayed()
    await $("button=Discard and close tabs").click()
    await browser.waitUntil(
      async () => (await tabNames()).join() === "anchor.pdf",
      { timeoutMsg: "the other tabs never closed" },
    )
    await expect(tabButton("anchor.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )

    await openTabMenu("anchor.pdf")
    await $("[data-action='tab-close']").waitForDisplayed()
    for (const action of ["tab-close-others", "tab-close-right", "tab-close-all"]) {
      await expect($(`[data-action='${action}']`)).not.toExist()
    }
    await browser.keys("Escape")
    await $("[data-action='tab-close']").waitForDisplayed({ reverse: true })

    await openPdfFromDisk("last.pdf", minimalPdf(1))
    await expect(tabButtons()).toBeElementsArrayOfSize(3)
    await openTabMenu("anchor.pdf")
    await $("[data-action='tab-close-all']").click()
    await expect(tabButtons()).toBeElementsArrayOfSize(1)
    await expect($("#workspace-tab-home")).toHaveAttribute(
      "aria-selected",
      "true",
    )
  })

  it("reloads a tab from its context menu, handles unsaved changes and missing files, and disables reload on sourceless tabs", async () => {
    const frontPath = writePdf("front.pdf", 2)
    const backPath = writePdf("back.pdf", 2)
    const prompt = () => $("[data-slot='reload-prompt']")
    const undo = () => $("[data-active='true'] button[aria-label^='Undo']")

    await openPathViaDialog(frontPath)
    await waitForPageCount(2, "front.pdf never opened")
    await openPathViaDialog(backPath)
    await waitForPageCount(2, "back.pdf never opened")

    // Switch to front.pdf so back.pdf reloads while staying in the background.
    await tabButton("front.pdf").click()
    await expect(tabButton("front.pdf")).toHaveAttribute("aria-selected", "true")
    const oldBackPanel = await tabButton("back.pdf").getAttribute("aria-controls")

    writeFileSync(backPath, minimalPdf(5))
    await openTabMenu("back.pdf")
    await $("[data-action='tab-reload']").waitForDisplayed()
    await $("[data-action='tab-reload']").click()

    await browser.waitUntil(
      async () =>
        (await tabButton("back.pdf").getAttribute("aria-controls")) !==
        oldBackPanel,
      { timeoutMsg: "background tab reload never replaced back.pdf" },
    )
    await expect(tabButton("front.pdf")).toHaveAttribute("aria-selected", "true")
    await $("[data-notice='tabReloaded']").waitForDisplayed()
    await expect($("[data-notice='tabReloaded']")).toHaveText(
      expect.stringContaining("Reloaded back.pdf"),
    )

    await tabButton("back.pdf").click()
    await waitForPageCount(5, "reloaded back.pdf did not show the updated pages")

    // With unsaved changes, reloading from the background brings the tab forward and asks.
    await deletePageFromSidebar(1)
    await waitForPageCount(4, "the page deletion never landed")
    await tabButton("front.pdf").click()
    await expect(tabButton("front.pdf")).toHaveAttribute("aria-selected", "true")

    writeFileSync(backPath, minimalPdf(6))
    await openTabMenu("back.pdf")
    await $("[data-action='tab-reload']").waitForDisplayed()
    await $("[data-action='tab-reload']").click()

    await prompt().waitForDisplayed()
    await expect(tabButton("back.pdf")).toHaveAttribute("aria-selected", "true")
    await expect(prompt()).toHaveText(expect.stringContaining("Reload back.pdf?"))
    await $("[data-action='reload-keep']").click()
    await prompt().waitForDisplayed({ reverse: true })
    expect(await activePageStatus()).toMatch(/ of 4$/)
    await expect(undo()).toBeEnabled()

    await openTabMenu("back.pdf")
    await $("[data-action='tab-reload']").waitForDisplayed()
    await $("[data-action='tab-reload']").click()
    await prompt().waitForDisplayed()
    await $("[data-action='reload-confirm']").click()
    await waitForPageCount(6, "discard and reload never loaded the updated file")
    await expect(undo()).toBeDisabled()

    // Deleting the file on disk keeps the existing tab intact and reports the error.
    rmSync(backPath)
    await openTabMenu("back.pdf")
    await $("[data-action='tab-reload']").waitForDisplayed()
    await $("[data-action='tab-reload']").click()
    await $("[data-notice='openFailed']").waitForDisplayed()
    expect(await activePageStatus()).toMatch(/ of 6$/)

    // A sourceless new PDF keeps Reload visible but disabled.
    await newDocumentButton().click()
    await tabButton("Untitled.pdf").waitForExist()
    await openTabMenu("Untitled.pdf")
    const disabledReload = $("[data-action='tab-reload']")
    await disabledReload.waitForDisplayed()
    await expect(disabledReload).toHaveAttribute("aria-disabled", "true")
    await browser.keys("Escape")
    await disabledReload.waitForDisplayed({ reverse: true })
  })

  // A tab opened behind another was never laid out; were its size left to the
  // resize observer, its first frame would show pages fitted to no width at all.
  it("shows a tab opened in the background fitted from its first frame", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    await emitDrag("drag-drop", { x: 400, y: 400 }, [
      writePdf("in-front.pdf", 3),
      writePdf("behind.pdf", 3),
    ])
    await tabButton("behind.pdf").waitForExist({ timeout: 20_000 })
    await expect(tabButton("in-front.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )
    await $(
      "[data-document-session][data-active='true'] [data-page-number='1'] canvas[data-rendered='true']",
    ).waitForExist()

    // Pressed and sampled in the page: the frames a WebDriver click takes to
    // return would hide the one that matters.
    const widths = await browser.execute(async () => new Promise<number[]>((done) => {
      const tab = Array.from(
        document.querySelectorAll<HTMLButtonElement>("button[role='tab']"),
      ).find((button) => button.textContent?.trim() === "behind.pdf")!
      const seen: number[] = []

      const sample = () => {
        const page = document.querySelector(
          "[data-document-session][data-active='true'] [data-page-number='1']",
        )
        seen.push(page ? Math.round(page.getBoundingClientRect().width) : 0)

        if (seen.length < 6) {
          requestAnimationFrame(sample)
        } else {
          done(seen)
        }
      }

      tab.click()
      requestAnimationFrame(sample)
    }))

    await expect(tabButton("behind.pdf")).toHaveAttribute("aria-selected", "true")
    expect(widths[0]).toBeGreaterThan(100)
    expect(new Set(widths).size).toBe(1)
  })

  it("keeps a tab that arrives under a dialog behind it until it closes", async () => {
    await openPdfFromDisk("under-dialog.pdf", minimalPdf())
    await tabButton("under-dialog.pdf").waitForDisplayed()
    await clickAppMenuItem("settings")
    await $("[role='dialog']").waitForDisplayed()

    await emitDrag("drag-drop", { x: 400, y: 400 }, [
      writePdf("arrived.pdf", 1),
    ])
    await tabButton("arrived.pdf").waitForExist({ timeout: 20_000 })
    await expect(tabButton("under-dialog.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )

    await browser.keys(["Escape"])
    await $("[role='dialog']").waitForExist({ reverse: true })
    await expect(tabButton("arrived.pdf")).toHaveAttribute(
      "aria-selected",
      "true",
    )
  })

  it("asks before opening more than eight files at once: the first eight, or none", async () => {
    await seedSettings({ ui: { language: "en", viewMode: "single" } })
    await refreshApp()
    const paths = Array.from({ length: 9 }, (_, index) => writePdf(`many-${index + 1}.pdf`, 1))
    // Looked up afresh: the dialog is a new element each time it opens.
    const prompt = () => $("[data-slot='batch-limit-prompt']")

    // Given up, nothing opens, to choose again.
    await emitDrag("drag-drop", { x: 400, y: 400 }, paths)
    await prompt().waitForDisplayed({ timeout: 15_000 })
    await expect(prompt()).toHaveText(
      expect.stringContaining("At most 8 files open at once, and 9 were chosen."),
    )
    await $("[data-action='batch-limit-give-up']").click()
    // Gone, not only fading: a drop under a modal is not the workspace's.
    await prompt().waitForExist({ reverse: true })
    await expect(tabButtons()).toBeElementsArrayOfSize(1)

    // Taken, the first eight open.
    await emitDrag("drag-drop", { x: 400, y: 400 }, paths)
    await prompt().waitForDisplayed({ timeout: 15_000 })
    await expect($("[data-action='batch-limit-take']")).toHaveText("Open the first 8")
    await $("[data-action='batch-limit-take']").click()
    await tabButton("many-8.pdf").waitForExist({ timeout: 30_000 })
    await expect(tabButtons()).toBeElementsArrayOfSize(9)
    await expect(tabButton("many-9.pdf")).not.toExist()
  })
})
