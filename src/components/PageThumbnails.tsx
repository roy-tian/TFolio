import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react"
import { useTranslation } from "react-i18next"

import { OverlayScrollbars } from "@/components/OverlayScrollbars"
import { PagePeek } from "@/components/PagePeek"
import type { PageAction } from "@/components/PageCardControls"
import {
  landingBox,
  liftGhost,
  PageDragGhost,
  type PageDragGhostHandle,
  type PageDragGhostState,
} from "@/components/PageDragGhost"
import {
  buildFileMenuItems,
  buildPageMenuItems,
  FileMenuContent,
  PageMenuContent,
  runFileMenuAction,
  runPageMenuAction,
  type FileMenuActions,
  type PageMenuActions,
} from "@/components/PageContextMenu"
import {
  CarriedHoles,
  FILE_HEADING_NAME,
  FILE_HEADING_TITLE,
  FileHeading,
  foldedBarKey,
  PageCell,
  PaddingCell,
  PagesDropTarget,
} from "@/components/PageThumbnailCells"
import { PagesBar } from "@/components/PagesBar"
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu"
import { useCurrentPage, type CurrentPage } from "@/hooks/useCurrentPage"
import { useFollowCurrentPage } from "@/hooks/useFollowCurrentPage"
import { useFlipLayout } from "@/hooks/useFlipLayout"
import { CARRY_KEY, useIncomingPages } from "@/hooks/useIncomingPages"
import { usePageCarryContext, type CarryLanding } from "@/hooks/usePageCarry"
import { usePageLabel } from "@/hooks/usePageLabel"
import { useReflowAnchor } from "@/hooks/useReflowAnchor"
import {
  setSidebarFileDropLanding,
  sidebarDropPoint,
  subscribeSidebarDropPoint,
  useDraggedFileCount,
  useDropEdgeScroll,
  useSidebarDrop,
  type SidebarFileDropLanding,
} from "@/hooks/useSidebarDrop"
import { ThumbnailCellContext, useThumbnailCell } from "@/hooks/useThumbnailCell"
import type { RenderEpochs } from "@/lib/annotations"
import { isTypingTarget } from "@/lib/contextMenu"
import { storedFileOptions } from "@/lib/fileSources"
import { insertGapSideReach } from "@/lib/insertGap"
import { popupNativeContextMenu } from "@/lib/nativeMenu"
import { stripSpotAt, type CarriedPages } from "@/lib/pageCarry"
import {
  besideColumn,
  columnEdgeStep,
  exceedsDragThreshold,
  flowCells,
  flowLanding,
  nearestBox,
  orderWithBlockAt,
  pagesBeforeSlot,
  pointInColumn,
  rowNeighbour,
  slotOfPages,
  type WeighedFlowCell,
} from "@/lib/pageDrag"
import { flowItems } from "@/lib/pageFlow"
import type { ParkedPreviews } from "@/lib/parkedPreviews"
import { paddingAroundDropped, paddingPositions, sheetNumber, type PaddingSheet } from "@/lib/padding"
import { fileRuns, isFileBoundary, landingInFile, pagesOfSection } from "@/lib/pageSections"
import { dimensionsForRotation, type FileOptions, type PdfPageInfo, type PdfSection } from "@/lib/pdf"
import { isMacOS } from "@/lib/platform"
import { THUMBNAIL_COLUMN_GAP, THUMBNAIL_GRID_GAP, thumbnailColumns } from "@/lib/sidebar"
import { lowestPage, type SelectionModifiers } from "@/lib/thumbnailSelection"
import { cn } from "@/lib/utils"
import { thumbnailPaper } from "@/lib/viewMode"

// The click a drag ends on belongs to the drag; one later than this is a choice.
const DRAG_CLICK_GRACE_MS = 300
const NO_HOLES: ReadonlySet<number> = new Set()
const NO_PAGES: ReadonlySet<number> = new Set()
const PLAIN: SelectionModifiers = { range: false, toggle: false }
const ARROW_KEYS = new Set(["ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp"])
// Room kept around a page brought into the column's view.
const REVEAL_MARGIN = 12
// How long the sidebar's width rests during a widening drag before it takes
// more columns; releasing the drag settles them at once.
const COLUMNS_SETTLE_MS = 150
// What a ghost lands on in its cell: a page's paper, or a folded file's name.
const LANDING_PAPER = `[data-thumbnail-page], ${FILE_HEADING_NAME}`
const identityPage = (pageNumber: number) => pageNumber

/** Where an element's top stands on screen by its place in the flow, which a
    slide's transform does not move: a cell a reorder has just landed still
    shows where it left. */
function restingTop(element: HTMLElement, flow: HTMLElement) {
  let top = flow.getBoundingClientRect().top

  for (
    let node: Element | null = element;
    node instanceof HTMLElement && node !== flow;
    node = node.offsetParent
  ) {
    top += node.offsetTop
  }

  return top
}

/** Scrolls `view` until `element` stands at `top` on screen again, padding the
    view where its scroll cannot reach that far; returns what takes the
    padding back. */
function holdAt(view: HTMLElement, element: HTMLElement, top: number) {
  const drift = () => element.getBoundingClientRect().top - top

  view.scrollBy({ behavior: "instant", top: drift() })

  const left = drift()

  if (Math.abs(left) < 1) {
    return null
  }

  const side = left < 0 ? "paddingTop" : "paddingBottom"
  const inline = view.style[side]

  view.style[side] = `${(parseFloat(getComputedStyle(view)[side]) || 0) + Math.abs(left)}px`

  if (left > 0) {
    view.scrollBy({ behavior: "instant", top: left })
  }

  return () => {
    view.style[side] = inline
  }
}

export type PageThumbnailsHandle = {
  /** Where files let go at a point on screen would go: the count of pages
      before them, and whether that falls at a file boundary (`asFiles`) or
      among one file's pages. */
  fileDropSlot: (point: { x: number; y: number }) => SidebarFileDropLanding | null
}

type ColumnDrag = {
  /** The page list the drag was measured against: an edit landing under it
      ends the preview, and the reorder's own commit is one. */
  basis: PdfPageInfo[]
  /** Where among the pages that stay the block lands, or null while the
      pointer is away and every page stands where it was. */
  at: number | null
  /** A file carried whole by its name: every file folds to its name until it
      lands, as the outline's do, so the files are a list to put in order. */
  file?: number
  moving: number[]
}

type PageThumbnailsProps = {
  /** A background tab's pages are laid out only once its tab is shown. */
  active: boolean
  /** An edit is under way, which a page's own controls would only be
      refused behind: they dim until it lands. */
  busy: boolean
  canPaste: boolean
  currentPage: CurrentPage
  /** Pages a cut is standing over: still in the document, empty for a copy. */
  cutPages: ReadonlySet<number>
  documentId: number
  /** The menu's pages, by number: the choice may lapse while it is open. */
  onCopyPages: (pages: Iterable<number>) => void
  onCutPages: (pages: Iterable<number>) => void
  /** On a chosen page, the whole choice goes with it, unless `alone`. */
  onDeletePage: (pageNumber: number, alone?: boolean) => void
  /** The pages as a new PDF of their own, in a tab beside this one. */
  onExtractPages: (pages: number[]) => void
  /** Whether focus is in the column: the clipboard keys are its only then. */
  onFocusChange: (focused: boolean) => void
  /** Down the sidebar beside the reading view, or across the main area as the
      page grid, which lies over that view. */
  home?: "grid" | "sidebar"
  /** The files whose pages are folded away under their names. */
  foldedFiles: ReadonlySet<number>
  onFoldFiles: (sections: readonly number[], folded: boolean) => void
  /** How the document's files are laid out and saved; absent with one file. */
  fileOptions: FileOptions | undefined
  onFileOptionsChange: (change: Partial<FileOptions>) => void
  /** The blank pages a Save As will add, shown where it will put them. */
  padding: readonly PaddingSheet[]
  /** The page a blank goes in front of, 1-based; one past the last appends.
      `section` is the file it joins, that of the page it was asked beside. */
  onInsertBlankPage: (index: number, section?: number) => void
  /** Copies another document's pages in before this 1-based page, into the
      file they were let go among. Null where the document cannot take them
      now; else settles on whether they landed. */
  onInsertCarriedPages: (
    carried: CarriedPages,
    index: number,
    section?: number,
  ) => Promise<boolean> | null
  /** A page edit in flight is about to renumber the pages a drag names. */
  isEditingNow: () => boolean
  /** A right-click, before its menu opens: a page outside the selection
      becomes the selection, so the menu means what is on screen. */
  onMenuPage: (pageNumber: number) => void
  /** A plain click on a page, or on a file's name, goes there; so does an
      arrow key, which says `stay`: the sidebar keeps the keys it is given. */
  onNavigate: (pageNumber: number, stay?: boolean) => void
  /** Enter reads the page in the view beneath the grid. */
  onOpen?: (pageNumber: number) => void
  onRestoreGroup?: () => void
  onPastePages: (index: number, section?: number) => void
  /** From a file's name: every page of the file, out of the document. */
  onRemoveFile: (section: number) => void
  onRenameFile: (section: number, title: string) => void
  /** Settles once the reorder has landed or been refused: the column holds
      the dropped order until then, rather than flash the old one. Every
      page keeps its file. */
  onReorderPages: (order: number[]) => Promise<unknown>
  /** That page alone: a page's own bar. */
  onRotatePage: (pageNumber: number, degrees: 90 | 270) => void
  onRotatePages: (
    degrees: 90 | 270,
    pages?: Iterable<number>,
    expectedPages?: readonly PdfPageInfo[],
  ) => void
  onSelectPage: (pageNumber: number, modifiers: SelectionModifiers) => void
  /** A file's name pressed: its pages chosen as one. */
  onSelectPages: (pages: readonly number[], modifiers: SelectionModifiers) => void
  pages: PdfPageInfo[]
  /** The document's files; once more than one, their names head their pages. */
  sections: PdfSection[]
  /** Where a preview waits while an edit has its page out of the document. */
  parkedPreviews: ParkedPreviews
  renderEpochs: RenderEpochs
  /** A page an edit has just put in the document, to bring into view where
      it landed; `serial` tells one asking from the next. */
  reveal: { pageNumber: number; serial: number } | null
  selectedPages: ReadonlySet<number>
  /** Follow each page through a reorder, so its painted preview moves with it. */
  thumbnailKeys: number[]
  viewRotation: number
}

