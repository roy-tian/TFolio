import { isMacOS } from "@/lib/platform"

/** A chord over the platform's primary modifier — Ctrl, or Command on macOS. */
export type Shortcut = {
  alt?: boolean
  /** The letter it is written with, lower case; matched case-insensitively. */
  key: string
  shift?: boolean
}

/** What a keydown has to carry to be matched, so a test needs no live event. */
export type ShortcutEvent = {
  altKey: boolean
  code: string
  ctrlKey: boolean
  key: string
  metaKey: boolean
  shiftKey: boolean
}

/**
 * Named once for both halves: the keydown that runs the action and the hint
 * that promises it. None is registered with the OS.
 */
export const shortcuts = {
  actualSize: { key: "0" },
  new: { key: "n" },
  newWindow: { key: "n", shift: true },
  open: { key: "o" },
  pageNumbers: { alt: true, key: "p" },
  print: { key: "p" },
  redo: { key: "z", shift: true },
  save: { key: "s" },
  saveAll: { alt: true, key: "s" },
  saveAs: { key: "s", shift: true },
  search: { key: "f" },
  selectAll: { key: "a" },
  undo: { key: "z" },
  watermark: { alt: true, key: "w" },
  zoomIn: { key: "=" },
  zoomOut: { key: "-" },
} as const satisfies Record<string, Shortcut>

export type ZoomShortcut = "actual-size" | "in" | "out"

/**
 * By the character typed rather than an exact chord: `+` takes Shift on some
 * layouts and none on others or the keypad, and a layout that shifts its digits
 * types `0` with Shift held.
 */
export function zoomShortcut(
  event: ShortcutEvent,
  macOS = isMacOS(),
): ZoomShortcut | null {
  const primary = macOS ? event.metaKey : event.ctrlKey
  const foreign = macOS ? event.ctrlKey : event.metaKey

  if (!primary || foreign || event.altKey) {
    return null
  }

  if (event.key === shortcuts.zoomIn.key || event.key === "+") {
    return "in"
  }

  if (event.key === shortcuts.zoomOut.key) {
    return "out"
  }

  return event.key === shortcuts.actualSize.key ? "actual-size" : null
}

function namesLetter(event: ShortcutEvent, key: string) {
  if (event.key.toLowerCase() === key) {
    return true
  }

  // An Alt chord can compose a character instead of reporting the letter — ⌥s
  // on macOS, AltGr on some Windows layouts — leaving the physical key to name it.
  return event.altKey && event.code === `Key${key.toUpperCase()}`
}

/**
 * Every modifier is matched exactly, never merely required: ctrl+s,
 * ctrl+shift+s and ctrl+alt+s are three different chords.
 */
export function matchesShortcut(
  event: ShortcutEvent,
  shortcut: Shortcut,
  macOS = isMacOS(),
) {
  const primary = macOS ? event.metaKey : event.ctrlKey
  const foreign = macOS ? event.ctrlKey : event.metaKey

  return (
    primary &&
    !foreign &&
    event.altKey === Boolean(shortcut.alt) &&
    event.shiftKey === Boolean(shortcut.shift) &&
    namesLetter(event, shortcut.key)
  )
}

/**
 * Matches the WebView's own print chords — Ctrl+P / Cmd+P and Chromium's
 * Ctrl+Shift+P system print dialog, including non-Latin keyboard layouts —
 * while leaving Alt+P (page numbers) untouched.
 */
export function isWebViewPrintChord(
  event: ShortcutEvent,
  macOS = isMacOS(),
) {
  const primary = macOS ? event.metaKey : event.ctrlKey
  const foreign = macOS ? event.ctrlKey : event.metaKey

  return (
    primary &&
    !foreign &&
    !event.altKey &&
    (event.key.toLowerCase() === "p" || event.code === "KeyP")
  )
}

/**
 * Not a translated string: every locale writes these keys as the keyboard
 * does, in each platform's own order.
 */
export function formatShortcut(shortcut: Shortcut, macOS = isMacOS()) {
  const letter = shortcut.key.toUpperCase()

  if (macOS) {
    return `${shortcut.alt ? "⌥" : ""}${shortcut.shift ? "⇧" : ""}⌘${letter}`
  }

  return [
    "Ctrl",
    shortcut.alt ? "Alt" : null,
    shortcut.shift ? "Shift" : null,
    letter,
  ]
    .filter((part) => part !== null)
    .join("+")
}
