import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { ChevronRight, FileText, Plus } from "lucide-react"
import { useTranslation } from "react-i18next"

import {
  FILE_ROW_CLASS,
  FILE_ROW_NAME_CLASS,
  FileRowCount,
  FileRowTools,
} from "@/components/FileRow"
import { FileTitleEditor } from "@/components/FileTitleEditor"
import { PaddingDismiss } from "@/components/PaddingDismiss"
import { PageBar, PageCheckbox, type PageAction } from "@/components/PageCardControls"
import { DragHole } from "@/components/PageDragGhost"
import { HintTooltip } from "@/components/HintTooltip"
import { PdfThumbnail } from "@/components/PdfThumbnail"
import { PageSignatureMark } from "@/components/SignatureBadge"
import { dropEdgeOrigin, SidebarDropEdge } from "@/components/SidebarFileDrop"
import { useNearViewport } from "@/hooks/useNearViewport"
import { useSidebarDrop, useSidebarDropPoint } from "@/hooks/useSidebarDrop"
import { useThumbnailCell } from "@/hooks/useThumbnailCell"
import { insertGapLayout } from "@/lib/insertGap"
import type { CarriedPages } from "@/lib/pageCarry"
import { flowCells } from "@/lib/pageDrag"
import type { ParkedPreviews } from "@/lib/parkedPreviews"
import type { PaddingSheet } from "@/lib/padding"
import { dimensionsForRotation } from "@/lib/pdf"
import type { SelectionModifiers } from "@/lib/thumbnailSelection"
import { cn } from "@/lib/utils"
import { THUMBNAIL_CAPTION_HEIGHT, thumbnailPaper } from "@/lib/viewMode"

// A column shows a handful of pages; keeping pixels further out than a few
// screens would hold a long document's every preview for one scroll through.
const RETAIN_MARGIN = "1500px 0px"

// Each page's controls bring their hints and a checkbox: those of every page
// out to the pixels kept, 57 at three columns, were half of what widening the
// sidebar cost. A row beyond the view is enough to have them there before the
// pointer.
const CONTROLS_MARGIN = "320px 0px"

/** The name of a file's pages under one heading: the handle a press chooses
    the file by, a drag carries it by, and a folded file's ghost lands on. */
export const FILE_HEADING_NAME = "[data-slot='pages-file-heading']"
export const FILE_HEADING_TITLE = "[data-slot='pages-file-name']"

/** The flip key of a folded file's bar, by the preview key of its first page. */
export function foldedBarKey(firstKey: number) {
  return `fold-${firstKey}`
}

/** While a file drag offers the sidebar, an edge around the pages and, once
    the drag is over the sidebar, a bar where the files would go. What a drop
    does is said in the bar over the pages, where it covers none of them. */