/** The document's pages in the sidebar, down one column or, widened, in rows
    of several, or across the main area as the page grid: where the reader
    finds a page, and where pages are chosen, reordered, turned and removed, a
    file of several folded to its name. One home at a time: the sidebar keeps
    to the outline while the grid shows. */
export const PageThumbnails = forwardRef<PageThumbnailsHandle, PageThumbnailsProps>(
  function PageThumbnails({
  active,
  busy,
  canPaste,
  currentPage,
  cutPages,
  documentId,
  onCopyPages,
  onCutPages,
  onDeletePage,
  onExtractPages,
  isEditingNow,
  fileOptions,
  foldedFiles,
  home = "sidebar",
  onFileOptionsChange,
  onFocusChange,
  onFoldFiles,
  onInsertBlankPage,
  onInsertCarriedPages,
  onMenuPage,
  onNavigate,
  onOpen,
  onPastePages,
  onRemoveFile,
  onRenameFile,
  onReorderPages,
  onRestoreGroup,
  onRotatePage,
  onRotatePages,
  onSelectPage,
  onSelectPages,
  padding,
  pages,
  parkedPreviews,
  renderEpochs,
  reveal,
  sections,
  selectedPages,
  thumbnailKeys,
  viewRotation,
}, ref) {
  const { t } = useTranslation()
  const pageLabel = usePageLabel(home === "grid" ? "viewer.pageLabel" : "sidebar.thumbnailLabel")
  const macOS = isMacOS()
  const listRef = useRef<HTMLDivElement>(null)
  const firstClick = useRef<{
    paper: HTMLElement
    pages: PdfPageInfo[]
    restore?: () => void
    top: number
  } | null>(null)
  const [peek, setPeek] = useState<{
    pageNumber: number
    pages: PdfPageInfo[]
    source: HTMLElement
  } | null>(null)

  if (peek && (!active || peek.pages !== pages)) {
    setPeek(null)
  }

  const surfaceRef = useRef<HTMLDivElement>(null)
  const columnRef = useRef<HTMLOListElement>(null)
  const current = useCurrentPage(currentPage)
  const [menu, setMenu] = useState<{
    pageNumber: number
    pages: PdfPageInfo[]
  } | null>(null)
  // Re-enables the DOM context menu for the current pages snapshot if the
  // native NSMenu IPC fails on macOS.
  const [nativeFallbackPages, setNativeFallbackPages] = useState<PdfPageInfo[] | null>(null)
  const nativeFallback = nativeFallbackPages === pages
  // A file's name has a menu of its own; `first` is the page its heading
  // stands over, which tells one run of a parted file from the other.
  const [fileMenu, setFileMenu] = useState<{
    first: number
    pages: PdfPageInfo[]
    section: number
  } | null>(null)
  // The heading whose name is being typed over, in place.
  const [renaming, setRenaming] = useState<{
    first: number
    pages: PdfPageInfo[]
    section: number
  } | null>(null)
  // An edit can land under the open menu and renumber the pages; the menu then
  // closes rather than act on whatever holds its number now.
  const menuPage = menu?.pages === pages ? menu.pageNumber : null
  const menuFile = fileMenu?.pages === pages ? fileMenu : null
  const renamed = renaming?.pages === pages ? renaming : null
  const [drag, setDrag] = useState<ColumnDrag | null>(null)
  // Thumbnail keys, not page numbers: a hole outlives the reorder's commit
  // until the ghost has settled into it.
  const [holes, setHoles] = useState(NO_HOLES)
  // Carried out of the column, toward another tab or a new PDF, the pages
  // are copied and never taken: they show where they stand, not as holes.
  const [carriedOut, setCarriedOut] = useState(false)
  const [ghost, setGhost] = useState<PageDragGhostState | null>(null)
  const [landing, setLanding] = useState<{
    /** Where the ghost lands instead, outside this column; null fades it. */
    box?: { left: number; top: number } | null
    /** The file carried by its name, whose pages show again once it lands. */
    file?: number
    /** The flip key of the cell the ghost lands on: the pressed page's
        hole, or the bar of the file carried whole. */
    leadKey: string
    onLanded?: () => void
    settled: Promise<unknown>
  } | null>(null)
  const carry = usePageCarryContext()
  // The flip layout is told about the holes, and opens them: its `prime`
  // is reached through a ref the layout fills in below.
  const primeRef = useRef(() => {})
  const primeIncoming = useCallback(() => primeRef.current(), [])
  // The pages under each folded file's bar, by the bar's flip key: what the
  // flow's cells stand for, as last rendered.
  const barsRef = useRef<ReadonlyMap<string, readonly number[]>>(new Map())
  // The flow's cells as laid out now, each with the pages it stands for that
  // are not in hand; a bar left none is in hand itself.
  const measure = useCallback(
    (moving: (key: string) => boolean, held: ReadonlySet<number> = NO_PAGES) => {
      const column = columnRef.current

      return column
        ? flowCells(column, moving).map((cell): WeighedFlowCell => {
            const run = barsRef.current.get(cell.key)

            if (!run) {
              return { ...cell, pages: 1 }
            }

            const staying = run.reduce(
              (count, pageNumber) => count + (held.has(pageNumber) ? 0 : 1),
              0,
            )

            return { ...cell, moving: staying === 0, pages: staying }
          })
        : []
    },
    [],
  )

  // Where files held over the pages would land, worked out once per move of
  // the point so that the marker, the blanks they would bring and the drop
  // agree. Over no page the last landing holds: in rows, a blank shown for
  // it may stand where the page under the point was.
  const fileDrop = useSidebarDrop()
  const draggedFileCount = useDraggedFileCount()
  const [fileLanding, setFileLanding] = useState<{
    asFiles: boolean
    at: number
    basis: PdfPageInfo[]
    slot: number
  } | null>(null)
  const fileLandingRef = useRef(fileLanding)
  const landFiles = useCallback(
    (point: { x: number; y: number } | null) => {
      const column = columnRef.current

      if (!column) {
        return null
      }

      const basis = pagesRef.current
      const cells = measure(() => false)
      const currentSlot =
        fileLandingRef.current?.basis === basis ? fileLandingRef.current.slot : null
      const slot =
        (point && flowLanding(pointInColumn(column, point), cells, currentSlot)) ?? cells.length
      const at = pagesBeforeSlot(cells, slot)
      const asFiles = isFileBoundary(
        basis.map((page) => page.section),
        at,
      )

      return { asFiles, at, basis, slot }
    },
    [measure],
  )

  // The blanks a landing shows move the pages under a still point: it is
  // worked out again as they settle, twice at most per report of the point.
  const fileReflowsRef = useRef(0)
  const placeFiles = useCallback(() => {
    const next = landFiles(sidebarDropPoint())
    const last = fileLandingRef.current

    if (
      next?.asFiles !== last?.asFiles ||
      next?.at !== last?.at ||
      next?.basis !== last?.basis ||
      next?.slot !== last?.slot
    ) {
      fileLandingRef.current = next
      setFileLanding(next)
    }
  }, [landFiles])

  useDropEdgeScroll(listRef, active)

  useEffect(() => {
    if (fileDrop !== "over" || !active) {
      fileLandingRef.current = null
      setFileLanding(null)
      return
    }

    const moved = () => {
      fileReflowsRef.current = 0
      placeFiles()
    }

    moved()

    return subscribeSidebarDropPoint(moved)
  }, [active, fileDrop, placeFiles])

  // An edit finishing during a stationary OS drag can shift a page gap onto or
  // off a file boundary; recompute before paint rather than keeping a stale mode.
  useLayoutEffect(() => {
    if (fileDrop === "over" && active) {
      fileReflowsRef.current = 0
      placeFiles()
    }
  }, [active, fileDrop, pages, placeFiles])

  useEffect(() => {
    if (home !== "sidebar" || !active) {
      return
    }

    setSidebarFileDropLanding(
      fileLanding ? { asFiles: fileLanding.asFiles, at: fileLanding.at } : null,
    )

    return () => {
      setSidebarFileDropLanding(null)
    }
  }, [active, fileLanding, home])

  useLayoutEffect(() => {
    if (fileLanding?.asFiles && fileReflowsRef.current < 2) {
      fileReflowsRef.current += 1
      placeFiles()
    }
  }, [fileLanding, placeFiles])
  // The file of the cell a drop lands nearest, other than those in hand: a
  // drop between two files' pages joins the one it was let go beside, and one
  // on a folded file's name joins that file.
  const sectionNear = useCallback((point: { x: number; y: number }, cells: WeighedFlowCell[]) => {
    const column = columnRef.current

    // Read at every move of a drag: a document of one file has none to join.
    if (!severalFilesRef.current || !column) {
      return undefined
    }

    const staying = cells.filter((cell) => !cell.moving)
    const nearest = staying[nearestBox(pointInColumn(column, point), staying)]

    if (!nearest) {
      return undefined
    }

    if (nearest.bar) {
      return Number(nearest.element.dataset.sectionHeader)
    }

    const paper = nearest.element.querySelector<HTMLElement>("[data-thumbnail-page]")

    return paper ? pagesRef.current[Number(paper.dataset.thumbnailPage) - 1]?.section : undefined
  }, [])
  const incoming = useIncomingPages({
    cells: measure,
    columnRef,
    documentId,
    joinsAt: sectionNear,
    onInsert: onInsertCarriedPages,
    pages,
    prime: primeIncoming,
    viewRef: listRef,
  })
  const ghostRef = useRef<PageDragGhostHandle>(null)
  // The name a file was lifted by, and where it stood on screen: it stays
  // under the pointer as every file folds to its name.
  const liftedNameRef = useRef<{ file: number; top: number } | null>(null)
  // Where the file carried by its name was let go, its name to stay there as
  // the files show their pages again.
  const landedNameRef = useRef<{ file: number; top: number } | null>(null)
  // Takes back the room a lifted name was held in place by.
  const unpadRef = useRef<(() => void) | null>(null)
  // From a release until the column is its own again, a press is no drag.
  const settlingRef = useRef(false)
  const pressedRef = useRef(false)
  const draggedAtRef = useRef(0)
  const selectionRef = useRef(selectedPages)
  const pagesRef = useRef(pages)
  const severalFilesRef = useRef(sections.length > 1)
  const keysRef = useRef(thumbnailKeys)
  const isEditingRef = useRef(isEditingNow)
  // A column gone before its ghost is down still lets the taker's holes close.
  const pendingLandedRef = useRef<(() => void) | undefined>(undefined)
  // The page the arrow keys move from while a choice stands: the one last
  // clicked or reached by a key, among the pages as they then stood.
  const cursorRef = useRef<{ pageNumber: number; pages: PdfPageInfo[] } | null>(null)
  // One standing as the column mounts was shown by the column before it:
  // the sidebar opened again goes to the reader's page, not back there.
  const revealedRef = useRef(reveal?.serial ?? null)
  const chosen = useThumbnailCell()
  // The reader's cell as the column last fitted it, which a background tab
  // takes only once it shows: laid out afresh while it has no box, its pages
  // would move under the reader's place, where nothing could measure it.
  const [laidCell, setLaidCell] = useState(chosen.cell)
  // The grid's width across, where it is narrower than the reader's cell: a
  // wider cell would run off its side.
  const [room, setRoom] = useState(Number.POSITIVE_INFINITY)
  const cell = Math.min(laidCell, room)
  const renderCell = Math.min(chosen.renderCell, room)
  const fittedCell = useMemo(() => ({ cell, renderCell }), [cell, renderCell])
  const [columns, setColumns] = useState(1)
  // The columns last fitted, a render ahead of the ones laid out: the
  // reader's page is looked for only once the pages stand in them.
  const fittedColumnsRef = useRef(columns)
  const grid = columns > 1
  const numPages = pages.length
  const pagesInHand = drag !== null || ghost !== null || incoming !== null
  const { forget, prime } = useFlipLayout(columnRef, pagesInHand, thumbnailKeys)
  primeRef.current = prime
  const filesInHand = drag?.file !== undefined
  const order =
    drag?.basis === pages && drag.at !== null
      ? orderWithBlockAt(drag.moving, drag.at, numPages)
      : pages.map((_, index) => index + 1)
  const incomingAt =
    incoming?.basis === pages && incoming.at !== null ? incoming.at : null
  // The copies have arrived ahead of the ghost: they wait as its holes.
  const arrived =
    incoming?.landing && !incoming.ghostDown && incoming.basis !== pages && incoming.at !== null
      ? new Set(
          thumbnailKeys.slice(incoming.at, incoming.at + incoming.carried.pages.length),
        )
      : NO_HOLES

  selectionRef.current = selectedPages
  pagesRef.current = pages
  severalFilesRef.current = sections.length > 1
  keysRef.current = thumbnailKeys
  isEditingRef.current = isEditingNow

  useImperativeHandle(
    ref,
    () => ({
      // Where the marker stands, once one shows: the drop's own point is the
      // last the drag reported.
      fileDropSlot: (point) => {
        const cached = fileLandingRef.current
        const landing = cached?.basis === pagesRef.current ? cached : landFiles(point)

        return landing ? { asFiles: landing.asFiles, at: landing.at } : null
      },
    }),
    [landFiles],
  )

  // As many columns as the sidebar's width holds, the reader's to widen.
  useLayoutEffect(() => {
    const list = listRef.current

    if (!list) {
      return
    }

    const handle = list
      .closest("[data-slot='app-sidebar']")
      ?.querySelector<HTMLElement>("[data-slot='sidebar-resize']")
    let widening = 0
    const settle = (next: number) => {
      if (next === fittedColumnsRef.current) {
        return
      }

      fittedColumnsRef.current = next
      setColumns(next)
    }
    const contentWidth = () => {
      const style = getComputedStyle(list)

      return list.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    }
    const fit = (width: number, now = false) => {
      // A background tab's column has no box; it keeps the columns and the
      // cell it had.
      if (width <= 0) {
        return
      }

      const fitted = home === "grid" && width < chosen.cell ? Math.floor(width) : Infinity
      const next = thumbnailColumns(width, Math.min(chosen.cell, fitted))

      setLaidCell(chosen.cell)
      setRoom(fitted)

      window.clearTimeout(widening)
      widening = 0

      // A drag's widening waits for the width to rest or the pointer to let
      // go: across several counts it would otherwise lay every page out, and
      // render those each layout shows, at every one on the way. A step — a
      // double-click, an arrow — goes at once, and so do fewer columns: the
      // rows no longer fit.
      const dragging = handle?.hasAttribute("data-resizing") ?? false

      if (now || !dragging || next <= fittedColumnsRef.current) {
        settle(next)
      } else {
        widening = window.setTimeout(() => {
          widening = 0
          settle(next)
        }, COLUMNS_SETTLE_MS)
      }
    }
    const observer = new ResizeObserver(([entry]) => fit(entry?.contentRect.width ?? 0))
    const releaseObserver = handle
      ? new MutationObserver(() => {
          if (widening !== 0 && !handle.hasAttribute("data-resizing")) {
            fit(contentWidth(), true)
          }
        })
      : null

    // Before the paint too, at first and again as the tab comes to show: the
    // observer's report lands a frame late, which would show a wide sidebar
    // as one column first, or as the columns it had before it was widened.
    fit(contentWidth(), true)
    observer.observe(list)
    releaseObserver?.observe(handle!, { attributeFilter: ["data-resizing"] })

    return () => {
      observer.disconnect()
      releaseObserver?.disconnect()
      window.clearTimeout(widening)
    }
  }, [active, chosen.cell, home])

  // Read through a ref, so the memoised previews keep one handler across the
  // session's every render.
  const actionsRef = useRef({ onDeletePage, onInsertBlankPage, onRotatePage, onSelectPage })

  actionsRef.current = { onDeletePage, onInsertBlankPage, onRotatePage, onSelectPage }

  // A control that leaves with what it acted on, or greys as the choice goes
  // with its pages, fires no blur as it loses the focus: the column takes it
  // first, and with it keeps the page keys. A click focuses the control too,
  // except in WebKit on macOS.
  const keepFocus = useCallback(() => {
    if (surfaceRef.current?.contains(document.activeElement)) {
      listRef.current?.focus({ preventScroll: true })
    }
  }, [])

  // A page's own bar acts on that page alone, chosen or not: the bar over the
  // pages is the one that takes the choice.
  const act = useCallback(
    (pageNumber: number, action: PageAction) => {
      const actions = actionsRef.current

      if (action === "delete") {
        // Refused while an edit runs, and the button keeps its focus.
        if (!isEditingRef.current()) {
          keepFocus()
          actions.onDeletePage(pageNumber, true)
        }
      } else {
        actions.onRotatePage(pageNumber, action === "rotate-left" ? 270 : 90)
      }
    },
    [keepFocus],
  )

  const toggle = useCallback((pageNumber: number) => {
    cursorRef.current = { pageNumber, pages: pagesRef.current }
    actionsRef.current.onSelectPage(pageNumber, { range: false, toggle: true })
  }, [])

  // Where a page shows in the column: its paper or, folded away, its file's
  // name.
  const cellOf = useCallback((pageNumber: number) => {
    const bar = [...barsRef.current].find(([, run]) => run.includes(pageNumber))?.[0]

    return (
      listRef.current?.querySelector<HTMLElement>(
        bar === undefined ? `[data-thumbnail-page="${pageNumber}"]` : `[data-flip-key="${bar}"]`,
      ) ?? null
    )
  }, [])

  // Scrolls no further than shows `cell`, and what stands `over` it. Measured
  // against the column itself: `scrollIntoView` would also scroll the clipped
  // panels the column sits in.
  const bringIntoView = useCallback(
    (cell: HTMLElement, behavior: ScrollBehavior, over?: HTMLElement | null) => {
      const list = listRef.current
      const column = columnRef.current

      if (!list || !column) {
        return
      }

      const listBox = list.getBoundingClientRect()
      const top = restingTop(over ?? cell, column)
      const bottom = restingTop(cell, column) + cell.offsetHeight

      if (top < listBox.top + REVEAL_MARGIN) {
        list.scrollBy({ behavior, top: top - listBox.top - REVEAL_MARGIN })
      } else if (bottom > listBox.bottom - REVEAL_MARGIN) {
        list.scrollBy({ behavior, top: bottom - listBox.bottom + REVEAL_MARGIN })
      }
    },
    [],
  )

  // New columns or a new size put other pages under the same scroll offset,
  // every one of them to render, and lose the reader's place: the reader's
  // page, else the first in view, stays where it stood. Before the reader's
  // page is followed, which wins where both move the column.
  useReflowAnchor(listRef, columnRef, `${columns}:${cell}`, () => cellOf(current))

  const fileNameOf = useCallback(
    (file: number) =>
      columnRef.current?.querySelector<HTMLElement>(`[data-section-header="${file}"]`) ?? null,
    [],
  )

  // A file carried by its name folds every file to its name, its own held
  // under the pointer; once it lands, they show their pages again, its name
  // left where it was let go. After the flip layout's own effect, which the
  // fold neither slides nor fades, and before the reader's page is followed,
  // which wins where both move the column.
  useLayoutEffect(() => {
    const list = listRef.current
    const column = columnRef.current
    // Hidden, the drag having opened another tab, it has no place to keep.
    const shown = list !== null && list.getClientRects().length > 0

    if (filesInHand) {
      const lifted = liftedNameRef.current
      const name = lifted ? fileNameOf(lifted.file) : null

      liftedNameRef.current = null

      if (list && shown && lifted && name) {
        unpadRef.current = holdAt(list, name, lifted.top)
      }

      // The bars slide from here on, as the landing moves among them.
      prime()
      return
    }

    const landed = landedNameRef.current
    const name = landed ? fileNameOf(landed.file) : null

    landedNameRef.current = null
    unpadRef.current?.()
    unpadRef.current = null

    if (list && column && shown && landed && name) {
      list.scrollBy({ behavior: "instant", top: restingTop(name, column) - landed.top })
    }
  }, [fileNameOf, filesInHand, prime])

  // Before the page, the file it joins is that page's; after the last, the
  // last page's.
  const insertBlank = useCallback((pageNumber: number, side: "before" | "after") => {
    actionsRef.current.onInsertBlankPage(
      side === "before" ? pageNumber : pageNumber + 1,
      pagesRef.current[pageNumber - 1]?.section,
    )
  }, [])

  // A column unmounted with focus in it (an overlay dismissed, the sidebar
  // hidden) fires no blur, which would leave the clipboard keys on the pages.
  useEffect(() => () => onFocusChange(false), [onFocusChange])

  useEffect(() => () => pendingLandedRef.current?.(), [])

  const scrollCurrentThumbnail = useCallback(
    (behavior: ScrollBehavior) => {
      const list = listRef.current
      // Folded away, the page is where its file's name stands; otherwise the
      // whole cell, its number under the paper included.
      const cell = cellOf(current)?.closest("li") ?? null

      if (
        !list ||
        !cell ||
        // The columns just measured are a render away: a place found among
        // these would be wrong once the pages stand in rows.
        fittedColumnsRef.current !== columns ||
        list.getClientRects().length === 0
      ) {
        return false
      }

      bringIntoView(cell, behavior)
      return true
    },
    [bringIntoView, cellOf, columns, current],
  )

  // Only when the reader's page changes, or an explicit jump (`goTo`, such as
  // search) asks for it — never on every render, so a reader scrolling the
  // column to look further ahead is not pulled back.
  useFollowCurrentPage({
    active,
    currentPage,
    key: current,
    keyForPage: identityPage,
    readySignal: columns,
    scroll: scrollCurrentThumbnail,
  })

  // After the reader's page, so a page just put in the document wins the
  // column where both ask: it shows where it landed, its file's name over it,
  // and the reader stays where they are.
  useLayoutEffect(() => {
    if (!reveal || !active || revealedRef.current === reveal.serial) {
      return
    }

    // The whole cell, its number under the paper included.
    const cell = cellOf(reveal.pageNumber)?.closest("li")
    const before = cell?.previousElementSibling

    revealedRef.current = reveal.serial

    if (cell) {
      bringIntoView(
        cell,
        "smooth",
        before instanceof HTMLElement && before.dataset.sectionHeader !== undefined ? before : null,
      )
    }
  }, [active, bringIntoView, cellOf, reveal])

  // After the release's render, so the hole is where the pages now stand.
  useLayoutEffect(() => {
    const column = columnRef.current

    if (!landing || !column) {
      return
    }

    const box =
      landing.box !== undefined
        ? landing.box
        : landingBox(
            column,
            column.querySelector(`[data-flip-key="${landing.leadKey}"]`),
            LANDING_PAPER,
            listRef.current,
          )
    pendingLandedRef.current = landing.onLanded
    // A landing that fails still lets the pages back out of their holes.
    void Promise.resolve(ghostRef.current?.land(box))
      .catch(() => {})
      .then(() => {
        setHoles(NO_HOLES)
        setGhost(null)
        pendingLandedRef.current = undefined
        landing.onLanded?.()

        return landing.settled
      })
      .catch(() => {})
      .then(() => {
        const { file } = landing

        if (file !== undefined) {
          const name = fileNameOf(file)

          // The pages come back under a scroll held still, not sliding out
          // of the bars they were folded under.
          forget()
          // Where it rests, not where a slide still running shows it.
          landedNameRef.current = name ? { file, top: restingTop(name, column) } : null
        }

        settlingRef.current = false
        setDrag(null)
        setLanding(null)
        setCarriedOut(false)
      })
  }, [fileNameOf, forget, landing])

  const showPeek = (source: HTMLElement, doubleClick = false) => {
    // Even before the drag threshold, the press has document-level listeners
    // that would keep moving and dropping pages behind a modal.
    if (pressedRef.current || pagesInHand || settlingRef.current) {
      return
    }

    const first = firstClick.current
    firstClick.current = null

    if (doubleClick && first?.paper === source && first.pages === pages) {
      first.restore?.()
      listRef.current?.scrollTo({ behavior: "instant", top: first.top })
    }

    source.focus({ preventScroll: true })
    setPeek({ pageNumber: Number(source.dataset.thumbnailPage), pages, source })
  }

  // A plain click both chooses the page and goes to it; Ctrl or Shift only
  // add to the choice, leaving the reader where they are.
  const select = useCallback(
    (pageNumber: number, modifiers: SelectionModifiers) => {
      if (performance.now() - draggedAtRef.current < DRAG_CLICK_GRACE_MS) {
        return
      }

      cursorRef.current = { pageNumber, pages: pagesRef.current }
      onSelectPage(pageNumber, modifiers)

      if (!modifiers.range && !modifiers.toggle) {
        onNavigate(pageNumber)
      }
    },
    [onNavigate, onSelectPage],
  )

  // An arrow key takes the choice to the page beside it, or the row above or
  // below, and the reader with it; with Shift it stretches the choice there
  // instead, the reader left where they are. From the page last chosen
  // while a choice stands, else from the page being read.
  const moveChoice = (key: string, extend: boolean) => {
    if (drag !== null || ghost !== null) {
      return false
    }

    const cursor = cursorRef.current
    const chosen = selectionRef.current
    // Among other pages it still holds while it is chosen: a turn replaces
    // the pages and keeps their places, and the choice with them.
    const from =
      cursor &&
      chosen.size > 0 &&
      (cursor.pages === pagesRef.current || chosen.has(cursor.pageNumber))
        ? cursor.pageNumber
        : current
    const forward = key === "ArrowDown" || key === "ArrowRight"
    const start = cellOf(from)?.closest("li")
    const paperIn = (cell: Element) => cell.querySelector<HTMLElement>("[data-thumbnail-page]")
    // The next cell that holds a page, the way the key points: names and
    // blanks between are passed over.
    const step = (cell: HTMLElement) => {
      let other = forward ? cell.nextElementSibling : cell.previousElementSibling

      while (other && !paperIn(other)) {
        other = forward ? other.nextElementSibling : other.previousElementSibling
      }

      return other instanceof HTMLElement ? other : null
    }

    if (!start) {
      return false
    }

    // Folded away, the page stands in no row: the nearest that shows.
    const shows = paperIn(start) !== null
    // Reached cell by cell from where the choice stands, by their places in
    // the layout, which a slide under way does not move: a long document
    // measures only the rows the key crosses.
    const cell =
      !shows || key === "ArrowLeft" || key === "ArrowRight"
        ? step(start)
        : rowNeighbour(start, step, (each) => ({
            height: each.offsetHeight,
            left: each.offsetLeft,
            top: each.offsetTop,
            width: each.offsetWidth,
          }))
    const paper = cell ? paperIn(cell) : null

    if (!paper) {
      return false
    }

    const target = Number(paper.dataset.thumbnailPage)

    if (extend) {
      // A range reaches from where the choice began: with none, from here.
      if (chosen.size === 0 && shows) {
        onSelectPage(from, PLAIN)
      }

      onSelectPage(target, { range: true, toggle: false })
      bringIntoView(paper, "smooth")
    } else {
      onSelectPage(target, PLAIN)
      onNavigate(target, true)
    }

    cursorRef.current = { pageNumber: target, pages: pagesRef.current }
    paper.focus({ preventScroll: true })

    return true
  }

  // A file's name chooses its every page, and goes to the first under it.
  const selectFile = (
    section: number,
    first: number,
    event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  ) => {
    if (performance.now() - draggedAtRef.current < DRAG_CLICK_GRACE_MS) {
      return
    }

    const modifiers = { range: event.shiftKey, toggle: event.ctrlKey || event.metaKey }

    cursorRef.current = { pageNumber: first, pages: pagesRef.current }
    onSelectPages(pagesOfSection(pagesRef.current, section), modifiers)

    if (!modifiers.range && !modifiers.toggle) {
      onNavigate(first)
    }
  }

  const startDrag = (event: ReactPointerEvent) => {
    const target = event.target as Element
    // A file's name carries the whole file, lifted by that name.
    const heading = target.closest<HTMLElement>("[data-section-header]")
    const wholeFile = heading ? Number(heading.dataset.sectionHeader) : undefined
    const paper = heading
      ? heading.querySelector<HTMLElement>(FILE_HEADING_NAME)
      : target.closest<HTMLElement>("[data-thumbnail-page]")
    const list = listRef.current
    const column = columnRef.current

    if (
      event.button !== 0 ||
      // Its arrow folds the file and its rename and remove act on it: none
      // carries anything.
      target.closest("[data-fold-toggle], [data-file-row-tools]") ||
      !paper ||
      !list ||
      !column ||
      settlingRef.current ||
      // A press while a name is typed places the caret, or ends the edit by
      // leaving the field: the rename it settles is about to replace the
      // pages a drag begun on the same press would be measured against.
      renamed !== null
    ) {
      return
    }

    // A file by the first page under its name.
    const pressed = heading
      ? Number(heading.dataset.runFirst)
      : Number(paper.dataset.thumbnailPage)
    const basis = pagesRef.current
    const keys = keysRef.current
    const keyOf = (pageNumber: number) => keys[pageNumber - 1] ?? pageNumber - 1
    const start = { x: event.clientX, y: event.clientY }
    let moving: number[] | null = null
    let held: ReadonlySet<number> = NO_PAGES
    let movingKeys: ReadonlySet<string> = new Set()
    // The cell the ghost lands on: the pressed page's, or the file's bar.
    let leadKey = ""
    let carried: CarriedPages | null = null
    // Out over the tab strip or another tab's column, where the window answers.
    let carrying = false
    let at: number | null = null
    let point = start
    // Where the landing was last read: the blanks it shows can move the rows
    // under a still pointer, and a release there keeps what is on screen.
    let targeted: { x: number; y: number } | null = null
    let frame = 0

    // Hidden once the drag has opened another tab: its box is then all zeros.
    const beside = () =>
      list.getClientRects().length > 0 &&
      besideColumn(point.x, list.getBoundingClientRect())
    // Read from the column as laid out now — the block where it last landed —
    // and by key, so a preview not yet rendered still reads right.
    const retarget = () => {
      if (!moving) {
        return
      }

      targeted = point

      // The strip runs past the column's edge, and is the way to other tabs.
      const home = beside() && !stripSpotAt(point)

      if (!home && carry && carried) {
        if (!carrying) {
          carrying = true
          setCarriedOut(true)
        }

        carry.move(carried, point)
      } else if (carrying) {
        carrying = false
        setCarriedOut(false)
        carry?.cancel()
      }

      // Cells only: a page leaving fades among them, keyless.
      const cells =
        home && pagesRef.current === basis ? measure((key) => movingKeys.has(key), held) : null
      // Where the block stands, as the flow counts it, by cells: a folded
      // file is one, of many pages. Read against the flow as laid out now,
      // which every file folding to its name has changed under the drag.
      const standing = cells && at !== null ? slotOfPages(cells, at) : null
      const slot = cells ? flowLanding(pointInColumn(column, point), cells, standing) : null
      // Pages stay in their file, and a file moves whole between the others.
      const next =
        cells && slot !== null
          ? landingInFile(basis, moving, pagesBeforeSlot(cells, slot))
          : null

      if (next !== at) {
        at = next
        setDrag({ at, basis, file: wholeFile, moving })
      }
    }
    const edgeScroll = () => {
      const step =
        carrying || list.getClientRects().length === 0
          ? 0
          : columnEdgeStep(point, list.getBoundingClientRect())

      if (step !== 0) {
        list.scrollBy({ top: step })
        retarget()
      }

      frame = requestAnimationFrame(edgeScroll)
    }
    const move = (moved: PointerEvent) => {
      point = { x: moved.clientX, y: moved.clientY }

      if (!moving) {
        if (!exceedsDragThreshold(start, point)) {
          return
        }

        const chosen = wholeFile === undefined && selectionRef.current.has(pressed)

        moving =
          wholeFile !== undefined
            ? pagesOfSection(basis, wholeFile)
            : chosen
              ? [...selectionRef.current].sort((left, right) => left - right)
              : [pressed]
        held = new Set(moving)
        movingKeys = new Set(moving.map((pageNumber) => String(keyOf(pageNumber))))
        // A file lands as its bar, which goes by its first page.
        leadKey = heading ? foldedBarKey(keyOf(pressed)) : String(keyOf(pressed))
        carried = {
          lead: moving.indexOf(pressed),
          pages: moving,
          sizes: moving.map((pageNumber) => {
            const { height, width } = basis[pageNumber - 1]!

            return { height, width }
          }),
          sourceDocumentId: documentId,
        }
        // The block gathers where the pressed page stands, if it may.
        at = landingInFile(
          basis,
          moving,
          pressed - 1 - moving.filter((pageNumber) => pageNumber < pressed).length,
        )

        if (heading && wholeFile !== undefined) {
          onSelectPages(moving, { range: false, toggle: false })
          // The folding primes the slides once it has laid out: from the
          // pages as they stand now, the bars would slide in from far away.
          liftedNameRef.current = { file: wholeFile, top: heading.getBoundingClientRect().top }
        } else {
          if (!chosen) {
            onSelectPage(pressed, { range: false, toggle: false })
          }

          prime()
        }

        setHoles(new Set(moving.map(keyOf)))
        setDrag({ at, basis, file: wholeFile, moving })
        setGhost(
          liftGhost(
            paper,
            moving.length,
            start,
            point,
            // The name alone: its button holds the page count too.
            heading
              ? (paper.querySelector(FILE_HEADING_TITLE)?.textContent ?? "")
              : undefined,
          ),
        )
        frame = requestAnimationFrame(edgeScroll)
      }

      ghostRef.current?.moveTo(point)
      retarget()
    }
    const finish = (commit: boolean) => {
      pressedRef.current = false
      cancelAnimationFrame(frame)
      document.removeEventListener("pointermove", move)
      document.removeEventListener("pointerup", release)
      document.removeEventListener("pointercancel", cancel)
      document.removeEventListener("keydown", escape, true)

      if (!moving) {
        return
      }

      draggedAtRef.current = performance.now()

      if (commit && (targeted?.x !== point.x || targeted.y !== point.y)) {
        retarget()
      }

      if (carrying) {
        // The pages are copied, never taken: this column puts its own back.
        const taken: CarryLanding | null =
          commit &&
          carried &&
          pagesRef.current === basis &&
          !isEditingRef.current()
            ? (carry?.drop(carried, point) ?? null)
            : null

        if (!taken) {
          carry?.cancel()
        }

        at = null
        settlingRef.current = true
        setDrag({ at, basis, file: wholeFile, moving })
        setLanding({
          box: taken ? taken.box : undefined,
          file: wholeFile,
          leadKey,
          onLanded: taken?.landed,
          settled: taken?.settled ?? Promise.resolve(),
        })
        return
      }

      const reorder =
        commit && at !== null && pagesRef.current === basis
          ? orderWithBlockAt(moving, at, basis.length)
          : null
      const changes = reorder?.some((pageNumber, index) => pageNumber !== index + 1) ?? false

      // Otherwise the pages go back where they were and the ghost with them.
      if (!changes) {
        at = null
      }

      settlingRef.current = true
      setDrag({ at, basis, file: wholeFile, moving })
      setLanding({
        file: wholeFile,
        leadKey,
        settled: changes ? onReorderPages(reorder!) : Promise.resolve(),
      })
    }
    const release = (released: PointerEvent) => {
      point = { x: released.clientX, y: released.clientY }
      finish(true)
    }
    const cancel = () => finish(false)
    const escape = (pressedKey: KeyboardEvent) => {
      // A press not yet a drag leaves Esc to its usual owners.
      if (pressedKey.key === "Escape" && moving) {
        // Ahead of the selection's, the clipboard's and the overlay's own Esc:
        // this one ends the drag and nothing else.
        pressedKey.preventDefault()
        pressedKey.stopPropagation()
        finish(false)
      }
    }

    pressedRef.current = true
    document.addEventListener("pointermove", move)
    document.addEventListener("pointerup", release)
    document.addEventListener("pointercancel", cancel)
    document.addEventListener("keydown", escape, true)
  }

  // The page pressed alone only until its click's selection lands. Blanks and
  // pastes go before the first or after the last.
  // Folded, not spread: a select-all can pass the engine's argument limit.
  const menuPages: Iterable<number> =
    menuPage === null ? [] : selectedPages.has(menuPage) ? selectedPages : [menuPage]
  let menuCount = 0
  let menuFirst = Number.POSITIVE_INFINITY
  let menuLast = Number.NEGATIVE_INFINITY

  for (const pageNumber of menuPages) {
    menuCount += 1
    menuFirst = Math.min(menuFirst, pageNumber)
    menuLast = Math.max(menuLast, pageNumber)
  }

  const dragging = drag?.basis === pages && drag.at !== null

  // Each file's name heads its first page, once the document has several.
  const byFile = sections.length > 1
  const titles = new Map(sections.map((section) => [section.id, section.title]))
  const filePages = new Map<number, number>()

  for (const page of pages) {
    if (page.section !== undefined) {
      filePages.set(page.section, (filePages.get(page.section) ?? 0) + 1)
    }
  }
  const moving = new Set(drag?.basis === pages ? drag.moving : [])
  const { blanks, blankAfterCarried } = previewBlanks({
    drag: dragging,
    incoming:
      incomingAt !== null && incoming
        ? { at: incomingAt, joins: incoming.joins, sizes: incoming.carried.sizes }
        : null,
    files: fileLanding?.asFiles
      ? {
          at: fileLanding.at,
          // As the add will lay them out: by the document's choice once it
          // has files, by the reader's last otherwise.
          smartPadding: fileOptions?.smartPadding ?? storedFileOptions().smartPadding,
        }
      : null,
    order,
    padding,
    pages,
    smartPadding: fileOptions?.smartPadding === true,
  })
  const items = flowItems({
    breakAt: incomingAt,
    byFile,
    folded: filesInHand ? new Set(sections.map((section) => section.id)) : foldedFiles,
    held: moving,
    order,
    pages,
  })
  const keyOf = (pageNumber: number) => thumbnailKeys[pageNumber - 1] ?? pageNumber - 1
  const bars = new Map<string, readonly number[]>()

  for (const item of items) {
    if (item.kind === "bar") {
      bars.set(foldedBarKey(keyOf(item.pages[0]!)), item.pages)
    }
  }

  barsRef.current = bars

  const foldedCount = byFile
    ? sections.reduce((count, section) => count + (foldedFiles.has(section.id) ? 1 : 0), 0)
    : 0
  // The way out stands on the blank itself: the option that puts it there is
  // a menu away, under a name the reader has yet to connect with this page.
  const dismissPadding = () => {
    keepFocus()
    onFileOptionsChange({ smartPadding: false })
  }
  const fileHeading = (section: number, first: number, run?: readonly number[]) => {
    const isRenamed = renamed?.section === section && renamed.first === first
    const count = filePages.get(section) ?? 0

    return (
      <FileHeading
        // Folded, what the bar stands for: pages in hand have left it.
        count={run?.length ?? count}
        current={run?.includes(current) === true}
        flipKey={foldedBarKey(keyOf(first))}
        folded={run !== undefined}
        // In hand whole: pages let go into a folded file leave its name up.
        hole={!carriedOut && run?.every((pageNumber) => holes.has(keyOf(pageNumber))) === true}
        // One key folded or not, so the arrow pressed keeps the focus.
        key={`heading-${keyOf(first)}`}
        onFold={(folded) => onFoldFiles([section], folded)}
        onRemove={() => {
          // The heading goes with its file, and a removed element fires no blur.
          keepFocus()
          onRemoveFile(section)
        }}
        onRename={() => setRenaming({ first, pages, section })}
        onRenameDone={(title) => {
          // Enter and Esc take the field away with the caret still in it.
          keepFocus()
          setRenaming(null)

          if (title !== null) {
            onRenameFile(section, title)
          }
        }}
        onSelect={(event) => selectFile(section, first, event)}
        // A document keeps a page: its last file's go no further.
        removeDisabled={count >= pages.length}
        renaming={isRenamed}
        runFirst={first}
        section={section}
        selected={run?.every((pageNumber) => selectedPages.has(pageNumber)) === true}
        title={titles.get(section) ?? ""}
      />
    )
  }


  return (
    <div
      className="flex h-full flex-col"
      data-pages-busy={busy ? "" : undefined}
      // Pages under a stack in hand, these or another tab's, show none of
      // their controls.
      data-pages-dragging={pagesInHand ? "" : undefined}
      data-pages-surface
      ref={surfaceRef}
    >
      <PagesBar
        fileOptions={fileOptions}
        folded={{ count: foldedCount, of: sections.length }}
        onDelete={() => {
          // Refused while an edit runs, and the button keeps its focus.
          if (selectedPages.size > 0 && !isEditingNow()) {
            keepFocus()
            onDeletePage(lowestPage(selectedPages))
          }
        }}
        onFileOptionsChange={onFileOptionsChange}
        onFoldAll={(folded) =>
          onFoldFiles(
            sections.map((section) => section.id),
            folded,
          )
        }
        // Greyed with none chosen, but guarded too: with none chosen
        // `onRotatePages` turns every page.
        onRotate={(degrees) => {
          if (selectedPages.size > 0) {
            onRotatePages(degrees)
          }
        }}
        severalFiles={sections.length > 1}
        targets={{
          count: selectedPages.size,
          first: sheetNumber(lowestPage(selectedPages), padding),
          of: numPages,
        }}
      />
      <div className="relative min-h-0 flex-1" data-sidebar-drop-list>
        <ContextMenu
          onOpenChange={(open) => {
            if (!open) {
              setNativeFallbackPages(null)
              setMenu(null)
              setFileMenu(null)
            }
          }}
          // Off while a file's name is typed: the field keeps the WebView's
          // own cut, copy and paste menu. Also off on macOS unless the native
          // NSMenu popup fell back to the DOM menu.
          disabled={(macOS && !nativeFallback) || renamed !== null}
          // Opened by a press on a page or a file's name alone: elsewhere in
          // the column there is nothing for the entries to act on.
          open={(!macOS || nativeFallback) && (menuPage !== null || menuFile !== null)}
        >
          <ContextMenuTrigger
            render={
              <div
                aria-label={home === "grid" ? t("statusBar.viewModeGrid") : t("sidebar.thumbnails")}
                // Room at the sides for the first of a row's way in to a
                // blank, which stands in the gap before its page.
                className="overlay-scroll-viewport h-full overflow-y-auto overscroll-contain px-6 pt-5 pb-8 outline-none select-none"
                data-slot={home === "grid" ? "page-grid" : "sidebar-thumbnails"}
                data-thumbnail-scroll-root
                onClickCapture={(event) => {
                  // Let a single click act immediately. Only a second click
                  // on the same paper needs the group and position from before.
                  if (home !== "grid" || event.detail !== 1) {
                    return
                  }

                  const paper = (event.target as Element).closest<HTMLElement>(
                    "[data-thumbnail-page]",
                  )

                  firstClick.current = paper
                    ? {
                        paper,
                        pages,
                        restore:
                          selectedPages.size > 1 && selectedPages.has(Number(paper.dataset.thumbnailPage))
                            ? onRestoreGroup
                            : undefined,
                        top: event.currentTarget.scrollTop,
                      }
                    : null
                }}
                onDoubleClick={(event) => {
                  const paper = (event.target as Element).closest<HTMLElement>(
                    "[data-thumbnail-page]",
                  )

                  if (home !== "grid" || !paper || event.ctrlKey || event.metaKey || event.shiftKey) {
                    return
                  }

                  showPeek(paper, true)
                }}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) {
                    onFocusChange(false)
                  }
                }}
                onContextMenu={(event) => {
                  // A name being typed keeps the WebView's own cut, copy and
                  // paste menu; the pages wait for the name to be settled.
                  if (renamed) {
                    if (!isTypingTarget(event.target)) {
                      event.preventDefault()
                    }

                    return
                  }

                  const heading = (event.target as Element).closest<HTMLElement>(
                    "[data-section-header]",
                  )

                  if (heading) {
                    const targetFile = {
                      first: Number(heading.dataset.runFirst),
                      pages,
                      section: Number(heading.dataset.sectionHeader),
                    }

                    if (macOS && !nativeFallback) {
                      event.preventDefault()
                      const fileActions: FileMenuActions = {
                        canPaste,
                        onPaste: (end) => {
                          const run = fileRuns(pages).find(
                            (each) => each.first === targetFile.first,
                          )

                          if (run) {
                            onPastePages(
                              end === "start" ? run.first : run.first + run.count,
                              targetFile.section,
                            )
                          }
                        },
                        onRemove: () => onRemoveFile(targetFile.section),
                        onRename: () => setRenaming(targetFile),
                        onSelect: () =>
                          onSelectPages(pagesOfSection(pages, targetFile.section), {
                            range: false,
                            toggle: false,
                          }),
                        removeDisabled: (filePages.get(targetFile.section) ?? 0) >= numPages,
                      }

                      void popupNativeContextMenu(buildFileMenuItems(fileActions, t))
                        .then((chosen) => {
                          if (chosen && pagesRef.current === targetFile.pages) {
                            runFileMenuAction(chosen, fileActions)
                          }
                        })
                        .catch((error: unknown) => {
                          console.warn("Native file context menu failed:", error)
                          if (pagesRef.current !== targetFile.pages) {
                            return
                          }
                          setNativeFallbackPages(targetFile.pages)
                          setMenu(null)
                          setFileMenu(targetFile)
                        })
                      return
                    }

                    setFileMenu(targetFile)
                    setMenu(null)
                    return
                  }

                  // An insertion gap sits between pages, not on the page beside it.
                  if ((event.target as Element).closest("[data-insert-gap]")) {
                    event.preventDefault()
                    return
                  }

                  // A press on a page's own controls means that page too.
                  const paper = (event.target as Element)
                    .closest("[data-flip-key]")
                    ?.querySelector<HTMLElement>("[data-thumbnail-page]")

                  // Only a page has a menu; elsewhere the WebView's own stays away.
                  if (!paper) {
                    event.preventDefault()
                    return
                  }

                  const pageNumber = Number(paper.dataset.thumbnailPage)

                  onMenuPage(pageNumber)

                  if (macOS && !nativeFallback) {
                    event.preventDefault()
                    const pagesSnapshot = pages
                    const effectivePages = selectedPages.has(pageNumber)
                      ? [...selectedPages]
                      : [pageNumber]
                    let count = 0
                    let first = Number.POSITIVE_INFINITY
                    let last = Number.NEGATIVE_INFINITY

                    for (const page of effectivePages) {
                      count += 1
                      first = Math.min(first, page)
                      last = Math.max(last, page)
                    }

                    const pageActions: PageMenuActions = {
                      canPaste,
                      count,
                      deleteDisabled: count >= numPages,
                      onCopy: () => onCopyPages(effectivePages),
                      onCut: () => onCutPages(effectivePages),
                      onDelete: () => onDeletePage(pageNumber),
                      onExtract: () =>
                        onExtractPages(
                          [...effectivePages].sort((left, right) => left - right),
                        ),
                      onInsertBlank: (side) =>
                        onInsertBlankPage(
                          side === "before" ? first : last + 1,
                          pages[(side === "before" ? first : last) - 1]?.section,
                        ),
                      onPaste: (side) =>
                        onPastePages(
                          side === "before" ? first : last + 1,
                          pages[(side === "before" ? first : last) - 1]?.section,
                        ),
                      onRotate: (degrees) =>
                        onRotatePages(degrees, effectivePages, pagesSnapshot),
                    }

                    void popupNativeContextMenu(buildPageMenuItems(pageActions, t))
                      .then((chosen) => {
                        if (chosen && pagesRef.current === pagesSnapshot) {
                          runPageMenuAction(chosen, pageActions)
                        }
                      })
                      .catch((error: unknown) => {
                        console.warn("Native page context menu failed:", error)
                        if (pagesRef.current !== pagesSnapshot) {
                          return
                        }
                        setNativeFallbackPages(pagesSnapshot)
                        setFileMenu(null)
                        setMenu({ pageNumber, pages: pagesSnapshot })
                      })
                    return
                  }

                  setFileMenu(null)
                  setMenu({ pageNumber, pages })
                }}
                onFocus={() => onFocusChange(true)}
                onKeyDown={(event) => {
                  // A file's name typed in place: Backspace is its own.
                  if (isTypingTarget(event.target)) {
                    return
                  }

                  // Ahead of the button's own click, which would only choose it.
                  const space =
                    event.key === " " && !event.ctrlKey && !event.metaKey &&
                    !event.shiftKey && !event.altKey
                  const paper = (event.target as Element).closest<HTMLElement>(
                    "[data-thumbnail-page]",
                  )

                  if (home === "grid" && space && (paper || event.target === event.currentTarget)) {
                    event.preventDefault()
                    const target = paper ?? cellOf(current)

                    if (!event.repeat && target?.hasAttribute("data-thumbnail-page")) {
                      showPeek(target)
                    }

                    return
                  }

                  if (event.key === "Enter" && onOpen && paper) {
                    event.preventDefault()
                    onOpen(Number(paper.dataset.thumbnailPage))
                    return
                  }

                  if (event.key === "Delete" || event.key === "Backspace") {
                    // None chosen, nothing: as the bar over the pages is grey.
                    if (selectionRef.current.size > 0) {
                      event.preventDefault()
                      // A focused preview leaves with its page, and a removed
                      // element fires no blur: the column keeps the focus instead.
                      event.currentTarget.focus({ preventScroll: true })
                      onDeletePage(lowestPage(selectionRef.current))
                    }

                    return
                  }

                  if (
                    ARROW_KEYS.has(event.key) &&
                    !event.altKey &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    moveChoice(event.key, event.shiftKey)
                  ) {
                    // The column's own scroll would otherwise answer the key too.
                    event.preventDefault()
                  }
                }}
                onPointerDown={startDrag}
                ref={listRef}
                role="navigation"
                // WebKit on macOS never focuses a clicked button; the column takes
                // the focus instead, so the page keys still reach it.
                tabIndex={-1}
              />
            }
          >
            {/* Positioned: the slides read each cell's place off it. As wide as
                its columns, so a short last row starts at the left. */}
            <ThumbnailCellContext.Provider value={fittedCell}>
              <ol
                className={cn(
                  "relative flex",
                  grid ? "mx-auto flex-wrap" : "flex-col items-center",
                )}
                data-thumbnail-columns={columns}
                ref={columnRef}
                style={
                  grid
                    ? {
                        columnGap: THUMBNAIL_GRID_GAP,
                        rowGap: THUMBNAIL_GRID_GAP,
                        width: columns * cell + (columns - 1) * THUMBNAIL_GRID_GAP,
                      }
                    : { rowGap: THUMBNAIL_COLUMN_GAP }
                }
              >
                {/* Flat, so each preview keeps its key among the column's rows. */}
                {(() => {
                  let extraSheets = 0
                  let col = 0
                  let prevHeight = 0
                  let prevReach = 0

                  const advance = (width: number, height: number) => {
                    const paper = thumbnailPaper(
                      dimensionsForRotation(viewRotation, width, height),
                      cell,
                    )

                    col = (col + 1) % columns
                    prevHeight = col === 0 ? 0 : paper.height
                    prevReach = col === 0 ? 0 : insertGapSideReach(cell, paper.width)
                  }

                  const resetRow = () => {
                    col = 0
                    prevHeight = 0
                    prevReach = 0
                  }

                  return [...items, null].flatMap((item) => {
                    const index = item?.index ?? order.length

                    if (index === incomingAt) {
                      extraSheets += incoming!.carried.pages.length + (blankAfterCarried ? 1 : 0)
                    }

                    const holesHere =
                      index === incomingAt ? (
                        <CarriedHoles
                          carryKey={CARRY_KEY}
                          key={CARRY_KEY}
                          rotation={viewRotation}
                          sizes={incoming!.carried.sizes}
                        />
                      ) : null
                    const blankAfterHoles =
                      index === incomingAt && blankAfterCarried ? (
                        <PaddingCell
                          caption={index + extraSheets}
                          key={`padding-${CARRY_KEY}`}
                          label={t("sidebar.paddingPage")}
                          onDismiss={dismissPadding}
                          rotation={viewRotation}
                          sheet={blankAfterCarried}
                        />
                      ) : null

                    if (item === null) {
                      return [holesHere, blankAfterHoles]
                    }

                    // A folded file's pages, and the blanks among them, stand
                    // under its name alone.
                    if (item.kind === "bar") {
                      // A fold hides the file's sheets without renumbering the next file.
                      if (blanks.has(item.pages[item.pages.length - 1]!)) {
                        extraSheets += 1
                      }

                      resetRow()
                      return [
                        holesHere,
                        blankAfterHoles,
                        fileHeading(item.section, item.pages[0]!, item.pages),
                      ]
                    }

                    const { pageNumber } = item
                    const page = pages[pageNumber - 1]!
                    const key = keyOf(pageNumber)
                    const caption = index + 1 + extraSheets
                    const heading =
                      item.heads === undefined ? null : fileHeading(item.heads, pageNumber)
                    // Pages carried in that would join this file stand under its
                    // name, as they will once let go, not over it.
                    const under =
                      heading !== null && holesHere !== null && incoming?.joins === item.heads

                    if (under) {
                      resetRow()
                    }

                    if (holesHere !== null) {
                      for (const size of incoming!.carried.sizes) {
                        advance(size.width, size.height)
                      }

                      if (blankAfterCarried) {
                        advance(blankAfterCarried.width, blankAfterCarried.height)
                      }
                    }

                    if (heading !== null && !under) {
                      resetRow()
                    }

                    const leadHeight = grid && col > 0 ? prevHeight : 0
                    const leadReach = grid && col > 0 ? prevReach : 0

                    advance(page.width, page.height)

                    const blank = blanks.get(pageNumber)

                    if (blank) {
                      extraSheets += 1
                      advance(blank.width, blank.height)
                    }

                    return [
                      under ? heading : null,
                      holesHere,
                      blankAfterHoles,
                      under ? null : heading,
                      <PageCell
                        afterHeading={heading !== null && !under}
                        caption={caption}
                        // A document keeps one page; the backend refuses a delete of them all.
                        deleteDisabled={numPages <= 1}
                        documentId={documentId}
                        flipKey={key}
                        grid={grid}
                        hole={(holes.has(key) && !carriedOut) || arrived.has(key)}
                        intrinsicRotation={page.rotation}
                        isCurrent={current === pageNumber}
                        isCut={cutPages.has(pageNumber)}
                        isLast={pageNumber === numPages}
                        isSelected={selectedPages.has(pageNumber)}
                        key={key}
                        label={pageLabel(caption)}
                        leadHeight={leadHeight}
                        leadReach={leadReach}
                        onAction={act}
                        onInsertBlank={insertBlank}
                        onSelect={select}
                        onToggle={toggle}
                        pageHeight={page.height}
                        pageNumber={pageNumber}
                        pageWidth={page.width}
                        parked={parkedPreviews}
                        renderEpoch={renderEpochs[pageNumber] ?? 0}
                        rotation={viewRotation}
                        signed={page.signed === true}
                      />,
                      blank ? (
                        <PaddingCell
                          caption={caption + 1}
                          key={`padding-${key}`}
                          label={t("sidebar.paddingPage")}
                          onDismiss={dismissPadding}
                          rotation={viewRotation}
                          sheet={blank}
                        />
                      ) : null,
                    ]
                  })
                })()}
              </ol>
            </ThumbnailCellContext.Provider>
          </ContextMenuTrigger>
          {menuPage !== null ? (
            <PageMenuContent
              canPaste={canPaste}
              count={menuCount}
              // A document keeps one page; the backend refuses a delete of them all.
              deleteDisabled={menuCount >= numPages}
              onCopy={() => onCopyPages(menuPages)}
              onCut={() => onCutPages(menuPages)}
              onDelete={() => onDeletePage(menuPage)}
              onExtract={() =>
                onExtractPages([...menuPages].sort((left, right) => left - right))
              }
              onInsertBlank={(side) =>
                onInsertBlankPage(
                  side === "before" ? menuFirst : menuLast + 1,
                  pages[(side === "before" ? menuFirst : menuLast) - 1]?.section,
                )
              }
              onPaste={(side) =>
                onPastePages(
                  side === "before" ? menuFirst : menuLast + 1,
                  pages[(side === "before" ? menuFirst : menuLast) - 1]?.section,
                )
              }
              onRotate={(degrees) => {
                if (menu && pagesRef.current === menu.pages) {
                  onRotatePages(degrees, menuPages, menu.pages)
                }
              }}
            />
          ) : menuFile !== null ? (
            <FileMenuContent
              canPaste={canPaste}
              onPaste={(end) => {
                // The run under the heading pressed, not the file's every page.
                const run = fileRuns(pages).find((each) => each.first === menuFile.first)

                if (run) {
                  onPastePages(
                    end === "start" ? run.first : run.first + run.count,
                    menuFile.section,
                  )
                }
              }}
              onRemove={() => onRemoveFile(menuFile.section)}
              onRename={() => setRenaming(menuFile)}
              onSelect={() =>
                onSelectPages(pagesOfSection(pages, menuFile.section), {
                  range: false,
                  toggle: false,
                })
              }
              // A document keeps a page; the last file's go no further.
              removeDisabled={(filePages.get(menuFile.section) ?? 0) >= numPages}
            />
          ) : null}
          {ghost ? (
            <PageDragGhost
              count={ghost.count}
              grip={ghost.grip}
              key={ghost.id}
              paper={ghost.paper}
              point={ghost.point}
              ref={ghostRef}
            />
          ) : null}
        </ContextMenu>
        <OverlayScrollbars viewportRef={listRef} />
        <PagesDropTarget
          asFiles={fileLanding?.asFiles ?? true}
          flowRef={columnRef}
          grid={grid}
          label={
            home !== "grid"
              ? undefined
              : fileDrop === "over" && fileLanding
                ? fileLanding.asFiles
                  ? t("sidebar.dropAsFile", { count: draggedFileCount || 1 })
                  : t("sidebar.dropInsertPages", { page: sheetNumber(fileLanding.at + 1, padding) })
                : t("sidebar.dropFiles")
          }
          slot={fileLanding?.slot ?? null}
        />
      </div>
      {peek && peek.pages === pages && active ? (
        <PagePeek
          caption={sheetNumber(peek.pageNumber, padding)}
          documentId={documentId}
          onDismiss={() => setPeek(null)}
          page={pages[peek.pageNumber - 1]!}
          pageNumber={peek.pageNumber}
          renderEpoch={renderEpochs[peek.pageNumber] ?? 0}
          source={peek.source}
        />
      ) : null}
    </div>
  )
})

