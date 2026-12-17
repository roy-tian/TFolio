import { useCallback, useMemo, useRef, useState } from "react"

import type { ReloadReason } from "@/components/ReloadPrompt"
import type { NoticeKind } from "@/lib/notices"
import { documentFileChanged } from "@/lib/openFiles"

/** What opening a file already in a tab comes to: the tab to show — that one,
    or the one a reload put in its place — and any refusal along the way. */
export type Reopened = { error: NoticeKind | null; id: number | null }

type ReopenTabOptions<Context> = {
  hasUnsavedWork: (documentId: number) => boolean
  /** Whether a save or edit operation is currently running on the tab. */
  isBusy: (documentId: number) => boolean
  /** Replaces the tab with a fresh open of its file, keeping it on failure.
      `confirm` runs once the file is read, right before the swap: the tab
      stayed editable through the read, so false keeps it after all. */
  reload: (
    documentId: number,
    context: Context,
    confirm: () => Promise<boolean>,
  ) => Promise<Reopened>
  /** Brings the tab forward, so the question is plainly about it. */
  show: (documentId: number) => void
  /** The tab's name, or null where it has gone. */
  tabName: (documentId: number) => string | null
}

type TabReloaderOptions<Context> = ReopenTabOptions<Context> & {
  ask: (name: string, reason: ReloadReason) => Promise<boolean>
  fileChanged?: (documentId: number) => Promise<boolean>
}

export function createTabReloader<Context>({
  ask,
  fileChanged = documentFileChanged,
  hasUnsavedWork,
  isBusy,
  reload,
  show,
  tabName,
}: TabReloaderOptions<Context>) {
  const reopen = async (documentId: number, context: Context): Promise<Reopened> => {
    const tab = tabName(documentId)

    if (tab === null) {
      return { error: null, id: null }
    }

    if (!(await fileChanged(documentId))) {
      return { error: null, id: documentId }
    }

    // A discard once agreed stands; otherwise asked wherever work exists,
    // including work begun while the file was being read.
    let discarding = false
    const confirm = async () => {
      if (discarding || !hasUnsavedWork(documentId)) {
        return true
      }

      show(documentId)
      discarding = await ask(tab, "changed")

      return discarding
    }

    if (!(await confirm())) {
      return { error: null, id: documentId }
    }

    return reload(documentId, context, confirm)
  }

  /** Explicit tab refresh: always reads from disk regardless of fingerprint,
      refuses while work is running, and asks before discarding unsaved edits. */
  const refresh = async (documentId: number, context: Context): Promise<Reopened> => {
    const tab = tabName(documentId)

    if (tab === null) {
      return { error: null, id: null }
    }

    if (isBusy(documentId)) {
      return { error: "tabReloadBusy", id: documentId }
    }

    // A tab closed while the file was read stays closed, and work started
    // meanwhile holds off the swap rather than cutting off a save or edit.
    let discarding = false
    let blocked: NoticeKind | null = null
    const confirm = async () => {
      if (tabName(documentId) === null) {
        return false
      }

      if (isBusy(documentId)) {
        blocked = "tabReloadBusy"
        return false
      }

      if (discarding || !hasUnsavedWork(documentId)) {
        return true
      }

      show(documentId)
      discarding = await ask(tab, "manual")

      if (!discarding || tabName(documentId) === null) {
        return false
      }

      if (isBusy(documentId)) {
        blocked = "tabReloadBusy"
        return false
      }

      return true
    }

    if (!(await confirm())) {
      return {
        error: blocked,
        id: tabName(documentId) === null ? null : documentId,
      }
    }

    const reopened = await reload(documentId, context, confirm)

    if (blocked && !reopened.error) {
      return { error: blocked, id: reopened.id }
    }

    return reopened
  }

  return { refresh, reopen }
}

/** An open of a file already in a tab shows that tab, unless something else
    has written the file since: then a tab with nothing to lose reloads it,
    and one with unsaved work asks first. `refresh` reloads a tab from disk
    on demand, sharing the same modal prompt. The callbacks must be stable. */
export function useReopenTab<Context>({
  hasUnsavedWork,
  isBusy,
  reload,
  show,
  tabName,
}: ReopenTabOptions<Context>) {
  // Kept after an answer, so the prompt keeps its words while it fades out.
  const [name, setName] = useState("")
  const [reason, setReason] = useState<ReloadReason>("changed")
  const [open, setOpen] = useState(false)
  const resolveRef = useRef<((reload: boolean) => void) | null>(null)

  // A second ask while one is open keeps its tab: the dialog is modal.
  const ask = useCallback((tab: string, nextReason: ReloadReason) => {
    if (resolveRef.current) {
      return Promise.resolve(false)
    }

    return new Promise<boolean>((resolve) => {
      resolveRef.current = resolve
      setName(tab)
      setReason(nextReason)
      setOpen(true)
    })
  }, [])

  const answer = useCallback((value: boolean) => {
    const resolve = resolveRef.current

    resolveRef.current = null
    setOpen(false)
    resolve?.(value)
  }, [])

  const { refresh, reopen } = useMemo(
    () =>
      createTabReloader({
        ask,
        hasUnsavedWork,
        isBusy,
        reload,
        show,
        tabName,
      }),
    [ask, hasUnsavedWork, isBusy, reload, show, tabName],
  )

  return { answer, name, open, reason, refresh, reopen }
}
