import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { invoke } from "@tauri-apps/api/core"
import { useTranslation } from "react-i18next"

import { AppMenu, type AppMenuActions } from "@/components/AppMenu"
import { AppSidebar, SidebarPanelSwitch } from "@/components/AppSidebar"
import { BookmarkList } from "@/components/BookmarkList"
import { A4ExportDialog } from "@/components/A4ExportDialog"
import { CompressExportDialog } from "@/components/CompressExportDialog"
import { ImageExportDialog } from "@/components/ImageExportDialog"
import { SplitPdfDialog } from "@/components/SplitPdfDialog"
import { PdfSearch } from "@/components/PdfSearch"
import { PdfViewerLayout } from "@/components/PdfViewerLayout"
import { SessionDialogs } from "@/components/SessionDialogs"
import { SessionHeader } from "@/components/SessionHeader"
import { OverlayScrollbars } from "@/components/OverlayScrollbars"
import { FileSectionsTree, type FileSectionsTreeHandle } from "@/components/FileSectionsTree"
import {
  NO_PADDING,
  pageAtSheet,
  samePadding,
  samePaddingWithNumbers,
  sheetNumber,
  sheetSpreads,
  sheetsOf,
  spreadPagesOf,
  spreadTurnTarget,
  type PaddingSheet,
} from "@/lib/padding"
import type { PageMenuActions } from "@/components/PageContextMenu"
import { PageThumbnails, type PageThumbnailsHandle } from "@/components/PageThumbnails"
import { AddFilesButton } from "@/components/SidebarPanelTools"
import { TextNoteEditor } from "@/components/TextNoteEditor"
import { ViewerControls } from "@/components/ViewerControls"
import { ViewerMenu } from "@/components/ViewerMenu"
import { ZoomIndicator } from "@/components/ZoomIndicator"
import type { AnnotationTool } from "@/components/AnnotationToolbar"
import { useAnnotations, type SignedChange } from "@/hooks/useAnnotations"
import { createCurrentPage } from "@/hooks/useCurrentPage"
import { useCurrentPageTracker } from "@/hooks/useCurrentPageTracker"
import { useDocumentNotices, type NoticeChannel } from "@/hooks/useNotices"
import { usePageCarryContext } from "@/hooks/usePageCarry"
import { usePageClipboard } from "@/hooks/usePageClipboard"
import type { AskSignatures } from "@/hooks/useSignaturePrompt"
import { useThumbnailSelection } from "@/hooks/useThumbnailSelection"
import { useDocumentSearch } from "@/hooks/useDocumentSearch"
import { useEraserTool } from "@/hooks/useEraserTool"
import { useGridSize } from "@/hooks/useGridSize"
import { useHighlightTool } from "@/hooks/useHighlightTool"
import { useSelectionPageText } from "@/hooks/useSelectionPageText"
import { useTextDragSelection } from "@/hooks/useTextDragSelection"
import { usePageNumbers } from "@/hooks/usePageNumbers"
import { useRecentView } from "@/hooks/useRecentView"
import { useRectTool } from "@/hooks/useRectTool"
import { useSidebar, useSidebarSized } from "@/hooks/useSidebar"
import {
  PageGridDropContext,
  SidebarDropContext,
  type SidebarFileDropLanding,
} from "@/hooks/useSidebarDrop"
import { useTextNoteTool } from "@/hooks/useTextNoteTool"
import { useTextSelectAll } from "@/hooks/useTextSelectAll"
import { ThumbnailCellContext } from "@/hooks/useThumbnailCell"
import { useThumbnailPageOps } from "@/hooks/useThumbnailPageOps"
import { useViewerViewport } from "@/hooks/useViewerViewport"
import { useWatermark } from "@/hooks/useWatermark"
import { useZoom } from "@/hooks/useZoom"
import {
  defaultHighlightColor,
  defaultRectStyle,
  defaultTextNoteStyle,
  HIGHLIGHT_OPACITY,
  isNoteFontManaged,
  isNoteFontMissing,
  readStoredHighlightColor,
  readStoredRectStyle,
  readStoredTextNoteStyle,
  storeHighlightColor,
  storeRectStyle,
  storeTextNoteStyle,
} from "@/lib/annotationStyles"
import { rotateFraction, unrotateFraction } from "@/lib/annotationGeometry"
import {
  followPage,
  movesPages,
  type AnnotationCommand,
  type HexColor,
  type PageChange,
  type RenderEpochs,
  type RectStyle,
  type TextNoteStyle,
} from "@/lib/annotations"
import { readAdminPolicy } from "@/lib/adminPolicy"
import type { AskBatchLimit } from "@/lib/batchLimits"
import { copyWhenRead } from "@/lib/clipboard"
import { hasLayerOverWorkspace } from "@/lib/contextMenu"
import { panelElementId, tabElementId } from "@/lib/documentTabs"
import { documentPlainText } from "@/lib/documentText"
import type { CarriedPages } from "@/lib/pageCarry"
import { forgetDocumentText } from "@/lib/pageText"
import { transientDocumentRefusals, workspaceOwner } from "@/lib/notices"
import {
  foldsAfterBookmarkDelete,
  foldsAfterBookmarkInsert,
  NO_FOLDS,
  sectionOutlineKey,
  type OutlineFolds,
} from "@/lib/outlineFolds"
import { storedSignatureHandling } from "@/lib/signatureHandling"
import { e2eOverride } from "@/lib/e2e"
import { createSingleFlightGate } from "@/lib/fileDialogGate"
import { historyAction } from "@/lib/historyAction"
import type { DocumentMenuState } from "@/lib/nativeMenu"
import { fileMoveOrder, foldedAway, isFileBoundary, nearestFileEdge } from "@/lib/pageSections"
import {
  answerSourceSignatures,
  endFilesProgress,
  joinProgress,
  readFileSources,
  releaseFileSources,
  storedFileOptions,
} from "@/lib/fileSources"
import { storeFilePreferences } from "@/lib/filePreferences"
import { wordConversionAvailable } from "@/lib/wordConversion"
import {
  formatPageRanges,
  type PageClipboard,
} from "@/lib/pageClipboard"
import {
  exportFailureNotice,
  fileNameFromPath,
  JUMP_ARRIVAL_MS,
  type FileOptions,
  type PdfDocumentInfo,
  type PdfExportOutcome,
  type PdfSignatures,
  type PdfStructureUpdate,
  type PrintOutcome,
  type SignatureDecision,
} from "@/lib/pdf"
import { turnView } from "@/lib/pageRotation"
import { ParkedPreviews } from "@/lib/parkedPreviews"
import { isMacOS } from "@/lib/platform"
import type {
  MovedSessionSnapshot,
  MovedTabSeed,
} from "@/lib/tabMove"
import type { PdfOwnedLayer, PdfProgress } from "@/lib/progress"
import { type RecentPdfView } from "@/lib/recentFiles"
import type { ZoomShortcut } from "@/lib/shortcuts"
import {
  followPages,
  forgetStashes,
  initialThumbnailIdentity,
} from "@/lib/thumbnailIdentity"
import {
  defaultViewMode,
  effectiveViewMode,
  hasBookSpread,
  pageTurnTarget,
  readStoredViewMode,
  storeViewMode,
  type ViewMode,
} from "@/lib/viewMode"
import { isNoteWorthKeeping } from "@/lib/textNoteDraft"
import {
  pageOrSpread,
  seekPageTop,
  viewerColumnAxis,
  viewerReadingBounds,
  viewerSizeCommitted,
} from "@/lib/viewerViewport"
import {
  anchorCorrection,
  anchorOnPage,
  editAnchor,
  editAnchorCorrection,
  planStructureScroll,
  type StructureScrollPlan,
} from "@/lib/viewportAnchor"
import { CONTENT_PADDING_X, CONTENT_PADDING_Y } from "@/lib/zoom"

export type DocumentSessionHandle = {
  addFilesFromPicker: () => void
  /** Another tab's pages let go on this one's tab: copies at the end, or null
      where the document cannot take them now. Settles on whether they landed. */
  appendCarriedPages: (carried: CarriedPages) => Promise<boolean> | null
  /** Whether `appendCarriedPages` would take pages now. */
  canTakePagesNow: () => boolean
  /** Lets go of the edit it held: the note's text lives nowhere else by then. */
  dismissNoteFont: () => void
  /** The reader's word on intact signatures before a change, or a new file of
      these pages, breaks them; `true` where none is owed. */
  ensureSignatures: (change: SignedChange) => true | Promise<boolean>
  fetchNoteFont: () => void
  /** Edits and a typed note, which a save would keep; `hasUnsavedWorkNow`
      also counts work still running, which no save can. */
  hasUnsavedChangesNow: () => boolean
  hasUnsavedWorkNow: () => boolean
  /** Whether a save or edit operation is currently running on this document. */
  isBusyNow: () => boolean
  /** Whether a save could only write a copy, never the document's own file. */
  isCopyOnlyNow: () => boolean
  /** Whether a write to disk is currently in flight for this document. */
  isSavingNow: () => boolean
  openCompress: () => void
  openExportImages: () => void
  openFitA4: () => void
  openPageNumbers: () => void
  openSearch: () => void
  openSplit: () => void
  openWatermark: () => void
  print: () => void
  /** Whether the page grid lies over the reading view, which a tab put in
      this one's place keeps showing. */
  gridShownNow: () => boolean
  /** Turns the view, never the file, as the status bar's button does. */
  rotateView: () => void
  setViewMode: (mode: ViewMode) => void
  showGrid: () => void
  toggleTool: (tool: Exclude<AnnotationTool, null>) => void
  zoomFit: (preset: "fit-width" | "fit-page") => void
  rememberViewNow: () => Promise<void>
  /** Everything only this session knows about the tab it shows, for a move to
      another window — or why the move must wait, and null where there is no
      document behind the tab. */
  snapshotForMove: () => MovedSessionSnapshot | null
  /** Refuses wherever the toolbar's button is greyed out, so no key can write
      what it will not. */
  save: () => void
  saveAs: () => void
  /** The save key: Save As where there is no file, a notice where the
      document is export-only. `save` is what Save all runs, silently. */
  saveFromKey: () => void
  /** The close prompt's Save; resolves true when the close may go ahead. */
  saveForClose: () => Promise<boolean>
  /** The Stop on a layer undo or redo's notice. */
  stopLayerWork: () => void
  /** Files added as files of their own where they were let go, a point on
      screen over the sidebar's pages or the outline's files, or at the end. */
  /** Let go at `point` (CSS pixels), among the grid's pages (`onGrid`) or
      the sidebar's list, else at the end. */
  addFiles: (paths: string[], point?: { x: number; y: number }, onGrid?: boolean) => void
  redo: () => void
  selectAll: () => void
  undo: () => void
  zoom: (action: ZoomShortcut) => void
}

type DocumentSessionProps = {
  active: boolean
  /** The window's one prompt over files past what one go takes. */
  askBatchLimit: AskBatchLimit
  /** The window's one signature prompt. */
  askSignatures: AskSignatures
  document: PdfDocumentInfo
  /** Another tab's word on its intact signatures before its pages come in. */
  ensureSourceSignatures: (documentId: number) => true | Promise<boolean>
  fileName: string
  /** Whether this app-created document has yet to be written to its first
      file. It remains unsaved even before the reader makes another edit. */
  initialSaveRequired?: boolean
  /** The page grid, kept by a tab put in the place of one that showed it; a
      document opened afresh shows its reading view. */
  initialGrid?: boolean
  /** A path-backed document's last reading view. */
  initialRecentView?: RecentPdfView
  /** Overrides the stored preference: a tab moved from another window keeps
      the view it was being read in. */
  initialViewMode?: ViewMode
  /** The workspace half of the header's menu, which every tab shares. */
  menu: AppMenuActions
  /** Where this session says what happened. Write-only, and bound to this
      document below, so a session cannot speak for another's tab. */
  notices: NoticeChannel
  /** A Save As wrote a document of several files to a file of its own: the
      tab now shows that file, as opening it again would. */
  onCombinedSaved: (documentId: number) => void
  onDirtyChange: (documentId: number, dirty: boolean) => void
  /** Syncs the active session's state to the macOS menu bar. */
  onMenuStateChange?: (documentId: number, state: DocumentMenuState) => void
  /** An unsaved A4 copy opened in a new tab beside the document it was made
      from, so the reader can inspect it and save manually. */
  onOpenedA4: (documentId: number, document: PdfDocumentInfo, name: string) => void
  /** Whether this document may now be written back over its own file. Only the
      session can say: the workspace cannot see what makes it export-only. */
  onSavableChange: (documentId: number, canSave: boolean) => void
  onSavingChange: (documentId: number, saving: boolean) => void
  /** An export that gave a document its first file: the tab now stands for
      that file, not for the bytes it opened from. */
  onSourceChange: (
    documentId: number,
    path: string,
    signatures: PdfDocumentInfo["signatures"],
  ) => void
  recentPath?: string
  saveAsDefaultName?: string
  /** A tab that arrived from another window, replayed here: the state the
      strip could not carry, read once at the first mount. */
  movedSeed?: MovedTabSeed
}

const NO_FILES: ReadonlySet<number> = new Set()
const SLOW_SAVE_NOTICE_MS = 400
// A scroll this recent means the view is still moving: a smooth scroll fires
// one each frame, and the edit's own work may hold a few back.
const GLIDING_MS = 100

function closePdf(documentId: number) {
  void invoke("close_pdf", { documentId }).catch(() => undefined)
}

