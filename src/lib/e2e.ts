/**
 * Tauri seals `__TAURI_INTERNALS__.invoke`, so the e2e seam must be the app's
 * own; the mode check is a compile-time constant, dead in every other build.
 */
import type { PdfExportOutcome, PrintOutcome } from "@/lib/pdf"
import type { PdfProgress } from "@/lib/progress"
import type { ArchiveExportRequest } from "@/lib/archiveExport"
import type { CompressedExportRequest } from "@/lib/compressExport"

export type E2eOverrides = {
  checkUpdates?: () => Promise<void>
  downloadUpdate?: () => Promise<void>
  installUpdate?: () => Promise<void>
  openUpdateReleases?: () => Promise<void>
  /** Stands in for `quit_app`, which would end the process the spec drives. */
  quitApp?: () => Promise<void>
  /** Stands in for `cancel_word_open`, so a spec's stand-in conversion can
      hear the Stop. */
  cancelWordOpen?: () => Promise<boolean>
  exportPdfArchive?: (
    args: ArchiveExportRequest & { documentId: number },
    onProgress: (progress: PdfProgress) => void,
  ) => Promise<string | null>
  exportCompressedPdf?: (
    args: CompressedExportRequest & { documentId: number },
    onProgress: (progress: PdfProgress) => void,
  ) => Promise<string | null>
  exportPdf?: (
    args: {
      documentId: number
      filterLabel: string
      suggestedName: string
    },
    onStart?: (targetName: string) => void,
  ) => Promise<PdfExportOutcome | null>
  /** Stands in for `print_pdf`, so a spec can assert print wiring without
      opening a blocking OS print dialog on a headless lane. */
  printPdf?: (args: {
    currentPage: number
    documentId: number
    jobTitle: string
  }) => Promise<PrintOutcome>
  /** Stands in for `save_pdf`, so a spec can simulate slow writes to test slow-save UI and exit guards. */
  savePdf?: (args: { documentId: number }) => Promise<void>
  pickPdfPath?: () => Promise<string | null>
  /** Stands in for `open_pdf_from_path`, so a spec can hand the backend bytes
      with no path at all — the state the save key's disabled case needs. */
  openPdfFromPath?: (path: string) => Promise<unknown>
  /** Stands in for `open_converted_from_path`, so a spec can answer an image
      or Word open without a real conversion behind it. */
  openConvertedFromPath?: (path: string) => Promise<unknown>
  /** Stand in for the tab-move commands, so a spec can answer a tear-off or a
      cross-window drop without a second window on the single lane it drives. */
  moveDocument?: (args: {
    documentId: number
    destLabel: string
    tab: unknown
  }) => Promise<void>
  moveDocumentNewWindow?: (args: {
    at: { x: number; y: number } | null
    documentId: number
    tab: unknown
  }) => Promise<void>
  pickPdfPaths?: () => Promise<string[]>
}

/** Compile-time constant; every `if (isE2eBuild)` body is dead code outside
    the `e2e` Vite mode. */
export const isE2eBuild = import.meta.env.MODE === "e2e"

export function e2eOverride<Name extends keyof E2eOverrides>(
  name: Name,
): E2eOverrides[Name] | undefined {
  if (!isE2eBuild) {
    return undefined
  }

  return (window as Window & { __tfolioE2E?: E2eOverrides }).__tfolioE2E?.[
    name
  ]
}
