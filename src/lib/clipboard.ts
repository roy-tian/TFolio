import { invoke } from "@tauri-apps/api/core"

import { isTypingTarget } from "@/lib/contextMenu"
import { isMacOS, isWindows } from "@/lib/platform"

let reportFailure: (() => void) | undefined

/** Set by the window that shows notices: a copy fails after whoever asked
    for it has moved on. */
export function reportCopyFailures(report: (() => void) | undefined) {
  reportFailure = report
}

function hasTauri() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
}

/**
 * WebView2 writes the clipboard from msedgewebview2.exe, where a
 * document-control agent's copy block on TFolio does not reach; on Windows
 * every copy is written by this app's own process instead.
 */
export function copiesThroughApp() {
  return isWindows() && hasTauri()
}

function fieldSelection(target: EventTarget | null) {
  if (
    !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) ||
    target.selectionStart === null ||
    target.selectionEnd === null
  ) {
    return null
  }

  // The WebView never copies a password; neither does this.
  return target.type === "password"
    ? ""
    : target.value.slice(target.selectionStart, target.selectionEnd)
}

/**
 * On Windows, takes every copy the page's own handlers leave to the WebView
 * (a field's selection, page text no session reads): on `window`, after
 * every listener on `document` has had its turn.
 */
export function routeLeftoverCopies() {
  if (!copiesThroughApp()) {
    return
  }

  const route = (event: ClipboardEvent) => {
    if (event.defaultPrevented) {
      return
    }

    // Only a field can lose what is cut.
    if (event.type === "cut" && !isTypingTarget(event.target)) {
      return
    }

    const text =
      fieldSelection(event.target) ?? document.getSelection()?.toString() ?? ""

    if (!text) {
      return
    }

    event.preventDefault()
    copyPlainText(text)

    if (event.type === "cut") {
      // Through the editor, so the field's undo and input events still follow.
      document.execCommand("delete")
    }
  }

  window.addEventListener("copy", route)
  window.addEventListener("cut", route)
}

/** A copy still waiting on page text: one whose document closes under it
    writes nothing, as a select-all's does, rather than what was read. */
export function copyWhenRead(text: string | Promise<string>) {
  if (typeof text === "string") {
    copyPlainText(text)

    return
  }

  void text.then(copyPlainText).catch(() => undefined)
}

function fallbackCopyPlainText(text: string) {
  if (navigator.clipboard) {
    void navigator.clipboard.writeText(text).catch(() => copyViaCarrier(text))

    return
  }

  copyViaCarrier(text)
}

/**
 * The async clipboard goes first; where it is refused, the carrier field is a
 * real field because `execCommand` copies a selection, not an argument.
 * On macOS, a click in a native context menu happens outside WebKit's gesture,
 * so write directly to NSPasteboard when Tauri IPC is present.
 */
export function copyPlainText(text: string) {
  if (!text) {
    return
  }

  if (copiesThroughApp()) {
    // Never the WebView after a refusal: it would carry the copy past the agent.
    void invoke<boolean>("write_clipboard_text", { text })
      .then((ok) => {
        if (!ok) {
          reportFailure?.()
        }
      })
      .catch(() => reportFailure?.())

    return
  }

  if (isMacOS() && hasTauri()) {
    void invoke<boolean>("write_clipboard_text", { text })
      .then((ok) => {
        if (!ok) {
          fallbackCopyPlainText(text)
        }
      })
      .catch(() => fallbackCopyPlainText(text))

    return
  }

  fallbackCopyPlainText(text)
}

function copyViaCarrier(text: string) {
  const carrier = document.createElement("textarea")

  carrier.value = text
  carrier.readOnly = true
  carrier.style.position = "fixed"
  carrier.style.top = "0"
  carrier.style.opacity = "0"

  document.body.append(carrier)
  carrier.select()

  try {
    document.execCommand("copy")
  } finally {
    carrier.remove()
  }
}
