import { describe, expect, mock, test } from "bun:test"

import type { ReloadReason } from "@/components/ReloadPrompt"
import { createTabReloader, type Reopened } from "@/hooks/useReopenTab"

function createHarness(options: {
  busy?: boolean
  changed?: boolean
  open?: boolean
  promptAnswer?: boolean
  unsaved?: boolean
} = {}) {
  const state = {
    busy: options.busy ?? false,
    changed: options.changed ?? false,
    open: options.open ?? true,
    promptAnswer: options.promptAnswer ?? true,
    unsaved: options.unsaved ?? false,
  }
  const asks: Array<{ name: string; reason: ReloadReason }> = []
  const fileChanged = mock(async () => state.changed)
  const show = mock(() => {})
  const ask = mock(async (name: string, reason: ReloadReason) => {
    asks.push({ name, reason })
    return state.promptAnswer
  })

  return { ask, asks, fileChanged, show, state }
}

describe("createTabReloader", () => {
  test("refresh reloads a clean tab even when the file fingerprint looks unchanged", async () => {
    const { ask, fileChanged, show, state } = createHarness({ changed: false })
    const reload = mock(
      async (
        _id: number,
        _ctx: string,
        confirm: () => Promise<boolean>,
      ): Promise<Reopened> => {
        expect(await confirm()).toBe(true)
        return { error: null, id: 2 }
      },
    )
    const { refresh } = createTabReloader({
      ask,
      fileChanged,
      hasUnsavedWork: () => state.unsaved,
      isBusy: () => state.busy,
      reload,
      show,
      tabName: () => (state.open ? "doc.pdf" : null),
    })

    expect(await refresh(1, "ctx")).toEqual({ error: null, id: 2 })
    expect(fileChanged).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    expect(show).not.toHaveBeenCalled()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  test("refresh refuses with tabReloadBusy when work is already running", async () => {
    const { ask, fileChanged, show, state } = createHarness({ busy: true })
    const reload = mock(async (): Promise<Reopened> => ({ error: null, id: 2 }))
    const { refresh } = createTabReloader({
      ask,
      fileChanged,
      hasUnsavedWork: () => state.unsaved,
      isBusy: () => state.busy,
      reload,
      show,
      tabName: () => (state.open ? "doc.pdf" : null),
    })

    expect(await refresh(1, "ctx")).toEqual({ error: "tabReloadBusy", id: 1 })
    expect(ask).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  test("refresh brings a dirty tab forward and asks with manual reason", async () => {
    const { ask, asks, fileChanged, show, state } = createHarness({
      promptAnswer: false,
      unsaved: true,
    })
    const reload = mock(async (): Promise<Reopened> => ({ error: null, id: 2 }))
    const { refresh } = createTabReloader({
      ask,
      fileChanged,
      hasUnsavedWork: () => state.unsaved,
      isBusy: () => state.busy,
      reload,
      show,
      tabName: () => (state.open ? "notes.pdf" : null),
    })

    expect(await refresh(1, "ctx")).toEqual({ error: null, id: 1 })
    expect(show).toHaveBeenCalledWith(1)
    expect(asks).toEqual([{ name: "notes.pdf", reason: "manual" }])
    expect(reload).not.toHaveBeenCalled()

    state.promptAnswer = true
    expect(await refresh(1, "ctx")).toEqual({ error: null, id: 2 })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  test("refresh holds off the swap if work starts while the file is being read", async () => {
    const { ask, fileChanged, show, state } = createHarness()
    const reload = mock(
      async (
        id: number,
        _ctx: string,
        confirm: () => Promise<boolean>,
      ): Promise<Reopened> => {
        state.busy = true
        expect(await confirm()).toBe(false)
        return { error: null, id }
      },
    )
    const { refresh } = createTabReloader({
      ask,
      fileChanged,
      hasUnsavedWork: () => state.unsaved,
      isBusy: () => state.busy,
      reload,
      show,
      tabName: () => (state.open ? "doc.pdf" : null),
    })

    expect(await refresh(1, "ctx")).toEqual({ error: "tabReloadBusy", id: 1 })
  })

  test("refresh asks if edits begin while reading and keeps a closed tab closed", async () => {
    const { ask, asks, fileChanged, show, state } = createHarness({
      promptAnswer: false,
    })
    const reload = mock(
      async (
        id: number,
        _ctx: string,
        confirm: () => Promise<boolean>,
      ): Promise<Reopened> => {
        state.unsaved = true
        if (!(await confirm())) {
          return { error: null, id }
        }
        return { error: null, id: 2 }
      },
    )
    const { refresh } = createTabReloader({
      ask,
      fileChanged,
      hasUnsavedWork: () => state.unsaved,
      isBusy: () => state.busy,
      reload,
      show,
      tabName: () => (state.open ? "doc.pdf" : null),
    })

    expect(await refresh(1, "ctx")).toEqual({ error: null, id: 1 })
    expect(asks).toEqual([{ name: "doc.pdf", reason: "manual" }])

    state.unsaved = false
    const reloadAfterClose = mock(
      async (
        id: number,
        _ctx: string,
        confirm: () => Promise<boolean>,
      ): Promise<Reopened> => {
        state.open = false
        expect(await confirm()).toBe(false)
        return { error: null, id }
      },
    )
    const closedReloader = createTabReloader({
      ask,
      fileChanged,
      hasUnsavedWork: () => state.unsaved,
      isBusy: () => state.busy,
      reload: reloadAfterClose,
      show,
      tabName: () => (state.open ? "doc.pdf" : null),
    })

    expect(await closedReloader.refresh(1, "ctx")).toEqual({ error: null, id: 1 })
  })

  test("reopen keeps checking fileChanged and asks with changed reason", async () => {
    const { ask, asks, fileChanged, show, state } = createHarness({
      changed: false,
      promptAnswer: true,
      unsaved: true,
    })
    const reload = mock(async (): Promise<Reopened> => ({ error: null, id: 2 }))
    const { reopen } = createTabReloader({
      ask,
      fileChanged,
      hasUnsavedWork: () => state.unsaved,
      isBusy: () => state.busy,
      reload,
      show,
      tabName: () => (state.open ? "doc.pdf" : null),
    })

    expect(await reopen(1, "ctx")).toEqual({ error: null, id: 1 })
    expect(fileChanged).toHaveBeenCalledTimes(1)
    expect(reload).not.toHaveBeenCalled()

    state.changed = true
    expect(await reopen(1, "ctx")).toEqual({ error: null, id: 2 })
    expect(asks).toEqual([{ name: "doc.pdf", reason: "changed" }])
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