export const DocumentSession = forwardRef<DocumentSessionHandle, DocumentSessionProps>(
  function DocumentSession(
    {
      active,
      askBatchLimit,
      askSignatures,
      document: openedDocument,
      ensureSourceSignatures,
      fileName,
      initialGrid = false,
      initialRecentView,
      initialSaveRequired = false,
      initialViewMode,
      menu,
      notices,
      onCombinedSaved,
      onDirtyChange,
      onMenuStateChange,
      onOpenedA4,
      onSavableChange,
      onSavingChange,
      onSourceChange,
      recentPath,
      saveAsDefaultName,
      movedSeed,
    },
    ref,
  ) {
    const { t } = useTranslation()
    const macOS = isMacOS()
    const activeRef = useRef(active)
    activeRef.current = active
    const fileNameRef = useRef(fileName)
    fileNameRef.current = fileName
    const slowSaveTimerRef = useRef<number | null>(null)
    const slowSaveShownRef = useRef(false)
    const [slowSaveShown, setSlowSaveShown] = useState(false)
    const saveTargetNameRef = useRef<string | undefined>(undefined)
    const combinedReopeningRef = useRef(false)
    const [pdfDocument, setPdfDocument] = useState<PdfDocumentInfo>(openedDocument)
    const [saveRequired, setSaveRequired] = useState(initialSaveRequired)
    const saveRequiredRef = useRef(initialSaveRequired)
    // A Save As on the way out: the tab is about to close, so a combined
    // document is not reopened as the file it wrote.
    const savingForCloseRef = useRef(false)
    // Thumbnail canvases follow their pages through every structure edit and its
    // undo: a preview keeps its pixels, and the column shows where it went.
    // Written outside any updater, which StrictMode runs twice, as the previews
    // a page taken out leaves behind are told before the render.
    const [initialIdentity] = useState(() =>
      initialThumbnailIdentity(openedDocument.numPages),
    )
    const thumbnailIdentityRef = useRef(initialIdentity)
    const [thumbnailKeys, setThumbnailKeys] = useState(initialIdentity.keys)
    const [parkedPreviews] = useState(() => new ParkedPreviews())
    // Only the latest structure edit's pages keep their previews: an undo right
    // after it is what brings pages back, and an older one renders them afresh.
    const previewStashRef = useRef<number | undefined>(undefined)
    // A copy of a page carrying a watermark or page numbers leaves the document
    // export-only, like those layers. The backend says so at the open and with
    // every structure update, so no replay.
    const hasMergedPages = pdfDocument.hasMergedPages
    // Another file's pages were added: the reader chose that the file then
    // stays as it was, and the combined pages go to a new one.
    const hasForeignPages = pdfDocument.hasForeignPages
    // Bound to a file whose signatures are intact: any save would break them.
    const signedOriginal = pdfDocument.signatures.intact
    const [currentPage] = useState(() =>
      createCurrentPage(
        Math.min(
          Math.max(initialRecentView?.position.pageNumber ?? 1, 1),
          Math.max(openedDocument.numPages, 1),
        ),
      ),
    )
    const [viewRotation, setViewRotation] = useState(
      () => movedSeed?.viewRotation ?? 0,
    )
    const [imageExportOpen, setImageExportOpen] = useState(false)
    const [splitOpen, setSplitOpen] = useState(false)
    const [compressOpen, setCompressOpen] = useState(false)
    const [a4Open, setA4Open] = useState(false)
    // The one notice this session holds rather than raises: it stands until the
    // reader answers it, and the held edit below is what the answer is for.
    const [noteFontOffer, setNoteFontOffer] = useState<
      "noteFontFailed" | "noteFontMissing" | null
    >(null)
    /**
     * The edit that failed for want of a face, kept so accepting the download can
     * re-run it: a note's text lives nowhere else by then.
     */
    const [unfontedEdit, setUnfontedEdit] = useState<AnnotationCommand | null>(
      null,
    )
    const unfontedEditRef = useRef<AnnotationCommand | null>(null)
    // In-flight missing-font policy reads for the active offer, so Print waits
    // until we know whether the failed note is held for recovery.
    const pendingNoteFontChecksRef = useRef(new Set<number>())
    const noteFontCheckSeqRef = useRef(0)
    const updateUnfontedEdit = useCallback((edit: AnnotationCommand | null) => {
      unfontedEditRef.current = edit
      setUnfontedEdit(edit)
    }, [])
    const [fetchingNoteFont, setFetchingNoteFont] = useState(false)
    const [preferredViewMode, setPreferredViewMode] = useState<ViewMode>(
      () =>
        initialViewMode ??
        initialRecentView?.viewMode ??
        readStoredViewMode() ??
        defaultViewMode,
    )
    // Tracking and persistence wait until the saved point is back: the first,
    // temporary layout would otherwise replace the position being restored.
    const [restoringRecentView, setRestoringRecentView] = useState(
      initialRecentView !== undefined,
    )
    const [activeTool, setActiveTool] = useState<AnnotationTool>(null)
    const [highlightColor, setHighlightColor] = useState<HexColor>(
      () => readStoredHighlightColor() ?? defaultHighlightColor,
    )
    const [rectStyle, setRectStyle] = useState<RectStyle>(
      () => readStoredRectStyle() ?? defaultRectStyle,
    )
    const [textNoteStyle, setTextNoteStyle] = useState<TextNoteStyle>(
      () => readStoredTextNoteStyle() ?? defaultTextNoteStyle,
    )
    const viewerRef = useRef<HTMLElement>(null)
    const recentPageRef = useRef<HTMLElement | null>(null)
    const documentRef = useRef<PdfDocumentInfo | null>(openedDocument)
    const initialRecentPositionRef = useRef(
      initialRecentView
        ? {
            ...initialRecentView.position,
            pageNumber: Math.min(
              initialRecentView.position.pageNumber,
              Math.max(openedDocument.numPages, 1),
            ),
          }
        : null,
    )
    const [printing, setPrinting] = useState(false)
    const printingRef = useRef(false)
    const mountedRef = useRef(false)
    // Which offer a fetch in flight belongs to. A download cannot be called
    // back, so what it returns to is checked against this instead.
    const noteFontOfferRef = useRef(0)
    const notice = useDocumentNotices(notices, openedDocument.id)
    // The offer and the edit it holds go together: once it is off the screen
    // there is no way back, and a kept edit would only be re-run by the next.
    const clearNoteFontOffer = useCallback(() => {
      noteFontOfferRef.current += 1
      pendingNoteFontChecksRef.current.clear()
      setNoteFontOffer(null)
      updateUnfontedEdit(null)
    }, [updateUnfontedEdit])
    // A refusal that outlived what it described would sit over every mark the
    // reader went on to make successfully. The font offer is not one: it holds
    // a note that exists nowhere else, and only the reader's answer ends it.
    const clearEditRefusals = useCallback(() => {
      notice.retract(transientDocumentRefusals)
    }, [notice])
    // Every rebuild tick raises its notice anew; the reader's Stop must stay
    // pressed through them rather than come back as a live button.
    const layerStoppingRef = useRef(false)

    const bookApplies = hasBookSpread(pdfDocument.numPages)
    const viewMode = effectiveViewMode(preferredViewMode, pdfDocument.numPages)
    const preferredViewModeRef = useRef(preferredViewMode)

    preferredViewModeRef.current = preferredViewMode
    // The blank pages a Save As will add, shown where it puts them.
    const padding = pdfDocument.padding ?? NO_PADDING
    // Where the page being read stood before an edit: blanks above it coming
    // or going, a turn reshaping it, pages inserted, taken out or moved around
    // it, any of which can also change a fit's scale or the column's width.
    // Left alone, the kept scroll offsets would show another page, or slide a
    // zoomed one off centre; the view holds it there instead.
    const editScrollPlanRef = useRef<StructureScrollPlan | null>(null)
    // When the view last moved: a jump still gliding as an edit lands finishes
    // on its page, where holding the line it passed would stop it short.
    const viewerScrolledAtRef = useRef(Number.NEGATIVE_INFINITY)

    useEffect(() => {
      const viewer = viewerRef.current

      if (!viewer) {
        return
      }

      const scrolled = () => {
        viewerScrolledAtRef.current = performance.now()
      }

      viewer.addEventListener("scroll", scrolled, { passive: true })

      return () => viewer.removeEventListener("scroll", scrolled)
    }, [])

    useLayoutEffect(() => {
      const plan = editScrollPlanRef.current
      const viewer = viewerRef.current

      editScrollPlanRef.current = null

      if (!plan || !viewer) {
        return
      }

      const land = (first: boolean) => {
        let moved = false

        if (plan.kind === "snap") {
          const page = viewer.querySelector<HTMLElement>(
            `[data-page-number="${plan.reading}"]`,
          )

          if (!page) {
            return moved
          }

          const target = pageOrSpread(page)
          const scrollMarginTop =
            Number.parseFloat(getComputedStyle(target).scrollMarginTop) || 0
          const deltaTop =
            target.getBoundingClientRect().top -
            scrollMarginTop -
            viewerReadingBounds(viewer).top

          // Unconditional assignment stops an in-flight smooth jump before it
          // settles past the moved target page.
          if (first || Math.abs(deltaTop) >= 0.5) {
            viewer.scrollTop = Math.round(viewer.scrollTop + deltaTop)
            moved = true
          }

          return moved
        }

        const page = viewer.querySelector<HTMLElement>(
          `[data-page-number="${plan.anchor.pageNumber}"]`,
        )

        if (page) {
          const correction = editAnchorCorrection(
            plan.anchor,
            page.getBoundingClientRect(),
            viewerColumnAxis(viewer),
          )

          // In whole pixels, none for under half of one: WebKit drops a scroll
          // offset's fraction, so each edit would carry the view a pixel further
          // the same way.
          if (Math.abs(correction.left) >= 0.5) {
            viewer.scrollLeft = Math.round(viewer.scrollLeft + correction.left)
            moved = true
          }

          if (Math.abs(correction.top) >= 0.5) {
            viewer.scrollTop = Math.round(viewer.scrollTop + correction.top)
            moved = true
          }
        }

        return moved
      }

      if (!land(true)) {
        return
      }

      // Chromium gives a smooth scroll the assignment cut short (a jump still
      // arriving, a wheel's glide) one more step on the next frame, past the
      // line held: land again after it.
      const frame = requestAnimationFrame(() => land(false))

      return () => cancelAnimationFrame(frame)
    }, [padding, pdfDocument.pages, viewRotation])

    // An edit replaces the outline wholesale. Deriving what is shown, rather
    // than switching the sidebar, lets the undo that restores bookmarks restore it.
    // A document of several files shows them, and their bookmarks, as a tree.
    const sections = pdfDocument.sections ?? []
    const severalFiles = sections.length > 1
    // Down to one added file, it shows that file's own bookmarks, which a Save
    // As writes, rather than those PDFium keeps for the document's own pages
    // even once none are left; the own pages alone save PDFium's.
    const outlineFile =
      sections.length === 1 && pdfDocument.hasForeignPages ? sections[0]! : undefined
    const outline = outlineFile ? outlineFile.outline : pdfDocument.outline
    const sidebar = useSidebar()
    const sizeColumn = useSidebarSized()
    const thumbnailsRef = useRef<PageThumbnailsHandle>(null)
    const filesTreeRef = useRef<FileSectionsTreeHandle>(null)
    // The page grid lies over the reading view, which stays laid out beneath
    // it, so leaving the grid finds the reader's place where it was.
    const [gridShown, setGridShown] = useState(() => movedSeed?.grid ?? initialGrid)
    const gridShownRef = useRef(gridShown)
    const gridLayerRef = useRef<HTMLDivElement>(null)
    const gridDrop = useContext(PageGridDropContext)
    const gridSize = useGridSize(gridLayerRef, active && gridShown)
    const gridSizeRef = useRef(gridSize)
    const gridCell = useMemo(
      () => ({ cell: gridSize.size, renderCell: gridSize.renderSize }),
      [gridSize.renderSize, gridSize.size],
    )

    gridShownRef.current = gridShown
    gridSizeRef.current = gridSize
    // Either panel shows for any document, whatever it holds: which one is
    // how the reader laid the window out. While the grid shows the pages, the
    // sidebar keeps to the outline, the reader's choice left standing.
    const sidebarPanel = gridShown ? "bookmarks" : sidebar.panel
    // The files whose pages the sidebar folds away under their names: the
    // tab's own, kept while the sidebar shows something else.
    const [foldedFiles, setFoldedFiles] = useState<ReadonlySet<number>>(NO_FILES)
    // And what the outline folds, kept the same way.
    const [outlineFolds, setOutlineFolds] = useState<OutlineFolds>(NO_FOLDS)

    const scrollToPage = useCallback(
      (pageNumber: number, behavior: ScrollBehavior = "smooth") => {
        currentPage.goTo(pageNumber)
        seekPageTop(viewerRef.current, pageNumber, behavior)
      },
      [currentPage],
    )

    const viewport = useViewerViewport({
      active,
      currentPage,
      restoringRecentView,
      viewMode,
      viewerRef,
    })
    const {
      clientBoxRef,
      committedSizeRef,
      hasPendingScroll,
      queueViewModeScroll,
      syncHorizontal,
      viewerHeight,
      viewerWidth,
    } = viewport

    const zoom = useZoom({
      contentHeight: Math.max(0, viewerHeight - CONTENT_PADDING_Y),
      contentWidth: Math.max(0, viewerWidth - CONTENT_PADDING_X),
      currentPage,
      disabled: !active || gridShown,
      initialZoom: initialRecentView
        ? {
            ...initialRecentView.zoom,
            fitPage: Math.min(
              initialRecentView.zoom.fitPage,
              Math.max(openedDocument.numPages, 1),
            ),
          }
        : undefined,
      padding,
      pages: pdfDocument.pages,
      viewMode,
      viewRotation,
      viewerRef,
    })
    // The previews are where pages are chosen while they show, across the grid
    // or down the sidebar; hiding them lets go of what was chosen.
    const thumbnailsShown =
      gridShown || (sidebar.mode !== "hidden" && sidebarPanel === "thumbnails")
    // The clipboard and select-all keys are the pages' while the grid shows,
    // or while focus is in the sidebar's column: elsewhere they are the
    // text's, as they always were.
    const [thumbnailsFocused, setThumbnailsFocused] = useState(false)
    const pageKeys = gridShown || thumbnailsFocused
    const thumbnailSelection = useThumbnailSelection({
      active: active && thumbnailsShown,
      currentPage,
      numPages: pdfDocument.numPages,
    })
    const clearThumbnailSelection = thumbnailSelection.clear
    const deselectPages = thumbnailSelection.deselect
    const selectPageGroup = thumbnailSelection.selectGroup
    // A page an edit has just put in the document, for the sidebar's pages to
    // bring into view where it landed.
    const [reveal, setReveal] = useState<{ pageNumber: number; serial: number } | null>(null)
    // Read as an edit lands, which is ahead of the render that shows it.
    const pagesShownRef = useRef({ foldedFiles, thumbnailsShown })

    pagesShownRef.current = { foldedFiles, thumbnailsShown }

    // Pages a paste or an add has just put in: chosen, as what the reader
    // acts on next, and shown where they landed, which may be out of sight.
    // Only where pages are chosen at all, in the sidebar's previews, and not
    // those landed in a file folded to its name: none is acted on unseen.
    const showLanded = useCallback(
      (landed: number[]) => {
        const first = landed[0]
        const current = documentRef.current
        const shown = pagesShownRef.current

        if (first === undefined || !current || !shown.thumbnailsShown) {
          return
        }

        const byFile = (current.sections?.length ?? 0) > 1
        const seen = landed.filter(
          (pageNumber) => !foldedAway(current.pages, pageNumber, shown.foldedFiles, byFile),
        )

        if (seen.length > 0) {
          selectPageGroup(seen, { range: false, toggle: false })
        }

        setReveal((last) => ({ pageNumber: first, serial: (last?.serial ?? 0) + 1 }))
      },
      [selectPageGroup],
    )
    const foldFiles = useCallback(
      (sectionIds: readonly number[], folded: boolean) => {
        setFoldedFiles((current) => {
          const next = new Set(current)

          for (const sectionId of sectionIds) {
            if (folded) {
              next.add(sectionId)
            } else {
              next.delete(sectionId)
            }
          }

          return next
        })

        // A page chosen and then folded away would be deleted or cut with
        // nothing on screen to say so: folding a file lets go of its pages.
        if (folded) {
          const files = new Set(sectionIds)

          deselectPages(
            (documentRef.current?.pages ?? []).flatMap((page, index) =>
              page.section !== undefined && files.has(page.section) ? [index + 1] : [],
            ),
          )
        }
      },
      [deselectPages],
    )
    // The paste's own work needs the history below, which is set up after this;
    // the hook only ever calls it from a keypress, by which time it is here.
    const pasteAfterRef = useRef<(after: number) => void>(() => {})
    // So does taking out a cut another document pasted.
    const movedAwayRef = useRef<(pages: number[], copied: Promise<boolean>) => boolean>(
      () => false,
    )
    // None chosen, a paste lands after the page being read — but not one
    // folded away under its file's name.
    const pasteAfterReading = () => {
      const pageNumber = currentPage.get()

      return foldedAway(
        pdfDocument.pages,
        pageNumber,
        foldedFiles,
        severalFiles,
      )
        ? null
        : pageNumber
    }

    const pageClipboard = usePageClipboard({
      active: active && thumbnailsShown && pageKeys,
      documentId: pdfDocument.id,
      documentName: fileName,
      // New each render: the hook reads the latest as a key asks.
      pasteAfterPage: pasteAfterReading,
      // Asked only as another document reads these pages by number, by which
      // time the history below is set up. A flatten under way moves no page,
      // but lands as a change to them.
      isIdle: () => !annotations.isStructureBusyNow() && flattenGateRef.current === null,
      onCutCancelled: useCallback(() => notice.retract(["pagesCut"]), [notice]),
      onMovedAway: useCallback(
        (pages: number[], copied: Promise<boolean>) => movedAwayRef.current(pages, copied),
        [],
      ),
      onPaste: useCallback((after: number) => pasteAfterRef.current(after), []),
      onTaken: useCallback(
        (taken: PageClipboard) =>
          notice.raise(taken.mode === "cut" ? "pagesCut" : "pagesCopied", {
            values: {
              count: taken.pages.length,
              pages: formatPageRanges(taken.pages.map((page) => sheetNumber(page, padding))),
            },
          }),
        [notice, padding],
      ),
      selectedPages: thumbnailSelection.selectedPages,
      shown: active && thumbnailsShown,
      tabShown: active,
    })
    const pageClipboardStructureChanged = pageClipboard.structureChanged
    const { clipboard } = pageClipboard
    // Only a cut marks its pages: a copy takes nothing away, so the
    // pages it named go on reading as the pages they are.
    const cutThumbnailPages = useMemo(
      () => new Set(clipboard?.mode === "cut" ? clipboard.pages : []),
      [clipboard],
    )
    // Fetched as the selection is made, not when the copy asks: the clipboard
    // write must land inside its keypress, and a long document's text is slow.
    // One read per text version: a repeated select-all reuses it, and a
    // selection let go stops a read still under way — unless a copy waits on it.
    const plainTextRead = useRef<{
      controller: AbortController
      copying: boolean
      done: boolean
      epochs: RenderEpochs | null
      numPages: number
      text: Promise<string>
    } | null>(null)
    // Written once the annotations below exist; read when a select-all asks.
    const textEpochsRef = useRef<RenderEpochs | null>(null)
    const readDocumentText = useCallback(() => {
      const textEpochs = textEpochsRef.current
      const last = plainTextRead.current

      if (
        last &&
        last.epochs === textEpochs &&
        last.numPages === pdfDocument.numPages &&
        (last.done || !last.controller.signal.aborted)
      ) {
        return last
      }

      // A copy already asked for the older text: it still gets it.
      if (last && !last.copying) {
        last.controller.abort()
      }

      const controller = new AbortController()
      const read = {
        controller,
        copying: false,
        done: false,
        epochs: textEpochs,
        numPages: pdfDocument.numPages,
        text: documentPlainText(
          pdfDocument.id,
          pdfDocument.numPages,
          controller.signal,
        ),
      }

      read.text.then(
        () => {
          read.done = true
        },
        () => undefined,
      )
      plainTextRead.current = read

      return read
    }, [pdfDocument.id, pdfDocument.numPages])
    const copyDocumentText = useCallback(() => {
      const read = readDocumentText()

      read.copying = true
      copyWhenRead(read.text)
    }, [readDocumentText])
    // The page views' half of a select-all; the previews' half is the page
    // selection above, and focus decides which of the two answers.
    const textSelectAll = useTextSelectAll({
      active: active && !pageKeys,
      onCopy: copyDocumentText,
    })
    const selectAllPages = thumbnailSelection.selectAll
    const selectAllText = textSelectAll.selectAll
    // Where the workspace's select-all shortcut lands: the sidebar's previews
    // hold pages, and the page views hold the text laid over them.
    const selectAll = useCallback(() => {
      if (pageKeys && thumbnailsShown) {
        selectAllPages()
      } else {
        selectAllText()
      }
    }, [pageKeys, selectAllPages, selectAllText, thumbnailsShown])
    // One prompt per document: a second asker waits for the first's answer,
    // which the backend records and reports back as the document's own.
    const askSignaturesRef = useRef(askSignatures)
    const decisionGateRef = useRef<Promise<SignatureDecision | null> | null>(null)
    const flattenGateRef = useRef<Promise<boolean> | null>(null)
    const flattenRef = useRef<(pageCount: number) => Promise<boolean>>(() =>
      Promise.resolve(false),
    )
    // A remembered flatten is announced once it worked; after a failed one the
    // reader is asked, as its notice offers keeping the fields instead.
    const announceFlattenRef = useRef(false)
    const askAfterFailedFlattenRef = useRef(false)

    useLayoutEffect(() => {
      askSignaturesRef.current = askSignatures
    }, [askSignatures])

    const decideSignatures = useCallback(
      async (change: SignedChange) => {
        const current = documentRef.current

        if (!current) {
          return null
        }

        const remembered = askAfterFailedFlattenRef.current
          ? "ask"
          : storedSignatureHandling()
        askAfterFailedFlattenRef.current = false
        const answer =
          remembered === "ask"
            ? ((
                await askSignaturesRef.current({
                  context: change,
                  count: current.signatures.count,
                  name: fileName,
                })
              )?.decision ?? null)
            : remembered

        if (!answer) {
          return null
        }

        try {
          const signatures = await invoke<PdfSignatures>("decide_pdf_signatures", {
            decision: answer,
            documentId: current.id,
          })
          const latest = documentRef.current

          if (latest?.id === current.id) {
            const next = { ...latest, signatures }

            documentRef.current = next
            setPdfDocument(next)
          }

          // Said of what the backend holds, which is what the change will do.
          if (remembered !== "ask" && signatures.decision === "keep") {
            notice.raise("signaturesKeptAsSet")
          } else if (remembered !== "ask" && signatures.decision === "flatten") {
            // A new file flattens its own copy, out of this document's sight.
            if (change === "export") {
              notice.raise("signaturesFlattenedAsSet")
            } else {
              announceFlattenRef.current = true
            }
          }

          return signatures.decision
        } catch {
          notice.raise(change === "export" ? "exportFailed" : "annotateFailed")
          return null
        }
      },
      [fileName, notice],
    )

    // A flatten answer draws the signatures in before the first edit; a new
    // file of the pages flattens its own copy, leaving this document as it is.
    const settleSignatures = useCallback(
      (change: SignedChange, decision: SignatureDecision): true | Promise<boolean> => {
        if (change === "export" || decision === "keep") {
          return true
        }

        flattenGateRef.current ??= flattenRef
          .current(documentRef.current?.numPages ?? 0)
          .then((flattened) => {
            const current = documentRef.current
            const announce = announceFlattenRef.current

            announceFlattenRef.current = false

            if (flattened && announce) {
              notice.raise("signaturesFlattenedAsSet")
            }

            // Asked again next time, where keeping the fields still works.
            if (!flattened && current) {
              askAfterFailedFlattenRef.current = true
              const next = {
                ...current,
                signatures: { ...current.signatures, decision: null },
              }

              documentRef.current = next
              setPdfDocument(next)
              notice.raise("signaturesFlattenFailed")
            }

            return flattened
          })
          .finally(() => {
            flattenGateRef.current = null
          })

        return flattenGateRef.current
      },
      [notice],
    )

    const ensureSignatures = useCallback(
      (change: SignedChange): true | Promise<boolean> => {
        const signatures = documentRef.current?.signatures

        if (!signatures?.intact || signatures.flattened) {
          return true
        }

        if (signatures.decision !== null) {
          return settleSignatures(change, signatures.decision)
        }

        decisionGateRef.current ??= decideSignatures(change).finally(() => {
          decisionGateRef.current = null
        })

        return decisionGateRef.current.then((decision) =>
          decision === null ? false : settleSignatures(change, decision),
        )
      },
      [decideSignatures, settleSignatures],
    )

    const annotations = useAnnotations({
      beforeCopyFrom: ensureSourceSignatures,
      beforeSignedChange: ensureSignatures,
      documentId: pdfDocument.id,
      getPageCount: useCallback(
        () => documentRef.current?.numPages ?? openedDocument.numPages,
        [openedDocument.numPages],
      ),
      isSheetLayoutCurrent: useCallback(() => {
        const live = documentRef.current

        return (
          live?.id === pdfDocument.id &&
          live.numPages === pdfDocument.numPages &&
          samePadding(live.padding ?? NO_PADDING, padding)
        )
      }, [padding, pdfDocument.id, pdfDocument.numPages]),
      initial: movedSeed && { history: movedSeed.history, marks: movedSeed.marks },
      onAnnotateError: useCallback(
        (error?: unknown, command?: AnnotationCommand) => {
          // The one refusal with a way out: nothing installed can draw this text,
          // and the reader can fetch something that will.
          if (isNoteFontMissing(error)) {
            // No offer to fetch what the administrator has turned off. A
            // structure edit while the policy is read has let the note go.
            const offer = noteFontOfferRef.current
            const check = ++noteFontCheckSeqRef.current
            pendingNoteFontChecksRef.current.add(check)
            void readAdminPolicy()
              .then((policy) => {
                pendingNoteFontChecksRef.current.delete(check)
                if (offer !== noteFontOfferRef.current) {
                  return
                }

                if (policy.disableDownloads) {
                  notice.raise("noteFontBlocked")
                } else {
                  updateUnfontedEdit(command ?? null)
                  setNoteFontOffer("noteFontMissing")
                }
              })
              .catch(() => {
                pendingNoteFontChecksRef.current.delete(check)
              })
            return
          }

          notice.raise("annotateFailed")
        },
        [notice, updateUnfontedEdit],
      ),
      onExportError: useCallback(
        (error: unknown) => {
          if (mountedRef.current) {
            notice.raise(exportFailureNotice(error))
          }
        },
        [notice],
      ),
      // Save As moves the document to its destination, the tab's name and the
      // save key with it — for a byte-opened document, the file it never had.
      onExported: useCallback(
        (documentId: number, outcome: PdfExportOutcome) => {
          if (!outcome.savedToSource) {
            return
          }

          const current = documentRef.current

          if (!current || current.id !== documentId || current.path === outcome.path) {
            return
          }

          const next = { ...current, path: outcome.path, signatures: outcome.signatures }
          saveRequiredRef.current = false
          setSaveRequired(false)
          documentRef.current = next
          setPdfDocument(next)
          onSourceChange(documentId, outcome.path, next.signatures)

          if (current.hasForeignPages && !savingForCloseRef.current) {
            combinedReopeningRef.current = true
            onCombinedSaved(documentId)
          }
        },
        [onCombinedSaved, onSourceChange],
      ),
      onSaveStart: useCallback(
        (targetName?: string) => {
          if (slowSaveTimerRef.current !== null) {
            window.clearTimeout(slowSaveTimerRef.current)
          }

          slowSaveShownRef.current = false
          setSlowSaveShown(false)
          combinedReopeningRef.current = false
          saveTargetNameRef.current = targetName
          slowSaveTimerRef.current = window.setTimeout(() => {
            slowSaveTimerRef.current = null
            slowSaveShownRef.current = true
            setSlowSaveShown(true)
            notice.raise("saving", {
              values: { name: saveTargetNameRef.current || fileNameRef.current },
            })
          }, SLOW_SAVE_NOTICE_MS)
        },
        [notice],
      ),
      onSaveEnd: useCallback(
        (outcome: "saved" | "failed" | "cancelled", targetName?: string) => {
          if (slowSaveTimerRef.current !== null) {
            window.clearTimeout(slowSaveTimerRef.current)
            slowSaveTimerRef.current = null
          }

          const wasSlow = slowSaveShownRef.current
          const resolvedName =
            targetName || saveTargetNameRef.current || fileNameRef.current
          slowSaveShownRef.current = false
          setSlowSaveShown(false)
          saveTargetNameRef.current = undefined

          if (!wasSlow || !mountedRef.current) {
            return
          }

          if (
            outcome === "saved" &&
            !combinedReopeningRef.current &&
            !savingForCloseRef.current
          ) {
            notice.raise("saved", { values: { name: resolvedName } })
          } else {
            notice.retract(["saving"])
          }
        },
        [notice],
      ),
      // A save the tab's close stopped fails after the tab, and its notices,
      // are gone: nothing is left to show the failure on.
      onSaveError: useCallback(() => {
        if (mountedRef.current) {
          notice.raise("saveFailed")
        }
      }, [notice]),
      onStashesDropped: useCallback(
        (stashIds: number[]) => {
          thumbnailIdentityRef.current = forgetStashes(
            thumbnailIdentityRef.current,
            stashIds,
          )

          if (
            previewStashRef.current !== undefined &&
            stashIds.includes(previewStashRef.current)
          ) {
            previewStashRef.current = undefined
            parkedPreviews.want([])
            parkedPreviews.prune()
          }
        },
        [parkedPreviews],
      ),
      // A structure command replaces the page list wholesale; where it moved the
      // pages, bring each position-derived state back into range.
      onStructureChange: useCallback(
        (
          documentId: number,
          update: PdfStructureUpdate,
          change?: PageChange,
        ) => {
          const current = documentRef.current

          if (!current || current.id !== documentId) {
            return
          }

          const movement = change?.movement
          const viewer = viewerRef.current
          const bounds = viewer ? viewerReadingBounds(viewer) : null
          const readingTop = bounds?.top ?? 0
          // Only a page on screen holds the reader's place: mid-seek, the
          // tracked page is pages off, and the scroll held to it would stop there.
          const pageAt = (pageNumber: number) => {
            const page = viewer?.querySelector<HTMLElement>(`[data-page-number="${pageNumber}"]`)
            const box = page?.getBoundingClientRect()

            return box && bounds && box.bottom > bounds.top && box.top < bounds.bottom
              ? page
              : undefined
          }
          // The page being read, or the one taking its place, by its number
          // after an edit that moved the pages.
          let reading: number | undefined

          if (movement === "inPlace") {
            const page = samePadding(current.padding ?? NO_PADDING, update.padding ?? NO_PADDING)
              ? // A turn: the page gone to stays where it stood, though the view
                // could not bring it to the top.
                pageAt(currentPage.get())
              : // The page under the viewer's top edge as laid out now: the page
                // tracked as current follows scrolling a moment behind.
                Array.from(
                  viewer?.querySelectorAll<HTMLElement>("[data-page-number]") ?? [],
                ).find((candidate) => candidate.getBoundingClientRect().bottom > readingTop)

            const anchor =
              page && viewer
                ? editAnchor(
                    Number(page.dataset.pageNumber),
                    page.getBoundingClientRect(),
                    readingTop,
                    viewerColumnAxis(viewer),
                  )
                : null

            editScrollPlanRef.current = anchor
              ? { anchor, kind: "anchor", reading: currentPage.get() }
              : null
          } else if (movement) {
            if (activeRef.current && viewer && bounds) {
              const visiblePageRect = (pageNumber: number) =>
                pageAt(pageNumber)?.getBoundingClientRect() ?? null
              const firstVisibleElement = Array.from(
                viewer.querySelectorAll<HTMLElement>("[data-page-number]"),
              ).find((candidate) => {
                const box = candidate.getBoundingClientRect()
                return box.bottom > bounds.top && box.top < bounds.bottom
              })
              const firstVisiblePage = firstVisibleElement
                ? Number(firstVisibleElement.dataset.pageNumber)
                : null
              const jump = currentPage.jump
              const now = performance.now()
              // Only the jump's own arrival glides on to its page: a scroll the
              // reader starts later, the jump still held, reads on from it.
              const jumpPage =
                jump &&
                (jump.landedTop === null ||
                  (now - jump.since < JUMP_ARRIVAL_MS &&
                    now - viewerScrolledAtRef.current < GLIDING_MS))
                  ? jump.page
                  : null
              const plan = planStructureScroll({
                axisX: viewerColumnAxis(viewer),
                firstVisiblePage,
                followPage,
                jumpPage,
                movement,
                readingTop,
                trackedPage: currentPage.get(),
                visiblePageRect,
              })

              editScrollPlanRef.current = plan
              reading = plan?.reading ?? followPage(movement, currentPage.get())
            } else {
              editScrollPlanRef.current = null
              reading = followPage(movement, currentPage.get())
            }

            zoom.followFitPage(movement)
          }

          const next = {
            ...current,
            hasForeignPages: update.hasForeignPages,
            hasMergedPages: update.hasMergedPages,
            numPages: update.numPages,
            outline: update.outline,
            splitsByBookmarks: update.splitsByBookmarks,
            fileOptions: update.fileOptions,
            padding: update.padding,
            pages: update.pages,
            sections: update.sections,
            signatures: update.signatures,
          }

          documentRef.current = next
          setPdfDocument(next)

          // Turned where it stands, so every position still holds its page — a
          // second press of the rotation must still find the selection it turns.
          if (change?.movement === "inPlace") {
            currentPage.reland()
            return
          }

          // A note held for its font names the page it was typed on, which
          // now holds other content: gone is better than landing elsewhere.
          clearNoteFontOffer()

          const identity = followPages(
            thumbnailIdentityRef.current,
            update.numPages,
            change,
          )

          thumbnailIdentityRef.current = identity
          setThumbnailKeys(identity.keys)
          // Before the render that unmounts them: a preview parks only if wanted.
          previewStashRef.current = change?.stashId
          parkedPreviews.want(
            change?.stashId === undefined ? [] : (identity.parked.get(change.stashId) ?? []),
          )
          const followed =
            reading ?? Math.min(Math.max(currentPage.get(), 1), Math.max(1, update.numPages))
          const held = editScrollPlanRef.current !== null
          // Unless a jump holds that page, the tracker names a spread by its
          // first page: one the edit paired anew on the right would show its
          // own number for a moment.
          const named =
            (currentPage.jump !== null && held) ||
            effectiveViewMode(preferredViewModeRef.current, update.numPages) !== "book"
              ? followed
              : (spreadPagesOf(
                  sheetSpreads(sheetsOf(update.numPages, update.padding ?? NO_PADDING)),
                  followed,
                )[0] ?? followed)

          currentPage.renumbered(named, held)
          clearThumbnailSelection()
          // The page numbers on the clipboard now name other pages — unless this
          // is the paste's own insert, which says how far they slid.
          pageClipboardStructureChanged(update.numPages)
        },
        [
          clearNoteFontOffer,
          clearThumbnailSelection,
          currentPage,
          pageClipboardStructureChanged,
          parkedPreviews,
          zoom.followFitPage,
        ],
      ),
      onEditRefused: useCallback(
        () => notice.raise("markWhileEditing"),
        [notice],
      ),
      onLayerProgress: useCallback(
        (layer: PdfOwnedLayer, progress: PdfProgress | null) => {
          const kind =
            layer === "watermark" ? "watermarkRebuilding" : "pageNumbersRebuilding"

          if (progress) {
            notice.raise(kind, {
              action: { busy: layerStoppingRef.current, kind: "layerStop" },
              progress,
            })
          } else {
            layerStoppingRef.current = false
            notice.retract([kind])
          }
        },
        [notice],
      ),
      onPaddingChange: useCallback(
        (documentId: number, nextPadding: PaddingSheet[]) => {
          const current = documentRef.current

          if (
            !current ||
            current.id !== documentId ||
            samePaddingWithNumbers(current.padding ?? NO_PADDING, nextPadding)
          ) {
            return
          }

          const next = {
            ...current,
            padding: nextPadding.length > 0 ? nextPadding : undefined,
          }

          documentRef.current = next
          setPdfDocument(next)
        },
        [],
      ),
      onSuccess: clearEditRefusals,
    })

    useLayoutEffect(() => {
      textEpochsRef.current = annotations.textEpochs
    }, [annotations.textEpochs])

    useLayoutEffect(() => {
      flattenRef.current = annotations.flattenSignatures
    }, [annotations.flattenSignatures])

    // Asked as a drawing tool is picked, not at the end of its first stroke
    // or typed note, which a cancelled prompt would then throw away.
    const chooseTool = useCallback(
      (tool: AnnotationTool) => {
        if (tool === null) {
          setActiveTool(tool)
          return
        }

        // A key may still name one; the grid has no page to draw on.
        if (gridShownRef.current) {
          return
        }

        if (tool === "eraser") {
          setActiveTool(tool)
          return
        }

        const ready = ensureSignatures("edit")

        if (ready === true) {
          setActiveTool(tool)
        } else {
          void ready.then((allowed) => {
            if (allowed) {
              setActiveTool(tool)
            }
          })
        }
      },
      [ensureSignatures],
    )

    // After the commit new keys land in: a page brought back has taken its
    // preview by then, if its column is up, and what is left is let go.
    useEffect(() => parkedPreviews.prune(), [parkedPreviews, thumbnailKeys])
    useEffect(() => () => parkedPreviews.clear(), [parkedPreviews])

    // Re-read when an edit changes the text under a standing select-all, so a
    // copy never hands out the text as it was before the edit.
    useEffect(() => {
      if (textSelectAll.selectedAll) {
        readDocumentText()
        return
      }

      const read = plainTextRead.current

      if (read && !read.done && !read.copying) {
        read.controller.abort()
        plainTextRead.current = null
      }
    }, [annotations.textEpochs, readDocumentText, textSelectAll.selectedAll])

    const search = useDocumentSearch({
      active,
      currentPage,
      documentId: pdfDocument.id,
      documentPages: pdfDocument.pages,
      sessionId: openedDocument.id,
      textEpochs: annotations.textEpochs,
      viewerRef,
      viewMode,
    })

    // One batch at a time: a second, while the first is still being read or
    // converted, would be placed against a page count about to move.
    const addingFilesRef = useRef(false)
    const [filesPickerGate] = useState(createSingleFlightGate)

    /** Files read from disk, added in front of `target.at` (as files of their
        own at a file boundary, or as pages joining the enclosing file between
        two pages of one file), or at the end; signed ones wait for the reader's
        word on their signatures, as a new file made of their pages would. */
    const addFiles = useCallback(
      async (paths: string[], target?: SidebarFileDropLanding | null) => {
        if (paths.length === 0) {
          return
        }

        const slot = target?.at
        const intendedAsFiles = target?.asFiles ?? true
        // By key, as pages are followed through edits: a read may take
        // minutes, and an edit landing meanwhile renumbers the pages.
        const beforeKey =
          slot === undefined || slot === null ? undefined : thumbnailIdentityRef.current.keys[slot]

        // Said, not swallowed: the reader let these files go here.
        if (addingFilesRef.current) {
          notice.raise("pagesAppendBusy", { values: { name: fileName } })
          return
        }

        addingFilesRef.current = true
        let read: Awaited<ReturnType<typeof readFileSources>> = []

        try {
          read = await readFileSources(paths, notices, askBatchLimit)

          if (read.length === 0) {
            return
          }

          const answers = await answerSourceSignatures(read, (request) =>
            askSignaturesRef.current(request),
          )

          if (!answers) {
            return
          }

          // The end as it stands once queued edits land: a read may take
          // minutes, and an edit still in flight would move it.
          await annotations.settled()
          const current = documentRef.current

          if (!current) {
            return
          }

          const currentSections = current.pages.map((page) => page.section)
          const keyed =
            beforeKey === undefined ? -1 : thumbnailIdentityRef.current.keys.indexOf(beforeKey)
          // A boundary drop stays on a file edge even if a paste landed ahead
          // of that page while the files were read; an interior drop follows it.
          const before =
            keyed < 0
              ? -1
              : intendedAsFiles
                ? nearestFileEdge(currentSections, keyed)
                : keyed
          const first = before < 0 ? current.numPages + 1 : before + 1
          const asFiles = before < 0 || isFileBoundary(currentSections, before)
          const landed = await annotations.insertFiles(
            read.flatMap((info) =>
              info.id === undefined
                ? []
                : [{ id: info.id, pages: info.pages.length, title: fileNameFromPath(info.path) }],
            ),
            first,
            current.numPages,
            {
              asPages: !asFiles,
              onProgress: joinProgress(notices, read.length),
              options: storedFileOptions(),
              ownTitle: fileName,
              signatures: answers.signatures,
            },
          )

          if (landed === "changed") {
            notice.raise("filesChanged")
          }

          // At the end, or wherever they were let go, they may be out of
          // sight: said, chosen, and shown where they landed.
          if (landed === true) {
            const added = read.filter((info) => info.id !== undefined)
            const pages = added.reduce((total, info) => total + info.pages.length, 0)
            const at = sheetNumber(first, documentRef.current?.padding ?? NO_PADDING)

            if (asFiles) {
              notice.raise("filesAdded", { values: { at, count: added.length } })
            } else {
              notice.raise("filesInsertedPages", { values: { at, count: pages } })
            }
            showLanded(Array.from({ length: pages }, (_, offset) => first + offset))
          }

          if (landed === true && answers.asSet) {
            notice.raise(
              answers.asSet === "flatten" ? "signaturesFlattenedAsSet" : "signaturesKeptAsSet",
            )
          }
        } finally {
          addingFilesRef.current = false
          endFilesProgress(notices)

          // An add that landed took its sources with it; any other lets them
          // go, or a signed one would keep its file from every writer.
          releaseFileSources(read)
        }
      },
      [annotations, askBatchLimit, fileName, notice, notices, showLanded],
    )

    // The backend's own dialog, which also approves the chosen files for reading.
    const chooseFiles = useCallback(async () => {
      if (addingFilesRef.current) {
        notice.raise("pagesAppendBusy", { values: { name: fileName } })
        return
      }

      const releaseDialog = filesPickerGate.acquire()

      if (!releaseDialog) {
        return
      }

      let paths: string[]

      try {
        const pick = e2eOverride("pickPdfPaths")
        paths = pick
          ? await pick()
          : await invoke<string[]>("pick_pdf_paths", {
              filterLabel: t(
                wordConversionAvailable()
                  ? "files.sourceFilter"
                  : "files.sourceFilterPlain",
              ),
            })
      } catch {
        notice.raise("openFailed")
        return
      } finally {
        releaseDialog()
      }

      try {
        await addFiles(paths)
      } catch {
        notice.raise("openFailed")
      }
    }, [addFiles, fileName, filesPickerGate, notice, t])

    const renameSection = useCallback(
      (sectionId: number, title: string) => {
        const previous = documentRef.current?.sections?.find(
          (section) => section.id === sectionId,
        )?.title

        if (previous !== undefined) {
          void annotations.renameSection(sectionId, title, previous)
        }
      },
      [annotations],
    )

    const addBookmark = useCallback(
      (
        path: number[],
        pageNumber: number,
        title: string,
        parentKey: string,
        sectionId?: number,
      ) => {
        void annotations.addBookmark(path, pageNumber, title, sectionId).then((landed) => {
          if (landed) {
            setOutlineFolds((current) =>
              foldsAfterBookmarkInsert(current, parentKey, path[path.length - 1]!),
            )
          }
        })
      },
      [annotations],
    )

    const renameBookmark = useCallback(
      (path: number[], title: string, previous: string, sectionId?: number) => {
        void annotations.renameBookmark(path, title, previous, sectionId)
      },
      [annotations],
    )

    const deleteBookmark = useCallback(
      (path: number[], parentKey: string, index: number, sectionId?: number) => {
        void annotations.deleteBookmark(path, sectionId).then((landed) => {
          if (landed) {
            setOutlineFolds((current) => foldsAfterBookmarkDelete(current, parentKey, index))
          }
        })
      },
      [annotations],
    )

    /** Undoable for this document, and remembered as the reader's choice for
        the next document files are added to. */
    const changeFileOptions = useCallback(
      (change: Partial<FileOptions>) => {
        if (!documentRef.current?.fileOptions) {
          return
        }

        void annotations.setFileOptions(change, () => documentRef.current?.fileOptions)
        storeFilePreferences(change)
      },
      [annotations],
    )

    /** Every page of the file, wherever they stand: one undo puts them back. */
    const removeSection = useCallback(
      (sectionId: number) => {
        const current = documentRef.current

        if (!current || annotations.isStructureBusyNow()) {
          return
        }

        const pages = current.pages.flatMap((page, index) =>
          page.section === sectionId ? [index + 1] : [],
        )

        void annotations.deletePages(pages, current.numPages)
      },
      [annotations],
    )

    const pageOps = useThumbnailPageOps({
      annotations,
      onPagesLanded: showLanded,
      pageClipboard,
      pdfDocument,
      notice,
      notices,
      thumbnailSelection,
    })
    // The handle is not rebuilt per render; an append counts the pages now.
    const pageOpsRef = useRef(pageOps)

    useLayoutEffect(() => {
      pageOpsRef.current = pageOps
    })

    const {
      deleteThumbnailPage,
      insertBlankPage,
      insertCarriedPages,
      menuThumbnailPage,
      pastePages,
      reorderPages,
      rotateOnePage,
      rotateThumbnailPages,
    } = pageOps

    // A file dragged in the sidebar's tree keeps its own pages, wherever it
    // goes: in front of 1-based page `before`, or to the end. Not memoised:
    // `reorderPages` is new every render.
    const moveFile = (sectionId: number, before: number | null) => {
      const pages = documentRef.current?.pages ?? []
      const order = fileMoveOrder(pages, sectionId, before)

      if (order) {
        void reorderPages(order)
      }
    }

    // From the file's name in the sidebar's tree: in front of 1-based page
    // `index`, as one of that file's pages.
    const pasteIntoFile = (sectionId: number, index: number) => pastePages(index, sectionId)

    const watermark = useWatermark({
      activeConfig: annotations.watermarkConfig,
      defaultText: t("watermark.defaultText"),
      documentId: pdfDocument.id,
      onCancel: annotations.cancelOperation,
      onSet: annotations.setWatermark,
      pageCount: pdfDocument.numPages,
    })
    const pageNumbers = usePageNumbers({
      activeConfig: annotations.pageNumbersConfig,
      documentId: pdfDocument.id,
      onCancel: annotations.cancelOperation,
      onSet: annotations.setPageNumbers,
      pageCount: pdfDocument.numPages,
      padding,
    })
    // Named apart from the hooks so the window's keys and the toolbar's buttons
    // open the one dialog; both openers are stable.
    const openWatermarkDialog = watermark.openDialog
    const openPageNumbersDialog = pageNumbers.openDialog

    const textSelectable =
      active && (activeTool === null || activeTool === "highlight")

    const finishTextDrag = useTextDragSelection({
      enabled: textSelectable,
      pages: pdfDocument.pages,
      viewRotation,
      viewerRef,
    })

    useSelectionPageText({
      active,
      documentId: pdfDocument.id,
      textEpochs: annotations.textEpochs,
      viewerRef,
    })

    const highlightTool = useHighlightTool({
      active: active && activeTool === "highlight",
      color: highlightColor,
      finishTextDrag,
      onCommit: annotations.commit,
      opacity: HIGHLIGHT_OPACITY,
      pages: pdfDocument.pages,
      selectable: textSelectable,
      viewRotation,
      viewerRef,
    })

    const drawingRect = activeTool === "rect"
    const rectTool = useRectTool({
      active: active && drawingRect,
      onCommit: annotations.commit,
      pages: pdfDocument.pages,
      style: rectStyle,
      viewRotation,
      viewerRef,
    })

    const erasing = activeTool === "eraser"
    useEraserTool({
      active: active && erasing,
      onErase: annotations.eraseAt,
      pages: pdfDocument.pages,
      viewRotation,
      viewerRef,
    })

    const drawingTextNote = activeTool === "textNote"
    const textNote = useTextNoteTool({
      active: drawingTextNote,
      onCommit: annotations.commit,
      suspended: !active,
      pages: pdfDocument.pages,
      style: textNoteStyle,
      viewRotation,
      viewerRef,
    })

    // Keyed to the `[data-tool-cursor]` rules in `index.css`; null wherever a
    // tool would not draw, so the reader gets the plain pointer back.
    const toolCursor = activeTool

    // Both drawing tools hold previews that only a page's own paint may retire;
    // each ignores a paint covering nothing of its own.
    const retireRectPreviews = rectTool.onPagePaint
    const retireNotePreviews = textNote.onPagePaint
    const onPagePaint = useCallback(
      (pageNumber: number, renderEpoch: number) => {
        retireRectPreviews(pageNumber, renderEpoch)
        retireNotePreviews(pageNumber, renderEpoch)
      },
      [retireNotePreviews, retireRectPreviews],
    )

    const draftDirty = isNoteWorthKeeping(textNote.draft?.text ?? "")
    // Changes a save would keep, apart from work still running: a close
    // prompt words the two differently, and only the first has a save.
    const hasUnsavedChangesNow = useCallback(() => {
      if (annotations.isSavingNow() && !annotations.hasEditsAfterSaveNow()) {
        return isNoteWorthKeeping(textNote.draft?.text ?? "") || unfontedEdit !== null
      }

      return (
        saveRequiredRef.current ||
        annotations.isDirtyNow() ||
        isNoteWorthKeeping(textNote.draft?.text ?? "") ||
        unfontedEdit !== null
      )
    }, [annotations, textNote.draft?.text, unfontedEdit])
    const { hasPendingWorkNow, isSavingNow } = annotations
    const isBusyNow = useCallback(
      () => isSavingNow() || hasPendingWorkNow(),
      [hasPendingWorkNow, isSavingNow],
    )
    const hasUnsavedWorkNow = useCallback(
      () => isBusyNow() || hasUnsavedChangesNow(),
      [hasUnsavedChangesNow, isBusyNow],
    )

    // Shown only once a save runs long, as its notice is: a quick one would
    // flash a spinner. What refuses a second save reads `isSavingNow` at once.
    const savingShown = annotations.isSaving && slowSaveShown

    useEffect(() => {
      onSavingChange(openedDocument.id, savingShown)
    }, [onSavingChange, openedDocument.id, savingShown])

    useEffect(() => {
      onDirtyChange(
        openedDocument.id,
        saveRequired || annotations.isDirty || draftDirty || unfontedEdit !== null,
      )
    }, [
      annotations.isDirty,
      draftDirty,
      onDirtyChange,
      openedDocument.id,
      saveRequired,
      unfontedEdit,
    ])

    const changeHighlightColor = useCallback((color: HexColor) => {
      setHighlightColor(color)
      storeHighlightColor(color)
    }, [])

    // A slider's drag changes the style on every step but is stored once, as
    // it is let go: each store rewrites the settings file and wakes every window.
    const changeRectStyle = useCallback((style: RectStyle, transient = false) => {
      setRectStyle(style)

      if (!transient) {
        storeRectStyle(style)
      }
    }, [])

    const changeTextNoteStyle = useCallback(
      (style: TextNoteStyle, transient = false) => {
        setTextNoteStyle(style)

        if (!transient) {
          storeTextNoteStyle(style)
        }
      },
      [],
    )

    // What every export names its file after: a converted document's own PDF
    // name, else the file the document came from, else the
    // tab's — never a Word or image source's name with its extension still on.
    const exportBaseName =
      saveAsDefaultName ??
      (pdfDocument.path ? fileNameFromPath(pdfDocument.path) : fileName)

    // The destination dialog is the backend's own, so this only says *that* an
    // export happens; `onExportError` reports a failed write.
    // A copy-only document may not go over the file it came from.
    const isCopyOnlyNow = useCallback(
      () =>
        Boolean(documentRef.current?.path) &&
        (annotations.hasOwnedContentNow() ||
          documentRef.current?.hasMergedPages === true ||
          documentRef.current?.hasForeignPages === true ||
          documentRef.current?.signatures.intact === true),
      [annotations],
    )

    const exportPdf = useCallback(() => {
      if (annotations.isSavingNow()) {
        return Promise.resolve("cancelled" as const)
      }

      // Its own name is the one suggestion bound to be refused.
      const name = isCopyOnlyNow()
        ? `${exportBaseName.replace(/\.pdf$/i, "")}-${t("annotate.copySuffix")}.pdf`
        : exportBaseName

      return annotations.exportCopy(name, t("annotate.exportFilter"))
    }, [annotations, exportBaseName, isCopyOnlyNow, t])

    useEffect(() => {
      mountedRef.current = true

      return () => {
        mountedRef.current = false
        if (slowSaveTimerRef.current !== null) {
          window.clearTimeout(slowSaveTimerRef.current)
          slowSaveTimerRef.current = null
        }

        queueMicrotask(() => {
          if (!mountedRef.current && documentRef.current) {
            // Past a close, every page left would read as empty: a copy of that
            // is worse than none.
            plainTextRead.current?.controller.abort()
            forgetDocumentText(documentRef.current.id)
            closePdf(documentRef.current.id)
            documentRef.current = null
          }
        })
      }
    }, [])

    // Restored against the first real layout, once size and saved zoom have both
    // sized the pages; normalized, so a new window size stays a useful position.
    useLayoutEffect(() => {
      const position = initialRecentPositionRef.current
      const viewer = viewerRef.current

      if (!restoringRecentView || !active || !position || !viewer) {
        return
      }

      if (
        viewerWidth <= 0 ||
        viewerHeight <= 0 ||
        !viewerSizeCommitted(viewer, committedSizeRef.current)
      ) {
        return
      }

      const page = viewer.querySelector<HTMLElement>(
        `[data-page-number="${position.pageNumber}"]`,
      )
      const viewerRect = viewerReadingBounds(viewer)
      const pageRect = page?.getBoundingClientRect()

      if (!pageRect || pageRect.width <= 0 || pageRect.height <= 0) {
        return
      }

      // Kept against the upright page: only a moved tab brings its turn along.
      const turned = rotateFraction(
        { x: position.fractionX, y: position.fractionY },
        viewRotation,
      )
      const correction = anchorCorrection(
        {
          clientX: viewerRect.left + viewerRect.width / 2,
          clientY: viewerRect.top,
          fractionX: turned.x,
          fractionY: turned.y,
          pageNumber: position.pageNumber,
        },
        pageRect,
      )

      viewer.scrollLeft += correction.left
      viewer.scrollTop += correction.top
      initialRecentPositionRef.current = null
      setRestoringRecentView(false)
    }, [
      active,
      restoringRecentView,
      viewMode,
      viewRotation,
      viewerHeight,
      viewerWidth,
      zoom.scale,
    ])

    // Keep the resize anchor's horizontal offset aligned with non-resize commits
    // (zoom, view rotation, page/padding edits, recent-view restore) even when
    // `scrollLeft` stayed put while `scrollWidth` changed.
    useLayoutEffect(() => {
      if (!restoringRecentView) {
        syncHorizontal()
      }
    }, [
      padding,
      pdfDocument.pages,
      restoringRecentView,
      syncHorizontal,
      viewRotation,
      zoom.zoomRequest,
    ])

    // A view this document was opened in rather than chosen in is not the
    // reader's preference, so it is not stored — only what they press after is.
    const viewModeChosen = useRef(
      initialViewMode === undefined && initialRecentView === undefined,
    )

    useEffect(() => {
      if (!viewModeChosen.current) {
        viewModeChosen.current = true
        return
      }

      storeViewMode(preferredViewMode)
    }, [preferredViewMode])

    // Undo and redo can move a note's anchored page out from under it and cannot
    // take the note as their target, so the uncommitted draft goes before a step.
    const cancelTextNote = textNote.cancel

    const undoStep = useCallback(() => {
      // The target is the head of the queue's live history, not the rendered one.
      const target = annotations.historyNow().past.at(-1)?.command

      if (target && movesPages(target)) {
        cancelTextNote()
      }

      void annotations.undo()
    }, [annotations, cancelTextNote])

    const redoStep = useCallback(() => {
      // Only a page-moving step would strand the uncommitted note on a
      // shifted page; the target is the head of the queue's live history.
      const target = annotations.historyNow().future.at(-1)?.command

      if (target && movesPages(target)) {
        cancelTextNote()
      }

      void annotations.redo()
    }, [annotations, cancelTextNote])

    useCurrentPageTracker(
      viewerRef,
      active ? pdfDocument.id : undefined,
      viewMode,
      currentPage,
      zoom.zoomPreviewing || restoringRecentView,
      pdfDocument.pages,
    )

    // Over the page grid the keys scroll the grid, not the view beneath it.
    useEffect(() => {
      if (!active || gridShown) {
        return
      }

      const handlePageTurn = (event: KeyboardEvent) => {
        if (
          event.defaultPrevented ||
          (event.key !== "PageUp" && event.key !== "PageDown") ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        ) {
          return
        }

        const eventTarget = event.target

        // A page key in a field or an open popup belongs to that UI, not to the
        // document behind it — a note draft or the field may be mid-edit.
        if (
          (eventTarget instanceof Element &&
            eventTarget.closest("input, textarea, select, [contenteditable]")) ||
          hasLayerOverWorkspace()
        ) {
          return
        }

        event.preventDefault()

        const current = currentPage.get()
        // A spread is two sheets, a blank a Save As will add among them.
        const spreads = sheetSpreads(sheetsOf(pdfDocument.numPages, padding))
        const direction = event.key === "PageDown" ? 1 : -1
        const target =
          viewMode === "book"
            ? spreadTurnTarget(spreads, current, direction)
            : pageTurnTarget(current, pdfDocument.numPages, direction)
        const currentRow =
          viewMode === "book" ? (spreadPagesOf(spreads, current)[0] ?? current) : current

        // Consume the key at either edge too: the WebView's own handling would
        // reintroduce a partial viewport scroll within the first or last page.
        if (target === currentRow) {
          return
        }

        // Sets the page at once, so a held key's every repeat still turns
        // exactly one page or spread from the last.
        scrollToPage(target, "auto")
      }

      document.addEventListener("keydown", handlePageTurn)

      return () => {
        document.removeEventListener("keydown", handlePageTurn)
      }
    }, [active, currentPage, gridShown, padding, pdfDocument.numPages, scrollToPage, viewMode])

    // The view's turn reshapes every page as a page's own turn reshapes one:
    // the page being read holds its line, and the column its axis, the same way.
    const turnTheView = useCallback(() => {
      const viewer = viewerRef.current

      // The grid shows the pages as the file has them.
      if (gridShownRef.current) {
        return
      }

      const bounds = viewer ? viewerReadingBounds(viewer) : null
      const reading = currentPage.get()
      const box = viewer
        ?.querySelector<HTMLElement>(`[data-page-number="${reading}"]`)
        ?.getBoundingClientRect()
      // Mid-seek the page is off screen, and the jump lands again instead.
      const anchor =
        viewer && bounds && box && box.bottom > bounds.top && box.top < bounds.bottom
          ? editAnchor(reading, box, bounds.top, viewerColumnAxis(viewer))
          : null

      editScrollPlanRef.current = anchor ? { anchor, kind: "anchor", reading } : null
      setViewRotation(turnView)
      currentPage.reland()
    }, [currentPage])

    // Each mode stacks pages to a different height, so the kept offset would land
    // somewhere unrelated; queued here, ahead of the next render's layout effects.
    // A mode the reader picks shows the reading view; one the app gives up for
    // them (`keepGrid`) leaves the grid where it is.
    const changeViewMode = useCallback(
      (mode: ViewMode, keepGrid = false) => {
        if (effectiveViewMode(mode, pdfDocument.numPages) !== viewMode) {
          queueViewModeScroll(currentPage.get())
        }

        if (!keepGrid) {
          setGridShown(false)
        }

        setPreferredViewMode(mode)
      },
      [currentPage, pdfDocument.numPages, queueViewModeScroll, viewMode],
    )

    // Asked for by the reader, the grid takes the keyboard's focus as it
    // shows, so the arrows and Delete act on its pages at once.
    const focusGridRef = useRef(false)
    // Focused only once the commit lifts `inert`, which refuses focus until then.
    const focusViewerRef = useRef(false)
    const setSearchOpen = search.setSearchOpen

    // A search's matches show in the reading view, out of sight under the grid.
    // Closed without `closeSearch`, whose refocus of its trigger would take the
    // keys from the grid.
    const showGrid = useCallback(() => {
      if (gridShownRef.current) {
        return
      }

      setActiveTool(null)
      setSearchOpen(false)
      focusGridRef.current = true
      setGridShown(true)
    }, [setSearchOpen])

    // Back to the reading view the grid lay over, on the page asked for, and
    // the keys with it: the grid's focus goes as it unmounts.
    const openFromGrid = useCallback(
      (pageNumber: number) => {
        setGridShown(false)
        scrollToPage(pageNumber, "auto")
        focusViewerRef.current = true
      },
      [scrollToPage],
    )

    // The reader widened the sidebar to half the window or more: what it leaves
    // the pages is too narrow for a spread. The tab shown gives book view up,
    // as a choice of the reader's, and only then: chosen again, it stays.
    const giveUpBookRef = useRef(() => {})
    const { onWidenedToHalf } = sidebar

    useLayoutEffect(() => {
      giveUpBookRef.current = () => {
        if (active && viewMode === "book") {
          changeViewMode("single", true)
        }
      }
    })

    useEffect(() => onWidenedToHalf(() => giveUpBookRef.current()), [onWidenedToHalf])

    useLayoutEffect(() => {
      if (gridShown && focusGridRef.current) {
        focusGridRef.current = false
        gridLayerRef.current
          ?.querySelector<HTMLElement>("[data-slot='page-grid']")
          ?.focus({ preventScroll: true })
      } else if (!gridShown && focusViewerRef.current) {
        focusViewerRef.current = false
        viewerRef.current?.focus({ preventScroll: true })
      }
    }, [gridShown])

    // A search shows its matches in the reading view.
    const openSearchNow = search.openSearch
    const openSearch = useCallback(() => {
      setGridShown(false)
      openSearchNow()
    }, [openSearchNow])

    const { queueRecentView, rememberViewNow: flushAndRememberView } = useRecentView({ recentPath })

    // The reading position as it stands, or null where nothing faithful can be
    // said: a hidden tab, a pending seek, or a layout the render has not caught
    // up with yet.
    const sampleCurrentView = useCallback((): RecentPdfView | null => {
      const viewer = viewerRef.current

      if (
        !active ||
        !recentPath ||
        restoringRecentView ||
        zoom.zoomPreviewing ||
        viewerWidth <= 0 ||
        viewerHeight <= 0 ||
        hasPendingScroll() ||
        !viewer
      ) {
        return null
      }

      if (!viewerSizeCommitted(viewer, committedSizeRef.current)) {
        return null
      }

      // A scroll only moves this node; find it again when tracking switches
      // pages or the layout replaces it.
      const pageNumber = currentPage.get()
      let page = recentPageRef.current

      if (
        !page ||
        page.dataset.pageNumber !== String(pageNumber) ||
        !viewer.contains(page)
      ) {
        page = viewer.querySelector<HTMLElement>(
          `[data-page-number="${pageNumber}"]`,
        )
        recentPageRef.current = page
      }
      const viewerRect = viewerReadingBounds(viewer)
      const pageRect = page?.getBoundingClientRect()
      const anchor = pageRect
        ? anchorOnPage(
            pageNumber,
            pageRect,
            viewerRect.left + viewerRect.width / 2,
            viewerRect.top,
          )
        : null

      if (!anchor) {
        return null
      }

      // The turn is not stored, so a reopened file shows upright: keep the
      // spot against the upright page, or it would land elsewhere on it.
      const upright = unrotateFraction(
        { x: anchor.fractionX, y: anchor.fractionY },
        viewRotation,
      )

      return {
        position: {
          fractionX: upright.x,
          fractionY: upright.y,
          pageNumber: anchor.pageNumber,
        },
        viewMode: preferredViewMode,
        zoom: { ...zoom.zoomState },
      }
    }, [
      active,
      currentPage,
      hasPendingScroll,
      pdfDocument.pages,
      preferredViewMode,
      restoringRecentView,
      recentPath,
      viewMode,
      viewRotation,
      viewerHeight,
      viewerWidth,
      zoom.zoomPreviewing,
      zoom.zoomState,
    ])

    const rememberCurrentView = useCallback(() => {
      const view = sampleCurrentView()

      if (view) {
        queueRecentView(view)
      }
    }, [queueRecentView, sampleCurrentView])

    const rememberViewNow = useCallback(
      () => flushAndRememberView(sampleCurrentView),
      [flushAndRememberView, sampleCurrentView],
    )

    // What the tab takes with it: the structure as this session holds it (the
    // tab's own copy went stale with every edit), the view it is being read in,
    // the first-save wait as the session — not the tab it was opened with —
    // now stands, and the history-backed state a fresh session cannot derive.
    // A move waits while a note draft is open (its text lives nowhere else)
    // or work is in flight.
    const snapshotForMove = useCallback((): MovedSessionSnapshot | null => {
      const document = documentRef.current

      if (!document) {
        return null
      }

      if (isNoteWorthKeeping(textNote.draft?.text ?? "")) {
        return { blocked: "note" }
      }

      const annotationsSeed = annotations.snapshotForMove()

      if (!annotationsSeed) {
        return { blocked: "busy" }
      }

      return {
        document,
        recentView: sampleCurrentView(),
        saveRequired: saveRequiredRef.current,
        seed: {
          grid: gridShown,
          history: annotationsSeed.history,
          marks: annotationsSeed.marks,
          viewMode: preferredViewMode,
          viewRotation,
        },
      }
    }, [
      annotations,
      gridShown,
      preferredViewMode,
      sampleCurrentView,
      textNote.draft?.text,
      viewRotation,
    ])

    useEffect(() => {
      const viewer = viewerRef.current

      if (!viewer) {
        return
      }

      // Wheel events can outnumber paints. Read page geometry once per frame.
      let frame = 0
      const scheduleRememberCurrentView = () => {
        if (frame) {
          return
        }

        frame = requestAnimationFrame(() => {
          frame = 0
          rememberCurrentView()
        })
      }

      viewer.addEventListener("scroll", scheduleRememberCurrentView, {
        passive: true,
      })
      // The tracker settles the page a frame after the scroll that moved it,
      // possibly after this frame's sample: anchor on the page it settles on.
      const stopFollowingPage = currentPage.subscribe(scheduleRememberCurrentView)
      rememberCurrentView()

      return () => {
        viewer.removeEventListener("scroll", scheduleRememberCurrentView)
        stopFollowingPage()
        cancelAnimationFrame(frame)
      }
    }, [currentPage, rememberCurrentView])

    /**
     * The retry is the point: the note's text is in `unfontedEdit` and nowhere
     * else, so a failed fetch keeps both and the offer can be taken again.
     */
    const fetchNoteFont = useCallback(async () => {
      const offer = noteFontOfferRef.current

      setFetchingNoteFont(true)

      // Only the fetch is caught: an edit failing after it reports through
      // `onAnnotateError`, not as a download failure to blame a connection for.
      try {
        await invoke("download_pdf_note_font")
      } catch (error) {
        // Silent where the offer is gone: it took the held edit with it, so
        // saying the fetch failed would put back an offer with nothing to retry.
        if (offer === noteFontOfferRef.current) {
          if (isNoteFontManaged(error)) {
            // No retry to offer: the policy outlasts any connection.
            clearNoteFontOffer()
            notice.raise("noteFontBlocked")
          } else {
            setNoteFontOffer("noteFontFailed")
          }
        }

        return
      } finally {
        setFetchingNoteFont(false)
      }

      if (offer !== noteFontOfferRef.current) {
        return
      }

      setNoteFontOffer(null)

      // Let go before the retry rather than after: an edit that wants a face
      // again comes back through `onAnnotateError`, which is what puts it back.
      if (unfontedEdit) {
        updateUnfontedEdit(null)
        await annotations.commit(unfontedEdit)
      }
    }, [annotations, clearNoteFontOffer, notice, unfontedEdit, updateUnfontedEdit])

    // Owned page content (watermark, numbers) and copies of it leave a document
    // export-only; one opened from bytes has no file to write back to at all.
    const hasOwnedContent =
      annotations.watermarkConfig !== null || annotations.pageNumbersConfig !== null
    const hasSourceFile = Boolean(pdfDocument.path)
    const canSave =
      hasSourceFile &&
      annotations.isDirty &&
      !annotations.isSaving &&
      !hasOwnedContent &&
      !hasMergedPages &&
      !hasForeignPages &&
      !signedOriginal
    // Only where the reason is not already in front of the reader. Owned page
    // content is named first — it is the stricter, less recoverable reason.
    const saveHint = savingShown
      ? t("annotate.savingHint")
      : hasOwnedContent
        ? t("annotate.saveOwnedContent")
        : signedOriginal
          ? t("annotate.saveSigned")
          : hasForeignPages
            ? t("annotate.saveForeign")
            : hasMergedPages
              ? t("annotate.saveMerged")
              : hasSourceFile
                ? undefined
                : t("annotate.saveNoSource")
    // Whenever a document cannot overwrite its own file — sourceless, combined,
    // carrying watermark/page numbers, or an edited signed file — its toolbar
    // save button and save shortcut automatically become Save As.
    const saveAsOnly =
      !hasSourceFile ||
      hasForeignPages ||
      hasOwnedContent ||
      hasMergedPages ||
      (signedOriginal && annotations.isDirty)
    // The toolbar's button has only its tooltip to carry the reason, so a
    // Save As fallback on an existing file explains why it saves as a copy.
    const saveLabel = savingShown
      ? t("annotate.savingHint")
      : !hasSourceFile
        ? t("menu.saveAs")
        : canSave
          ? t("annotate.save")
          : saveAsOnly
            ? (saveHint ?? t("menu.saveAs"))
            : t("annotate.nothingToSave")

    // The toolbar's and menu's action, refusal included: a watermarked
    // document, or one holding copies of such pages, may only ever be exported
    // as a copy.
    const saveDocument = useCallback(() => {
      if (canSave) {
        void annotations.save()
      }
    }, [annotations, canSave])

    // The save key mirrors the toolbar save control: overwrite when `canSave`,
    // Save As whenever the document needs a new file, and no-op when clean.
    const saveFromKey = useCallback(() => {
      if (annotations.isSavingNow()) {
        return
      }

      if (canSave) {
        void annotations.save()
      } else if (saveAsOnly) {
        void exportPdf()
      }
    }, [annotations, canSave, exportPdf, saveAsOnly])

    // A close prompt's Save: back over the file where the document may be
    // written there, otherwise Save As — a copy, for an export-only one. True
    // when the close may go ahead; a cancelled or failed save keeps the tab.
    const commitTextNote = textNote.commit
    const printDocument = useCallback(async () => {
      // A note held for its missing font (or awaiting policy before being held)
      // is not in the document yet; wait until the recovery offer is settled.
      if (
        printingRef.current ||
        unfontedEditRef.current ||
        pendingNoteFontChecksRef.current.size > 0
      ) {
        return
      }

      printingRef.current = true
      setPrinting(true)

      try {
        // Commit an active text note and wait for queued edits so the snapshot
        // prints the document as the reader sees it.
        const committed = await commitTextNote()
        await annotations.settled()

        const live = documentRef.current
        if (
          !committed ||
          unfontedEditRef.current ||
          pendingNoteFontChecksRef.current.size > 0 ||
          !live ||
          !mountedRef.current
        ) {
          return
        }

        const currentSheet = sheetNumber(
          currentPage.get(),
          live.padding ?? NO_PADDING,
        )
        const args = {
          currentPage: currentSheet,
          documentId: live.id,
          jobTitle: fileName,
        }
        const override = e2eOverride("printPdf")

        await (override
          ? override(args)
          : invoke<PrintOutcome>("print_pdf", args))
      } catch {
        if (mountedRef.current) {
          notice.raise("printFailed")
        }
      } finally {
        printingRef.current = false
        if (mountedRef.current) {
          setPrinting(false)
        }
      }
    }, [annotations, commitTextNote, currentPage, fileName, notice])
    const saveForClose = useCallback(async () => {
      // A note held for its missing font cannot be saved; the offer stands.
      if (unfontedEdit) {
        return false
      }

      // Closing the editor keeps what was typed, as clicking away from it does.
      await commitTextNote()
      await annotations.settled()

      if (!saveRequiredRef.current && !annotations.isDirtyNow()) {
        return true
      }

      const writesBack =
        Boolean(documentRef.current?.path) &&
        !saveRequiredRef.current &&
        !annotations.hasOwnedContentNow() &&
        !documentRef.current?.hasMergedPages &&
        !documentRef.current?.hasForeignPages &&
        !documentRef.current?.signatures.intact

      if (writesBack) {
        return annotations.save()
      }

      savingForCloseRef.current = true

      try {
        return (await exportPdf()) === "saved"
      } finally {
        savingForCloseRef.current = false
      }
    }, [annotations, commitTextNote, exportPdf, unfontedEdit])

    // Only the session can answer this, so the workspace's save-all is told
    // rather than left to guess from the file name and the dirty flag.
    useEffect(() => {
      onSavableChange(openedDocument.id, canSave)
    }, [canSave, onSavableChange, openedDocument.id])

    useEffect(() => {
      if (!active || !onMenuStateChange) {
        return
      }

      const describeHistoryAction = (command: AnnotationCommand) => {
        const action = historyAction(command)

        return "count" in action
          ? t(action.key, { count: action.count })
          : t(action.key)
      }

      const undoLabel = annotations.nextUndo
        ? t("annotate.undoAction", { action: describeHistoryAction(annotations.nextUndo) })
        : t("annotate.undo")
      const redoLabel = annotations.nextRedo
        ? t("annotate.redoAction", { action: describeHistoryAction(annotations.nextRedo) })
        : t("annotate.redo")

      onMenuStateChange(openedDocument.id, {
        activeTool,
        bookApplies,
        canRedo: annotations.canRedo,
        canSave,
        canUndo: annotations.canUndo,
        redoLabel,
        saveAsOnly,
        undoLabel,
        viewMode: gridShown ? "grid" : viewMode,
        zoomCanIn: gridShown ? gridSize.canGrow : zoom.canZoomIn,
        zoomCanOut: gridShown ? gridSize.canShrink : zoom.canZoomOut,
      })
    }, [
      active,
      activeTool,
      annotations.canRedo,
      annotations.canUndo,
      annotations.nextRedo,
      annotations.nextUndo,
      bookApplies,
      canSave,
      gridShown,
      gridSize.canGrow,
      gridSize.canShrink,
      onMenuStateChange,
      openedDocument.id,
      saveAsOnly,
      t,
      viewMode,
      zoom.canZoomIn,
      zoom.canZoomOut,
    ])

    // Armed when the paste handler lands, so a keypress ahead of the render
    // still pastes what the clipboard holds: after the page, into its file.
    pasteAfterRef.current = (after) =>
      pastePages(after + 1, pdfDocument.pages[after - 1]?.section)
    // A cut made here, being pasted into another document: its pages go once
    // the copies land, one undo away. The paste found no structure edit under
    // way here, and the delete takes its place in the queue now, so the
    // numbers name the pages it plans against: whatever is queued ahead of it
    // moves none, and any edit made meanwhile comes after.
    movedAwayRef.current = (pages, copied) => {
      // What the cut said is no longer so, wherever the pages end up.
      notice.retract(["pagesCut"])

      const pageCount = documentRef.current?.numPages ?? pdfDocument.numPages

      // A document keeps a page: a cut of every one leaves them all here.
      if (pages.length >= pageCount) {
        return false
      }

      void annotations.deletePages(pages, pageCount, copied)

      return true
    }

    useImperativeHandle(
      ref,
      () => ({
        // Whichever of the two lists the sidebar shows: the pages, or the
        // outline's files. While the grid shows the pages, they are the
        // grid's, and only a drop on it lands among them.
        addFiles: (paths, point, onGrid = false) =>
          void addFiles(
            paths,
            point &&
              (onGrid
                ? thumbnailsRef.current?.fileDropSlot(point)
                : ((gridShownRef.current ? null : thumbnailsRef.current?.fileDropSlot(point)) ??
                  filesTreeRef.current?.fileDropSlot(point))),
          ),
        addFilesFromPicker: () => void chooseFiles(),
        appendCarriedPages: (carried) => pageOpsRef.current.appendCarriedPages(carried),
        canTakePagesNow: () => pageOpsRef.current.canTakeCarriedPages(),
        dismissNoteFont: clearNoteFontOffer,
        ensureSignatures,
        fetchNoteFont: () => void fetchNoteFont(),
        gridShownNow: () => gridShownRef.current,
        hasUnsavedChangesNow,
        hasUnsavedWorkNow,
        isBusyNow,
        isCopyOnlyNow,
        isSavingNow,
        openCompress: () => setCompressOpen(true),
        openExportImages: () => setImageExportOpen(true),
        openFitA4: () => setA4Open(true),
        openPageNumbers: openPageNumbersDialog,
        openSearch,
        openSplit: () => setSplitOpen(true),
        openWatermark: openWatermarkDialog,
        print: () => void printDocument(),
        redo: () => {
          if (annotations.canRedo) {
            redoStep()
          }
        },
        rememberViewNow,
        rotateView: turnTheView,
        save: saveDocument,
        saveAs: () => void exportPdf(),
        saveFromKey,
        saveForClose,
        selectAll,
        setViewMode: changeViewMode,
        showGrid,
        stopLayerWork: () => {
          layerStoppingRef.current = true
          void annotations.cancelOperation()
        },
        snapshotForMove,
        toggleTool: (tool) => chooseTool(activeTool === tool ? null : tool),
        undo: () => {
          if (annotations.canUndo) {
            undoStep()
          }
        },
        // A key leaves the eye on the page, far from the bar's readout. Over
        // the grid, the keys size its cells.
        zoom: (action) => {
          if (gridShownRef.current) {
            const cells = gridSizeRef.current

            if (action === "actual-size") {
              cells.reset()
            } else {
              cells.step(action === "in" ? 1 : -1)
            }
          } else if (action === "in") {
            zoom.zoomIn({ announce: true })
          } else if (action === "out") {
            zoom.zoomOut({ announce: true })
          } else {
            zoom.applyPreset("actual-size", { announce: true })
          }
        },
        zoomFit: (preset) => {
          if (!gridShownRef.current) {
            zoom.applyPreset(preset, { announce: true })
          }
        },
      }),
      [
        activeTool,
        annotations.canRedo,
        annotations.canUndo,
        changeViewMode,
        chooseFiles,
        chooseTool,
        clearNoteFontOffer,
        ensureSignatures,
        exportPdf,
        fetchNoteFont,
        hasUnsavedChangesNow,
        hasUnsavedWorkNow,
        isBusyNow,
        isCopyOnlyNow,
        isSavingNow,
        openPageNumbersDialog,
        openWatermarkDialog,
        printDocument,
        redoStep,
        rememberViewNow,
        saveDocument,
        saveForClose,
        saveFromKey,
        openSearch,
        selectAll,
        showGrid,
        snapshotForMove,
        turnTheView,
        undoStep,
        zoom.applyPreset,
        zoom.zoomIn,
        zoom.zoomOut,
      ],
    )

    const submitPageNumber = (value: string) => {
      const requestedPage = Number(value)

      if (!Number.isInteger(requestedPage)) {
        return
      }

      const sheet = Math.min(pdfDocument.numPages + padding.length, Math.max(1, requestedPage))
      scrollToPage(pageAtSheet(sheet, padding))
    }

    // A press goes to its page and lets an overlay sidebar go; a key stays,
    // since the sidebar is where its next press is read. Beside the grid,
    // the view beneath goes to the page, which the grid follows and chooses.
    const selectThumbnailPage = thumbnailSelection.select
    const navigateFromSidebar = useCallback(
      (pageNumber: number, stay = false) => {
        if (gridShownRef.current) {
          const current = documentRef.current
          const { foldedFiles: folded } = pagesShownRef.current

          scrollToPage(pageNumber, "auto")

          // A page folded under its file's name is never chosen unseen.
          if (
            !current ||
            !foldedAway(current.pages, pageNumber, folded, (current.sections?.length ?? 0) > 1)
          ) {
            selectThumbnailPage(pageNumber, { range: false, toggle: false })
          }
        } else {
          scrollToPage(pageNumber)
        }

        if (!stay) {
          sidebar.dismiss()
        }
      },
      [scrollToPage, selectThumbnailPage, sidebar],
    )
    // Across the grid the view beneath is out of sight: no glide to watch.
    const navigateInGrid = useCallback(
      (pageNumber: number) => scrollToPage(pageNumber, "auto"),
      [scrollToPage],
    )

    const carry = usePageCarryContext()
    // The pages as a new PDF of their own, as letting them go on the tab
    // strip's open space makes one.
    const extractPages = (pages: number[]) => {
      if (pages.length === 0 || annotations.isStructureBusyNow()) {
        return
      }

      carry?.newDocument({ pages, sourceDocumentId: pdfDocument.id })
    }

    const canPastePages = clipboard !== null || pageClipboard.foreign !== null
    // A page pressed in the reading view: that page alone, whatever the
    // sidebar has chosen, which may not even show.
    const viewerPageMenu = (pageNumber: number): PageMenuActions => {
      const section = pdfDocument.pages[pageNumber - 1]?.section
      const place = (side: "before" | "after") => (side === "before" ? pageNumber : pageNumber + 1)

      return {
        canPaste: canPastePages,
        count: 1,
        // A document keeps one page; the backend refuses a delete of them all.
        deleteDisabled: pdfDocument.numPages <= 1,
        onCopy: () => pageClipboard.copyPages([pageNumber]),
        onCut: () => pageClipboard.cutPages([pageNumber]),
        onDelete: () => deleteThumbnailPage(pageNumber, true),
        onExtract: () => extractPages([pageNumber]),
        onInsertBlank: (side) => insertBlankPage(place(side), section),
        onPaste: (side) => pastePages(place(side), section),
        onRotate: (degrees) => rotateOnePage(pageNumber, degrees),
      }
    }

    // Down the sidebar or across the grid, never both at once: the sidebar
    // keeps to the outline while the grid shows.
    const pageThumbnails = {
      active,
      busy: annotations.isBusy,
      canPaste: canPastePages,
      currentPage,
      cutPages: cutThumbnailPages,
      documentId: pdfDocument.id,
      fileOptions: pdfDocument.fileOptions,
      foldedFiles,
      isEditingNow: annotations.isStructureBusyNow,
      onCopyPages: pageClipboard.copyPages,
      onCutPages: pageClipboard.cutPages,
      onDeletePage: deleteThumbnailPage,
      onExtractPages: extractPages,
      onFileOptionsChange: changeFileOptions,
      onFocusChange: setThumbnailsFocused,
      onFoldFiles: foldFiles,
      onInsertBlankPage: insertBlankPage,
      onInsertCarriedPages: insertCarriedPages,
      onMenuPage: menuThumbnailPage,
      onPastePages: pastePages,
      onRemoveFile: removeSection,
      onRenameFile: renameSection,
      onReorderPages: reorderPages,
      onRotatePage: rotateOnePage,
      onRotatePages: rotateThumbnailPages,
      // Stable across renders, unlike a wrapper, so the memoised
      // previews skip the session's every re-render.
      onSelectPage: thumbnailSelection.select,
      onSelectPages: thumbnailSelection.selectGroup,
      padding,
      pages: pdfDocument.pages,
      parkedPreviews,
      ref: thumbnailsRef,
      renderEpochs: annotations.renderEpochs,
      reveal,
      sections,
      selectedPages: thumbnailSelection.selectedPages,
      thumbnailKeys,
      viewRotation,
    }

    const appMenu = (
      <AppMenu
        {...menu}
        canSave={canSave}
        onCompress={() => setCompressOpen(true)}
        onExportImages={() => setImageExportOpen(true)}
        onAddFiles={() => void chooseFiles()}
        onFitA4={() => setA4Open(true)}
        onPrint={() => void printDocument()}
        onSave={saveDocument}
        onSaveAs={() => void exportPdf()}
        onSplit={() => setSplitOpen(true)}
        printing={printing}
        saveHint={saveHint}
        saving={savingShown}
      />
    )

    // The offer is a condition rather than an event, so it is put back whenever
    // its button changes: raising a standing notice again only updates it.
    useEffect(() => {
      if (noteFontOffer) {
        notice.raise(noteFontOffer, {
          action: { busy: fetchingNoteFont, kind: "noteFont" },
        })
      } else {
        notice.retract(["noteFontMissing"])
      }
    }, [fetchingNoteFont, notice, noteFontOffer])

    return (
      <div
        aria-hidden={!active}
        aria-labelledby={tabElementId(openedDocument.id)}
        className="app-surface h-svh overflow-hidden"
        data-active={active}
        data-document-session={openedDocument.id}
        hidden={!active}
        id={panelElementId(openedDocument.id)}
        role="tabpanel"
      >
        <SessionHeader
          active={active}
          annotations={annotations}
          appMenu={macOS ? null : appMenu}
          canSave={canSave}
          macOS={macOS}
          onSave={saveDocument}
          onSaveAs={() => void exportPdf()}
          onSearchClose={search.closeSearch}
          saveAsOnly={saveAsOnly}
          onSearchOpen={openSearch}
          onToolChange={chooseTool}
          onRedo={redoStep}
          onUndo={undoStep}
          saveLabel={saveLabel}
          saving={savingShown}
          searchOpen={search.searchOpen}
          tool={{
            activeTool,
            drawingApplies: !gridShown,
            highlightColor,
            onHighlightColorChange: changeHighlightColor,
            onPageNumbers: openPageNumbersDialog,
            onRectStyleChange: changeRectStyle,
            onWatermark: openWatermarkDialog,
            rectStyle,
            textNoteColor: textNoteStyle.color,
          }}
        />

        <AppSidebar
          macOS={macOS}
          footer={
            <AddFilesButton
              // Over the outline of a document of one file, its bookmarks
              // leave no place among them for files: they go last.
              dropLabel={
                sidebarPanel === "bookmarks" && !severalFiles
                  ? t("sidebar.dropFilesAtEnd")
                  : t("sidebar.dropFiles")
              }
              followLanding={sidebarPanel === "thumbnails"}
              onClick={() => void chooseFiles()}
              padding={padding}
            />
          }
          switcher={<SidebarPanelSwitch panel={sidebarPanel} thumbnailsApply={!gridShown} />}
        >
          {sidebarPanel === "bookmarks" && severalFiles ? (
            <FileSectionsTree
              active={active}
              busy={annotations.isBusy}
              canPaste={canPastePages}
              currentPage={currentPage}
              folds={outlineFolds}
              onAddBookmark={(sectionId, path, pageNumber, title, parentKey) =>
                addBookmark(path, pageNumber, title, parentKey, sectionId)
              }
              onDeleteBookmark={(sectionId, path, parentKey, index) =>
                deleteBookmark(path, parentKey, index, sectionId)
              }
              onFoldsChange={setOutlineFolds}
              onMove={moveFile}
              onNavigate={navigateFromSidebar}
              onPaste={pasteIntoFile}
              onRemove={removeSection}
              onRename={renameSection}
              onRenameBookmark={(sectionId, path, title, previous) =>
                renameBookmark(path, title, previous, sectionId)
              }
              padding={padding}
              pages={pdfDocument.pages}
              ref={filesTreeRef}
              sections={sections}
            />
          ) : sidebarPanel === "bookmarks" ? (
            <BookmarkList
              active={active}
              busy={annotations.isBusy}
              currentPage={currentPage}
              folds={outlineFolds}
              items={outline}
              onAddBookmark={(path, pageNumber, title, parentKey) =>
                addBookmark(path, pageNumber, title, parentKey, outlineFile?.id)
              }
              onDeleteBookmark={(path, parentKey, index) =>
                deleteBookmark(path, parentKey, index, outlineFile?.id)
              }
              onFoldsChange={setOutlineFolds}
              onNavigate={navigateFromSidebar}
              onRenameBookmark={(path, title, previous) =>
                renameBookmark(path, title, previous, outlineFile?.id)
              }
              rootKey={outlineFile ? sectionOutlineKey(outlineFile.id) : undefined}
            />
          ) : (
            <PageThumbnails {...pageThumbnails} onNavigate={navigateFromSidebar} />
          )}
        </AppSidebar>

        {/* Mounted while their tab is away too, only hidden: an export still
            running keeps its progress, its failure, and its busy guard. */}
        {imageExportOpen ? (
          <ImageExportDialog
            document={pdfDocument}
            editPending={annotations.isBusy}
            hidden={!active}
            suggestedName={exportBaseName}
            onExport={annotations.exportArchive}
            onClose={() => setImageExportOpen(false)}
          />
        ) : null}

        {splitOpen ? (
          <SplitPdfDialog
            document={pdfDocument}
            hidden={!active}
            suggestedName={exportBaseName}
            onExport={annotations.exportArchive}
            onClose={() => setSplitOpen(false)}
          />
        ) : null}

        {a4Open ? (
          <A4ExportDialog
            document={pdfDocument}
            hidden={!active}
            onClose={() => setA4Open(false)}
            onFit={annotations.fitA4}
            onFitted={(fitted) => {
              setA4Open(false)

              // The corner's, not this tab's: the copy opens in its own tab.
              if (fitted.layersScaled) {
                notices.raise({ kind: "a4LayersScaled", owner: workspaceOwner })
              }

              onOpenedA4(
                openedDocument.id,
                fitted.document,
                `${exportBaseName.replace(/\.pdf$/i, "")}-${t("a4Export.suffix")}.pdf`,
              )
            }}
          />
        ) : null}

        {compressOpen ? (
          <CompressExportDialog
            document={pdfDocument}
            hidden={!active}
            suggestedName={exportBaseName}
            onExport={annotations.exportCompressed}
            onClose={() => setCompressOpen(false)}
          />
        ) : null}

        {active && search.searchOpen ? (
          <div data-document-search={openedDocument.id}>
            <PdfSearch
              activeIndex={search.activeIndex}
              failed={search.failed}
              limitReached={search.limitReached}
              matchCount={search.matches.length}
              onClose={search.closeSearch}
              onNext={() => search.stepMatch(1)}
              onPrevious={() => search.stepMatch(-1)}
              onQueryChange={search.setQuery}
              query={search.query}
              searching={search.searching}
            />
          </div>
        ) : null}

        <div
          className="flex h-full pt-[calc(var(--toolbar-height)+var(--document-tabs-height))] pb-(--status-bar-height) pl-(--sidebar-inset)"
          ref={sizeColumn}
        >
          {/* The viewer's scroll box cannot host the readout or the bars:
              anything absolute inside it is placed against scrolled content
              and would drift. */}
          <div className="relative min-w-0 flex-1">
            {/* Text drags focus this from script, which can inherit a text
                field's focus ring; it is never a Tab stop, so it needs none. */}
            <ViewerMenu
              captureHighlight={highlightTool.captureSelection}
              onCopyAllText={textSelectAll.selectedAll ? copyDocumentText : undefined}
              pageMenu={viewerPageMenu}
              pages={pdfDocument.pages}
              viewer={
                <main
                  className="pdf-scroll-viewport overlay-scroll-viewport workspace-background relative w-full overflow-auto outline-none"
                  data-pdf-scroll-root
                  data-tool-cursor={toolCursor}
                  inert={gridShown}
                  ref={viewerRef}
                  tabIndex={-1}
                />
              }
            >
              <div
                aria-hidden
                className="pointer-events-none absolute inset-0"
                ref={clientBoxRef}
              />
              <PdfViewerLayout
                padding={padding}
                pageKeys={thumbnailKeys}
                documentId={pdfDocument.id}
                drafts={rectTool.drafts}
                notes={textNote.previews}
                onPagePaint={onPagePaint}
                fileName={fileName}
                key={pdfDocument.id}
                pages={pdfDocument.pages}
                renderEpochs={annotations.renderEpochs}
                scale={zoom.scale}
                searchMatchesByPage={search.matchesByPage}
                activeSearchIndex={search.activeIndex}
                activeSearchPage={
                  search.activeIndex === null
                    ? null
                    : (search.matches[search.activeIndex]?.pageNumber ?? null)
                }
                onDismissPadding={() => changeFileOptions({ smartPadding: false })}
                textEpochs={annotations.textEpochs}
                textSelectAll={textSelectAll.selectedAll}
                textSelectionDragging={highlightTool.selectionDragging}
                viewMode={viewMode}
                viewRotation={viewRotation}
                viewerWidth={viewerWidth}
                zoomPreviewing={zoom.zoomPreviewing}
                zoomRequest={zoom.zoomRequest}
              />
            </ViewerMenu>
            <OverlayScrollbars viewportRef={viewerRef} />
            <ZoomIndicator flash={zoom.zoomAnnouncement} percent={zoom.zoomPercent} />
            {gridShown ? (
              <div
                // Solid ground rather than `.workspace-background`: the grid
                // lies over the reading view, where Mica's translucent tint
                // would let the current page show through behind it.
                className="absolute inset-0 z-10 bg-(--workspace-background)"
                data-page-grid-layer
                ref={gridLayerRef}
              >
                {/* Files held over the grid are its own drop, not the
                    sidebar's. */}
                <SidebarDropContext.Provider value={active ? gridDrop : null}>
                  <ThumbnailCellContext.Provider value={gridCell}>
                    <PageThumbnails
                      {...pageThumbnails}
                      home="grid"
                      onNavigate={navigateInGrid}
                      onOpen={openFromGrid}
                      onRestoreGroup={thumbnailSelection.restoreGroup}
                      // The grid is where pages are turned for good, and shows
                      // them as the file has them: a turn of the view here would
                      // pass for one a save keeps.
                      viewRotation={0}
                    />
                  </ThumbnailCellContext.Provider>
                </SidebarDropContext.Provider>
              </div>
            ) : null}
            <ViewerControls
              bookApplies={bookApplies}
              gridShown={gridShown}
              gridSize={gridSize}
              onChangeViewMode={changeViewMode}
              onRotate={turnTheView}
              onShowGrid={showGrid}
              page={{
                count: pdfDocument.numPages,
                current: currentPage,
                onSubmit: submitPageNumber,
                padding,
              }}
              viewMode={viewMode}
              zoom={zoom}
            />
          </div>
        </div>

        {/* Outside the viewer's scroll box, in the screen space it positions
            itself against — inside, it would scroll away with the page it is on. */}
        {!gridShown && textNote.draft && pdfDocument.pages[textNote.draft.pageNumber - 1] ? (
          <TextNoteEditor
            draft={textNote.draft}
            editorRef={textNote.editorRef}
            onCancel={textNote.cancel}
            onCommit={textNote.commit}
            onStyleChange={changeTextNoteStyle}
            onTextChange={textNote.setText}
            page={pdfDocument.pages[textNote.draft.pageNumber - 1]!}
            preparing={textNote.preparing}
            rotation={viewRotation}
            style={textNoteStyle}
            viewerRef={viewerRef}
          />
        ) : null}

        <SessionDialogs
          active={active}
          editPending={annotations.isBusy}
          pageNumbers={pageNumbers}
          watermarkPreview={{
            document: pdfDocument,
            // Read as the dialog opens, which re-renders the session: the
            // preview takes the page it starts on once, at mount.
            initialPage: currentPage.get(),
            renderEpochs: annotations.renderEpochs,
          }}
          watermark={watermark}
        />
      </div>
    )
  },
)