/**
 * The blank pages a Save As will add, by the page each follows: the engine's
 * own while the pages stand still, and while some are in hand, where a drop
 * there would leave them — laid out by the engine's rule over the order shown.
 * Pages another tab is carrying in are no pages yet: a blank after them is
 * said apart.
 */
function previewBlanks({
  drag,
  files,
  incoming,
  order,
  padding,
  pages,
  smartPadding,
}: {
  /** Pages are in hand, each staying in its file. */
  drag: boolean
  /** Files held over the pages, which would land after page `at`. */
  files: { at: number; smartPadding: boolean } | null
  incoming: { at: number; joins?: number; sizes: CarriedPages["sizes"] } | null
  order: number[]
  padding: readonly PaddingSheet[]
  pages: PdfPageInfo[]
  smartPadding: boolean
}): { blankAfterCarried: PaddingSheet | null; blanks: Map<number, PaddingSheet> } {
  const sheetAfter = (pageNumber: number): [number, PaddingSheet] => {
    const { height, width } = pages[pageNumber - 1]!

    return [pageNumber, { after: pageNumber, height, width }]
  }

  if (drag) {
    const files = order.map((pageNumber) => pages[pageNumber - 1]!.section)

    return {
      blankAfterCarried: null,
      blanks: new Map(
        smartPadding ? paddingPositions(files).map((index) => sheetAfter(order[index]!)) : [],
      ),
    }
  }

  if (incoming) {
    const carried = incoming.sizes.length
    const files = [
      ...pages.slice(0, incoming.at).map((page) => page.section),
      ...incoming.sizes.map(() => incoming.joins),
      ...pages.slice(incoming.at).map((page) => page.section),
    ]
    const blanks = new Map<number, PaddingSheet>()
    let blankAfterCarried: PaddingSheet | null = null

    for (const index of smartPadding ? paddingPositions(files) : []) {
      if (index < incoming.at) {
        blanks.set(...sheetAfter(index + 1))
      } else if (index >= incoming.at + carried) {
        blanks.set(...sheetAfter(index - carried + 1))
      } else {
        // The block is one file's throughout: only its last page can close it.
        const { height, width } = incoming.sizes[carried - 1]!

        blankAfterCarried = { after: incoming.at, height, width }
      }
    }

    return { blankAfterCarried, blanks }
  }

  if (files) {
    const sections = pages.map((page) => page.section)

    return {
      blankAfterCarried: null,
      blanks: new Map(
        files.smartPadding
          ? paddingAroundDropped(sections, files.at).map((index) => sheetAfter(index + 1))
          : [],
      ),
    }
  }

  return {
    blankAfterCarried: null,
    blanks: new Map(padding.map((sheet) => [sheet.after, sheet] as const)),
  }
}
