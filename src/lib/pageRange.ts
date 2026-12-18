import { NO_PADDING, pagesInSheets, type PaddingSheet } from "@/lib/padding"

/** What a page-range field holds: every page, the pages a readable selection
    named, or the reason the reader's typing cannot be honoured — sorted and
    free of repeats whatever order they were listed in. */
export type PageSelection =
  | { kind: "all" }
  | { kind: "pages"; pages: number[] }
  | { kind: "invalid" }
  | { kind: "beyond"; page: number }

/** Parses the shorthand a reader types — "1-3, 5, 8-10" — into the one-based
    page numbers it names against a document of `pageCount` pages. Blank input
    means every page; both comma scripts are accepted for the Chinese keyboard. */
export function parsePageRange(
  input: string,
  pageCount: number,
  padding: readonly PaddingSheet[] = NO_PADDING,
): PageSelection {
  const text = input.trim()
  if (!text) {
    return { kind: "all" }
  }

  const pages: number[] = []
  const sheetCount = pageCount + padding.length
  let beyond: number | undefined
  for (const token of text.split(/[,，]/)) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(token.trim())
    if (!match) {
      return { kind: "invalid" }
    }
    const start = Number(match[1])
    const end = Number(match[2] ?? match[1])
    if (start > end) {
      return { kind: "invalid" }
    }
    // Reject before expanding: an out-of-bounds range can span billions of pages.
    if (start < 1 || end > sheetCount) {
      const page = start < 1 || start > sheetCount ? start : sheetCount + 1
      beyond = beyond === undefined ? page : Math.min(page, beyond)
      continue
    }

    // Only real pages can be exported. A blank alone names no image.
    const range = pagesInSheets(start, end, padding)
    if (!range) {
      return { kind: "invalid" }
    }
    for (let page = range[0]; page <= range[1]; page += 1) {
      pages.push(page)
    }
  }

  if (beyond !== undefined) {
    return { kind: "beyond", page: beyond }
  }
  return { kind: "pages", pages: [...new Set(pages)].sort((a, b) => a - b) }
}
