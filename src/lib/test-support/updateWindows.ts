import { mockIPC, mockWindows } from "@tauri-apps/api/mocks"

/** `null`: the window never answers; `"unreachable"`: the request to it fails. */
type MockWindowAnswer =
  | boolean
  | { saving?: boolean; unsaved: boolean }
  | null
  | "unreachable"

export function mockUpdateWindows(answers: Record<string, MockWindowAnswer>) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { crypto: globalThis.crypto },
  })
  mockWindows("main")
  const listeners = new Map<string, number>()
  const requests: string[] = []

  mockIPC((command, args) => {
    const data = args as {
      event: string
      handler: number
      target: { label: string }
      payload: { id: string; requester: string }
    }
    if (command === "plugin:window|get_all_windows") {
      return ["main", ...Object.keys(answers)]
    }
    if (command === "plugin:event|listen") {
      listeners.set(data.event, data.handler)
      return data.handler
    }
    if (command === "plugin:event|unlisten") {
      listeners.delete(data.event)
    }
    if (command === "plugin:event|emit_to") {
      requests.push(data.target.label)
      const answer = answers[data.target.label]
      if (answer === "unreachable") {
        throw new Error(`window not found: ${data.target.label}`)
      }
      if (answer === null || answer === undefined) {
        return
      }
      const saving = typeof answer === "object" ? Boolean(answer.saving) : false
      const unsaved = typeof answer === "object" ? answer.unsaved : answer
      const handler = listeners.get("workspace://unsaved-response")!
      const internals = (window as unknown as {
        __TAURI_INTERNALS__: { runCallback: (id: number, value: unknown) => void }
      }).__TAURI_INTERNALS__
      internals.runCallback(handler, {
        payload: { id: data.payload.id, label: data.target.label, saving, unsaved },
      })
    }
  })

  return { listeners, requests }
}