export function PagesDropTarget({
  asFiles = true,
  flowRef,
  grid,
  label,
  slot,
}: {
  /** True at a file boundary (adds as separate file(s)); false between two
      pages of one file (inserts pages into that file). */
  asFiles?: boolean
  flowRef: RefObject<HTMLOListElement | null>
  /** Whether the pages stand in rows of several, not down one column. */
  grid: boolean
  /** What a drop does, said over the page grid's foot: the grid has no
      sidebar foot of its own to say it in. */
  label?: string
  /** The cell of the flow the files would go in front of, as the pages
      worked it out; the flow's length for after the last. */
  slot: number | null
}) {
  const drop = useSidebarDrop()

  return (
    <SidebarDropEdge>
      {drop === "over" && slot !== null ? (
        <DropMarker asFiles={asFiles} flowRef={flowRef} grid={grid} slot={slot} />
      ) : null}
      {label ? (
        <p
          className="absolute inset-x-0 bottom-3 grid place-items-center px-3"
          data-slot="grid-drop-hint"
        >
          <span
            className={cn(
              "max-w-full truncate rounded-full border bg-background/90 px-3 py-1 text-xs font-medium shadow-sm",
              drop === "over" ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {label}
          </span>
        </p>
      ) : null}
    </SidebarDropEdge>
  )
}

/** The bar between the pages the files would go between, drawn over the flow
    in the drop target's own space. Placed again as the point moves or the
    flow scrolls under it, re-rendering nothing else. */
function DropMarker({
  asFiles,
  flowRef,
  grid,
  slot,
}: {
  asFiles: boolean
  flowRef: RefObject<HTMLOListElement | null>
  grid: boolean
  slot: number
}) {
  // Read for the scroll an edge brings, which moves the cells under it.
  const point = useSidebarDropPoint()
  const markerRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<{
    height: number
    left: number
    top: number
    vertical: boolean
    width: number
  } | null>(null)

  useLayoutEffect(() => {
    const flow = flowRef.current
    const host = markerRef.current?.parentElement

    if (!flow || !host) {
      setBox(null)
      return
    }

    // By cells, which the marker stands between: the drop itself counts
    // pages, a folded file's name being one cell of many.
    const cells = flowCells(flow, () => false)
    const landing = cells[Math.min(slot, cells.length - 1)]

    if (!landing) {
      setBox(null)
      return
    }

    // In the middle of the flow's own gap, off the cell's edge rather than the
    // paper's: a portrait paper stands inside its square, a caption below it.
    const cell = landing.element
    const style = getComputedStyle(flow)
    const edge = cell.getBoundingClientRect()
    const paper = (cell.querySelector("[data-thumbnail-page]") ?? cell).getBoundingClientRect()
    const origin = dropEdgeOrigin(host)
    const after = slot >= cells.length
    const heading =
      !after && asFiles && cell.previousElementSibling?.matches("[data-section-header]")
        ? cell.previousElementSibling.getBoundingClientRect()
        : null

    if (heading) {
      const half = parseFloat(style.rowGap) / 2 || 0

      setBox({
        height: 3,
        left: heading.left - origin.left,
        top: heading.top - half - origin.top - 1.5,
        vertical: false,
        width: heading.width,
      })
    } else if (grid && !landing.bar) {
      // A folded file's name is a row of its own, whatever stands around it.
      const half = parseFloat(style.columnGap) / 2 || 0
      const thickness = asFiles ? 3 : 2

      setBox({
        height: paper.height,
        left: (after ? edge.right + half : edge.left - half) - origin.left - thickness / 2,
        top: paper.top - origin.top,
        vertical: true,
        width: thickness,
      })
    } else {
      const half = parseFloat(style.rowGap) / 2 || 0
      const thickness = asFiles ? 3 : 2

      setBox({
        height: thickness,
        left: paper.left - origin.left,
        top: (after ? edge.bottom + half : edge.top - half) - origin.top - thickness / 2,
        vertical: false,
        width: paper.width,
      })
    }
  }, [asFiles, flowRef, grid, point, slot])

  return (
    <div
      className={cn(
        "absolute",
        asFiles
          ? "rounded-full bg-primary"
          : box?.vertical
            ? "border-l-2 border-dashed border-primary"
            : "border-t-2 border-dashed border-primary",
      )}
      data-drop-mode={asFiles ? "files" : "pages"}
      data-testid="pages-drop-marker"
      hidden={box === null}
      ref={markerRef}
      style={
        box ? { height: box.height, left: box.left, top: box.top, width: box.width } : undefined
      }
    />
  )
}

/** Where another document's pages will stand, one hole each, keyed apart from
    every page; a fragment, so each is a cell of the flow's own. Turned as
    this view turns its pages, which the copies take on, not as the source's. */
export function CarriedHoles({
  carryKey,
  rotation,
  sizes,
}: {
  carryKey: string
  rotation: number
  sizes: CarriedPages["sizes"]
}) {
  const { cell } = useThumbnailCell()

  return sizes.map((size, index) => {
    const paper = thumbnailPaper(dimensionsForRotation(rotation, size.width, size.height), cell)

    return (
      <li className="relative" data-flip-key={`${carryKey}${index}`} key={index}>
        <div
          style={{
            height: `calc(${cell}px + ${THUMBNAIL_CAPTION_HEIGHT})`,
            width: cell,
          }}
        />
        <DragHole height={paper.height} width={paper.width} />
      </li>
    )
  })
}

/** A blank page a Save As will add, where it will add it: white paper with a
    dashed edge, no page of the document's own, so nothing to choose or drag,
    and on it the way to save without such pages.
    No flip key, so a drop counts it no cell. */
export function PaddingCell({
  caption,
  label,
  onDismiss,
  rotation,
  sheet,
}: {
  caption: number
  label: string
  onDismiss: () => void
  rotation: number
  sheet: PaddingSheet
}) {
  const { cell } = useThumbnailCell()
  const paper = thumbnailPaper(dimensionsForRotation(rotation, sheet.width, sheet.height), cell)

  return (
    <li className="flex flex-col items-center" data-padding-after={sheet.after}>
      <div
        className="grid place-items-center"
        style={{ height: cell, width: cell }}
      >
        <HintTooltip label={label}>
          <div
            aria-label={label}
            className="grid place-items-center border-2 border-dashed border-muted-foreground/40 bg-white p-1"
            role="group"
            style={{ height: paper.height, width: paper.width }}
          >
            <PaddingDismiss onDismiss={onDismiss} />
          </div>
        </HintTooltip>
      </div>
      <span
        className="flex items-end font-mono text-xs text-muted-foreground tabular-nums"
        style={{ height: THUMBNAIL_CAPTION_HEIGHT }}
      >
        {caption}
      </span>
    </li>
  )
}

/**
 * The name over a file's pages, in a document of several, as the outline's
 * row for the file: a press chooses the file, a drag carries it whole, every
 * file folded to its name meanwhile, its arrow folds the pages away under it,
 * and its count gives way to rename and remove under the pointer. Folded, it
 * is a cell of the flow that stands for the pages — a bar a drop lands above
 * or below.
 */
export function FileHeading({
  count,
  current,
  flipKey,
  folded,
  hole,
  onFold,
  onRemove,
  onRename,
  onRenameDone,
  onSelect,
  removeDisabled,
  renaming,
  runFirst,
  section,
  selected,
  title,
}: {
  /** The file's pages. */
  count: number
  /** Folded over the page being read. */
  current: boolean
  flipKey: string
  folded: boolean
  /** Folded and in hand: its place shows where the file will land. */
  hole: boolean
  onFold: (folded: boolean) => void
  onRemove: () => void
  onRename: () => void
  onRenameDone: (title: string | null) => void
  onSelect: (event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => void
  /** A document keeps a page: its last file's go no further. */
  removeDisabled: boolean
  renaming: boolean
  /** The first page under the name. */
  runFirst: number
  section: number
  /** Folded, with every page under the name chosen. */
  selected: boolean
  title: string
}) {
  const { t } = useTranslation()
  const nameRef = useRef<HTMLSpanElement>(null)
  const foldLabel = t(folded ? "sidebar.unfoldItem" : "sidebar.foldItem", { name: title })

  return (
    <li
      // No flip key while its pages show: a heading is no page, and a drop
      // counts none. Nothing in hand lands on a name, so under a drag it
      // neither lights up nor offers its tools.
      className="relative w-full basis-full in-data-[pages-dragging]:pointer-events-none"
      data-flip-bar={folded ? "" : undefined}
      data-flip-key={folded ? flipKey : undefined}
      data-run-first={runFirst}
      data-section-header={section}
    >
      {/* Faded rather than hidden, as a page in hand is: a hidden button
          would give up its focus, and the flow's keys with it. */}
      <div
        className={cn(
          FILE_ROW_CLASS,
          hole && "opacity-0",
          selected && "bg-primary/10 ring-1 ring-primary hover:bg-primary/15",
        )}
      >
        <button
          aria-expanded={!folded}
          aria-label={foldLabel}
          className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          data-fold-toggle
          onClick={() => onFold(!folded)}
          type="button"
        >
          <ChevronRight className={cn("size-3.5 transition-transform", !folded && "rotate-90")} />
        </button>
        {renaming ? (
          <FileTitleEditor label={t("sidebar.fileName")} onDone={onRenameDone} title={title} />
        ) : (
          <HintTooltip
            label={title}
            side="right"
            // Only a name the column cut short has more to say.
            cutShort={nameRef}
          >
            <button
              aria-current={current ? "page" : undefined}
              aria-pressed={folded ? selected : undefined}
              className={cn(FILE_ROW_NAME_CLASS, "cursor-grab")}
              data-slot="pages-file-heading"
              onClick={onSelect}
              onDoubleClick={onRename}
              type="button"
            >
              <FileText
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground",
                  current && "text-primary",
                )}
              />
              <span className="truncate" data-slot="pages-file-name" ref={nameRef}>
                {title}
              </span>
              <FileRowCount count={count} slot="pages-file-count" />
            </button>
          </HintTooltip>
        )}
        {renaming ? null : (
          <FileRowTools
            name={title}
            onRemove={onRemove}
            onRename={onRename}
            removeDisabled={removeDisabled}
            slot="pages-file"
          />
        )}
      </div>
      {hole ? (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 rounded border-2 border-dashed border-primary/60 bg-primary/5"
        />
      ) : null}
    </li>
  )
}

/** A blank page's way in, spanning the gap between pages — vertical across a
    row, horizontal down one column: hovering anywhere in the gap reveals a
    page-sized dashed line with a plus in the middle. */
function InsertGap({
  afterHeading = false,
  caption,
  grid,
  leadHeight = 0,
  leadReach = 0,
  onInsert,
  paperHeight,
  paperWidth,
  side,
}: {
  afterHeading?: boolean
  caption: number
  grid: boolean
  leadHeight?: number
  leadReach?: number
  onInsert: () => void
  paperHeight: number
  paperWidth: number
  side: "before" | "after"
}) {
  const { cell } = useThumbnailCell()
  const { t } = useTranslation()
  const plusRef = useRef<HTMLSpanElement>(null)
  const label = t(side === "before" ? "pageEdit.insertBefore" : "pageEdit.insertAfter", {
    pageNumber: caption,
  })
  const layout = insertGapLayout({
    afterHeading,
    cell,
    grid,
    leadHeight,
    leadReach,
    paperHeight,
    paperWidth,
    side,
  })

  return (
    <div
      className="absolute z-10 in-data-[pages-dragging]:hidden"
      data-page-control
      style={
        layout.horizontal
          ? {
              bottom: layout.bottom,
              height: layout.height,
              left: 0,
              right: 0,
              top: layout.top,
            }
          : {
              height: layout.height,
              left: layout.left,
              right: layout.right,
              top: layout.top,
              width: layout.width,
            }
      }
    >
      {/* Anchor to the centered plus rather than the full gap box so the hint
          sits beside the icon even in tall grid cells or asymmetric gaps. */}
      <HintTooltip anchor={plusRef} label={label}>
        <button
          aria-label={label}
          className="group/insert relative block size-full cursor-pointer opacity-0 outline-none transition-opacity hover:opacity-100 focus-visible:opacity-100 in-data-[pages-busy]:cursor-wait"
          data-insert-gap={side}
          onClick={onInsert}
          type="button"
        >
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute flex items-center gap-1",
              layout.horizontal
                ? "left-1/2 -translate-x-1/2 -translate-y-1/2"
                : "inset-y-0 -translate-x-1/2 flex-col",
            )}
            data-insert-guide
            style={
              layout.horizontal
                ? { top: layout.guideTop, width: layout.guideWidth }
                : { left: layout.guideLeft }
            }
          >
            <span
              className={cn(
                "flex-1 border-dashed border-primary/60",
                layout.horizontal ? "border-t-2" : "border-l-2",
              )}
            />
            <span
              className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground shadow-sm group-focus-visible/insert:ring-2 group-focus-visible/insert:ring-ring/50"
              data-insert-plus
              ref={plusRef}
            >
              <Plus className="size-3.5" />
            </span>
            <span
              className={cn(
                "flex-1 border-dashed border-primary/60",
                layout.horizontal ? "border-t-2" : "border-l-2",
              )}
            />
          </span>
        </button>
      </HintTooltip>
    </div>
  )
}

