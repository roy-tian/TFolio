import { emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event"
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window"

const REQUEST_EVENT = "workspace://unsaved-request"
const RESPONSE_EVENT = "workspace://unsaved-response"

type Request = { id: string; requester: string }
type Response = { id: string; label: string; saving?: boolean; unsaved: boolean }

export type ElsewhereWork = {
  saving: boolean
  unsaved: boolean
}

/** Answers other windows' asks — an update install, a quit — for this one. */
export function watchUnsavedWork(
  hasUnsavedWorkNow: () => boolean,
  isSavingNow: () => boolean = () => false,
) {
  const label = getCurrentWindow().label

  return listen<Request>(REQUEST_EVENT, ({ payload }) => {
    void emitTo(payload.requester, RESPONSE_EVENT, {
      id: payload.id,
      label,
      saving: isSavingNow(),
      unsaved: hasUnsavedWorkNow(),
    } satisfies Response).catch(() => undefined)
  }, { target: label })
}

/** Whether any window but this one holds unsaved work or is mid-save. */
export async function workElsewhere(): Promise<ElsewhereWork> {
  let unlisten: UnlistenFn | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let saving = false
  let unsaved = false

  try {
    const requester = getCurrentWindow().label
    const pending = new Set(
      (await getAllWindows())
        .map((window) => window.label)
        .filter((label) => label !== requester),
    )

    if (pending.size === 0) {
      return { saving: false, unsaved: false }
    }

    const id = crypto.randomUUID()
    let finish: (work: ElsewhereWork) => void = () => undefined
    const answer = new Promise<ElsewhereWork>((resolve) => {
      finish = resolve
    })

    const answered = (label: string, work: { saving?: boolean; unsaved: boolean }) => {
      if (!pending.delete(label)) {
        return
      }

      saving ||= Boolean(work.saving)
      unsaved ||= work.unsaved

      if (pending.size === 0 || (saving && unsaved)) {
        finish({ saving, unsaved })
      }
    }

    unlisten = await listen<Response>(RESPONSE_EVENT, ({ payload }) => {
      if (payload.id === id) {
        answered(payload.label, { saving: payload.saving, unsaved: payload.unsaved !== false })
      }
    }, { target: requester })

    // An unresponsive or reloading window cannot vouch for its work, so keep
    // the discard confirmation when its answer is missing.
    timer = setTimeout(() => finish({ saving, unsaved: true }), 1_500)
    for (const label of pending) {
      // Unreachable, it cannot vouch for its work either; the rest still say
      // whether any of them is saving.
      void emitTo(label, REQUEST_EVENT, { id, requester } satisfies Request)
        .catch(() => answered(label, { unsaved: true }))
    }

    return await answer
  } catch {
    return { saving, unsaved: true }
  } finally {
    clearTimeout(timer)
    unlisten?.()
  }
}

/** Whether any window but this one holds unsaved work. */
export async function unsavedWorkElsewhere(): Promise<boolean> {
  const { saving, unsaved } = await workElsewhere()

  return saving || unsaved
}

export async function updateNeedsConfirmation(
  hasUnsavedWorkNow: () => boolean,
): Promise<boolean> {
  return (
    hasUnsavedWorkNow() ||
    (await unsavedWorkElsewhere()) ||
    hasUnsavedWorkNow()
  )
}
