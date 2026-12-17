import { describe, expect, mock, test } from "bun:test"
import i18next from "i18next"

import en from "@/i18n/locales/en"

import {
  activeTabAfterClose,
  buildTabMenuItems,
  canReloadTab,
  HOME_TAB_ID,
  otherTabIds,
  reorderedTabs,
  runTabMenuAction,
  selectOpenedTabId,
  tabIdForKey,
  type TabMenuActions,
} from "./documentTabs"

async function createEnglishT() {
  const instance = i18next.createInstance()
  await instance.init({
    fallbackLng: "en",
    interpolation: { escapeValue: false },
    lng: "en",
    resources: { en: { translation: en } },
    returnNull: false,
  })
  return instance.t.bind(instance)
}

function makeTabMenuActions(overrides: Partial<TabMenuActions> = {}): TabMenuActions {
  return {
    canCloseOthers: true,
    canCloseRight: true,
    canReload: true,
    name: "report.pdf",
    onClose: mock(() => {}),
    onCloseAll: mock(() => {}),
    onCloseOthers: mock(() => {}),
    onCloseRight: mock(() => {}),
    onMoveToNewWindow: mock(() => {}),
    onReload: mock(() => {}),
    ...overrides,
  }
}

describe("document tabs", () => {
  test("activates only a batch-opened tab that is still open", () => {
    expect(selectOpenedTabId([1, 2, 3], [2, 3], "first")).toBe(2)
    expect(selectOpenedTabId([1, 2, 3], [1, 2], "last")).toBe(2)
    expect(selectOpenedTabId([1, 2], [3], "last")).toBeNull()
  })

  test("closing the active tab selects its next neighbour, then its previous", () => {
    const ids = [HOME_TAB_ID, 1, 2, 3]

    expect(activeTabAfterClose(ids, 2, 2)).toBe(3)
    expect(activeTabAfterClose(ids, 3, 3)).toBe(2)
    expect(activeTabAfterClose(ids, 1, 2)).toBe(1)
  })

  test("closing the last document falls back to home", () => {
    expect(activeTabAfterClose([HOME_TAB_ID, 1], 1, 1)).toBe(HOME_TAB_ID)
  })

  test("closing others takes every other document, or those to the right", () => {
    const ids = [4, 7, 9]

    expect(otherTabIds(ids, 7, "all")).toEqual([4, 9])
    expect(otherTabIds(ids, 4, "right")).toEqual([7, 9])
    expect(otherTabIds(ids, 9, "right")).toEqual([])
    expect(otherTabIds([4], 4, "all")).toEqual([])
    expect(otherTabIds(ids, 5, "all")).toEqual([])
  })

  test("keyboard navigation wraps through home and supports the ends", () => {
    const ids = [HOME_TAB_ID, 4, 7, 9]

    expect(tabIdForKey(ids, HOME_TAB_ID, "ArrowLeft")).toBe(9)
    expect(tabIdForKey(ids, 9, "ArrowRight")).toBe(HOME_TAB_ID)
    expect(tabIdForKey(ids, 7, "Home")).toBe(HOME_TAB_ID)
    expect(tabIdForKey(ids, 7, "End")).toBe(9)
    expect(tabIdForKey(ids, 7, "Enter")).toBeNull()
  })

  test("a strip drag moves a tab forward and backward", () => {
    expect(reorderedTabs(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"])
    expect(reorderedTabs(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"])
  })

  test("a strip drag that lands nowhere changes nothing", () => {
    const tabs = ["a", "b", "c"]

    expect(reorderedTabs(tabs, 1, 1)).toBe(tabs)
    expect(reorderedTabs(tabs, -1, 0)).toBe(tabs)
    expect(reorderedTabs(tabs, 0, 3)).toBe(tabs)
    expect(reorderedTabs([], 0, 0)).toEqual([])
  })

  test("only tabs backed by a file on disk and not saving can reload", () => {
    expect(canReloadTab({ path: "/tmp/doc.pdf" })).toBe(true)
    expect(canReloadTab({ convertedFrom: "/tmp/scan.png", path: "" })).toBe(true)
    expect(canReloadTab({ path: "" })).toBe(false)
    expect(canReloadTab({ path: "/tmp/doc.pdf", saving: true })).toBe(false)
    expect(canReloadTab({ convertedFrom: "/tmp/doc.docx", path: "", saving: true })).toBe(
      false,
    )
  })

  test("builds and dispatches tab context menu items respecting reload and close guards", async () => {
    const t = await createEnglishT()
    const disabled = makeTabMenuActions({
      canCloseOthers: false,
      canCloseRight: false,
      canReload: false,
    })

    const disabledItems = buildTabMenuItems(disabled, t)
    expect(disabledItems[0]).toEqual({
      enabled: false,
      id: "tab-reload",
      kind: "item",
      label: "Reload",
    })
    expect(
      disabledItems.some(
        (item) => item.kind === "item" && item.id === "tab-close-others",
      ),
    ).toBe(false)

    expect(runTabMenuAction("tab-reload", disabled)).toBe(true)
    expect(disabled.onReload).not.toHaveBeenCalled()
    expect(runTabMenuAction("tab-close-others", disabled)).toBe(true)
    expect(disabled.onCloseOthers).not.toHaveBeenCalled()
    expect(runTabMenuAction("unknown", disabled)).toBe(false)

    const enabled = makeTabMenuActions()
    const enabledItems = buildTabMenuItems(enabled, t)
    expect(enabledItems[0]).toEqual({
      enabled: true,
      id: "tab-reload",
      kind: "item",
      label: "Reload",
    })
    expect(runTabMenuAction("tab-reload", enabled)).toBe(true)
    expect(enabled.onReload).toHaveBeenCalledTimes(1)
    expect(runTabMenuAction("tab-move-new-window", enabled)).toBe(true)
    expect(enabled.onMoveToNewWindow).toHaveBeenCalledTimes(1)
    expect(runTabMenuAction("tab-close-right", enabled)).toBe(true)
    expect(enabled.onCloseRight).toHaveBeenCalledTimes(1)
  })
})