/** Memoised on primitives alone, so the reader's page moving re-renders the
    two previews it moves between, not the flow. */
export const PageCell = memo(function PageCell({
  afterHeading = false,
  caption,
  deleteDisabled,
  documentId,
  flipKey,
  grid,
  hole,
  intrinsicRotation,
  isCurrent,
  isCut,
  isLast,
  isSelected,
  label,
  leadHeight = 0,
  leadReach = 0,
  onAction,
  onInsertBlank,
  onSelect,
  onToggle,
  pageHeight,
  pageNumber,
  pageWidth,
  parked,
  renderEpoch,
  rotation,
  signed,
}: {
  /** Whether a file heading sits directly above this cell. */
  afterHeading?: boolean
  caption: number
  deleteDisabled: boolean
  documentId: number
  flipKey: number
  /** Whether the pages stand in rows of several, not down one column. */
  grid: boolean
  /** The page is in hand: its place shows where it will land. */
  hole: boolean
  intrinsicRotation: number
  isCurrent: boolean
  isCut: boolean
  /** The last page also offers a blank after it. */
  isLast: boolean
  isSelected: boolean
  label: string
  /** Paper height of the preceding cell in the same row, or 0 at row start. */
  leadHeight?: number
  /** Empty margin beside the preceding cell's paper in the same row, or 0. */
  leadReach?: number
  onAction: (pageNumber: number, action: PageAction) => void
  /** A blank before the page, or after it from the last page's gap. */
  onInsertBlank: (pageNumber: number, side: "before" | "after") => void
  onSelect: (pageNumber: number, modifiers: SelectionModifiers) => void
  /** The page's checkbox: into the choice or out of it. */
  onToggle: (pageNumber: number) => void
  pageHeight: number
  pageNumber: number
  pageWidth: number
  parked: ParkedPreviews
  renderEpoch: number
  rotation: number
  signed: boolean
}) {
  const itemRef = useRef<HTMLLIElement>(null)
  const nearView = useNearViewport(itemRef, RETAIN_MARGIN, {
    initiallyNear: parked.has(flipKey),
    retainHidden: true,
  })
  const inView = useNearViewport(itemRef, CONTROLS_MARGIN)
  // A focused control stays however far the pages scroll from it: unmounting
  // it would drop keyboard focus back to the start of the document.
  const [focusWithin, setFocusWithin] = useState(false)
  const { cell } = useThumbnailCell()
  const paper = thumbnailPaper(dimensionsForRotation(rotation, pageWidth, pageHeight), cell)
  const showControls = inView || focusWithin
  const focusPaper = useRef(false)

  useLayoutEffect(() => {
    if (focusPaper.current) {
      focusPaper.current = false
      itemRef.current?.querySelector("button")?.focus({ preventScroll: true })
    }
  }, [showControls])

  // A control hidden or removed under focus may send no blur. Check again as
  // the page leaves the view, where a stale flag would keep its controls.
  useEffect(() => {
    if (!inView && focusWithin && !itemRef.current?.contains(document.activeElement)) {
      setFocusWithin(false)
    }
  }, [focusWithin, inView])

  // Leave the real hit box and tab stop for reveals, drops and keyboard
  // navigation. Renumbering distant pages then touches no canvas or caption.
  if (!nearView && !showControls) {
    return (
      <li
        className="relative grid place-items-center"
        data-cut={isCut ? "" : undefined}
        data-flip-key={flipKey}
        ref={itemRef}
        style={{ gridTemplateRows: `${cell}px ${THUMBNAIL_CAPTION_HEIGHT}`, width: cell }}
      >
        <button
          aria-current={isCurrent ? "page" : undefined}
          aria-label={label}
          aria-pressed={isSelected}
          className={hole ? "block scroll-mt-5 opacity-0" : "block scroll-mt-5 bg-white shadow-md"}
          data-rotation={rotation}
          data-thumbnail-page={pageNumber}
          onClick={(event) =>
            onSelect(pageNumber, {
              range: event.shiftKey,
              toggle: event.ctrlKey || event.metaKey,
            })
          }
          onFocus={() => {
            focusPaper.current = true
            setFocusWithin(true)
          }}
          style={paper}
          type="button"
        />
        {hole ? <DragHole height={paper.height} width={paper.width} /> : null}
      </li>
    )
  }

  return (
    <li
      className="relative"
      data-flip-key={flipKey}
      onBlur={(event) => {
        // Leaving the window blurs with no `relatedTarget` but keeps
        // `activeElement`, and focus comes back to the same control.
        if (
          !event.currentTarget.contains(event.relatedTarget) &&
          !event.currentTarget.contains(document.activeElement)
        ) {
          setFocusWithin(false)
        }
      }}
      onFocus={() => setFocusWithin(true)}
      ref={itemRef}
    >
      {/* Faded rather than hidden: a hidden button would give up its focus,
          and the flow's keys with it. */}
      <div className={cn(hole && "opacity-0")}>
        <PdfThumbnail
          caption={caption}
          cellOverlay={
            showControls ? (
              <PageBar
                caption={caption}
                deleteDisabled={deleteDisabled}
                itemKey={pageNumber}
                onAction={onAction}
              />
            ) : null
          }
          documentId={documentId}
          intrinsicRotation={intrinsicRotation}
          isCurrent={isCurrent}
          isCut={isCut}
          isSelected={isSelected}
          label={label}
          mark={signed ? <PageSignatureMark /> : undefined}
          onSelect={onSelect}
          overlay={
            showControls ? (
              <PageCheckbox
                caption={caption}
                isSelected={isSelected}
                itemKey={pageNumber}
                onToggle={onToggle}
              />
            ) : null
          }
          pageHeight={pageHeight}
          pageNumber={pageNumber}
          pageWidth={pageWidth}
          parkKey={flipKey}
          parked={parked}
          renderEpoch={renderEpoch}
          retainBitmap={nearView}
          rotation={rotation}
        />
      </div>
      {showControls ? (
        <>
          <InsertGap
            afterHeading={afterHeading}
            caption={caption}
            grid={grid}
            leadHeight={leadHeight}
            leadReach={leadReach}
            onInsert={() => onInsertBlank(pageNumber, "before")}
            paperHeight={paper.height}
            paperWidth={paper.width}
            side="before"
          />
          {isLast ? (
            <InsertGap
              caption={caption}
              grid={grid}
              onInsert={() => onInsertBlank(pageNumber, "after")}
              paperHeight={paper.height}
              paperWidth={paper.width}
              side="after"
            />
          ) : null}
        </>
      ) : null}
      {hole ? <DragHole height={paper.height} width={paper.width} /> : null}
    </li>
  )
})
