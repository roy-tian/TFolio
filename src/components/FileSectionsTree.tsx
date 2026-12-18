import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react"
import { ChevronRight, FileText } from "lucide-react"
import { useTranslation } from "react-i18next"

import { BookmarkItems, type DraftBookmark } from "@/components/BookmarkList"
import {
  FILE_ROW_CLASS,
  FILE_ROW_NAME_CLASS,
  FileRowCount,
  FileRowTools,
} from "@/components/FileRow"
import { FileTitleEditor } from "@/components/FileTitleEditor"
import { HintTooltip } from "@/components/HintTooltip"
import { OverlayScrollbars } from "@/components/OverlayScrollbars"
import {
  buildFileMenuItems,
  FileMenuContent,
  runFileMenuAction,
  type FileMenuActions,
} from "@/components/PageContextMenu"
import { dropEdgeOrigin, SidebarDropEdge } from "@/components/SidebarFileDrop"
import { OutlineBar } from "@/components/SidebarPanelTools"
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu"
import type { CurrentPage } from "@/hooks/useCurrentPage"
import { useFollowOutlineRow } from "@/hooks/useFollowCurrentPage"
import { useListDrag } from "@/hooks/useListDrag"
import {
  OutlineActiveContext,
  useDerivedOutlineActive,
  useOutlineActive,
  useOutlineActiveKey,
  type OutlineActive,
} from "@/hooks/useOutlineActive"
import {
  useDropEdgeScroll,
  useSidebarDrop,
  useSidebarDropPoint,
  type SidebarFileDropLanding,
} from "@/hooks/useSidebarDrop"
import {
  activeFileOutlineTarget,
  bookmarkInsertPath,
  bookmarkParentKey,
  fileFoldKey,
  fileRunKey,
  foldableBookmarks,
  foldAllOf,
  sectionOutlineKey,
  toggledFold,
  unfoldBookmarkAncestors,
  type OutlineFolds,
} from "@/lib/outlineFolds"
import { DRAG_CLICK_WINDOW, dropGapForRow } from "@/lib/pageDrag"
import { popupNativeContextMenu } from "@/lib/nativeMenu"
import { sheetNumber, type PaddingSheet } from "@/lib/padding"
import { fileRuns, type FileRun } from "@/lib/pageSections"
import type { PdfPageInfo, PdfSection } from "@/lib/pdf"
import { isMacOS } from "@/lib/platform"
import { cn } from "@/lib/utils"

export type FileSectionsTreeHandle = {
  /** How many pages come before files let go at `point` on screen, between
      two of the runs listed; null for after the last. */
  fileDropSlot: (point: { x: number; y: number }) => SidebarFileDropLanding | null
}

type FileSectionsTreeProps = {
  active: boolean
  busy?: boolean
  canPaste: boolean
  currentPage: CurrentPage
  /** The files folded to their names, and their bookmarks folded, by key. */
  folds: OutlineFolds
  onAddBookmark: (
    sectionId: number,
    path: number[],
    pageNumber: number,
    title: string,
    parentKey: string,
  ) => void
  onDeleteBookmark: (sectionId: number, path: number[], parentKey: string, index: number) => void
  onFoldsChange: (folds: OutlineFolds) => void
  /** A file dragged among the others: its pages go, whole, in front of
      1-based page `before`, or to the end. */
  onMove: (sectionId: number, before: number | null) => void
  onNavigate: (pageNumber: number) => void
  /** The pages on the clipboard pasted into a file, in front of 1-based
      page `index`. */
  onPaste: (sectionId: number, index: number) => void
  onRemove: (sectionId: number) => void
  onRename: (sectionId: number, title: string) => void
  onRenameBookmark: (sectionId: number, path: number[], title: string, previous: string) => void
  padding: readonly PaddingSheet[]
  pages: PdfPageInfo[]
  ref?: Ref<FileSectionsTreeHandle>
  sections: PdfSection[]
}

const bookmarkOfTarget = (target: string | null) =>
  target?.startsWith("bookmark:") ? target.slice("bookmark:".length) : null

/** The runs down the list, each by its name's row (not its bookmarks below)
    and the page it starts on, 1-based. */
function runRows(list: HTMLUListElement) {
  return Array.from(list.querySelectorAll<HTMLElement>(":scope > li[data-run-first]"), (item) => {
    const { height, top } = (
      item.querySelector("[data-slot='file-section-row']") ?? item
    ).getBoundingClientRect()

    return { first: Number(item.dataset.runFirst), height, item, top }
  })
}

/** Which run files let go at `y` go in front of, or null for after the last. */
function runLanding(list: HTMLUListElement, y: number | null) {
  const rows = runRows(list)
  const before = y === null ? rows.length : dropGapForRow(y, rows)

  return { before: rows[before] ?? null, rows }
}

/**
 * A document of several files, each under its name with its own bookmarks:
 * the outline a Save As writes, one bookmark per run of a file's pages, the
 * file's own beneath its first. A name is where that run's first page stands;
 * a file can be renamed, removed, or dragged among the others, every file
 * folded to its name meanwhile. A row ends on how many pages it holds, which
 * give their place to its rename and remove buttons under the pointer.
 */
export function FileSectionsTree({
  active,
  busy = false,
  canPaste,
  currentPage,
  folds,
  onAddBookmark,
  onDeleteBookmark,
  onFoldsChange,
  onMove,
  onNavigate,
  onPaste,
  onRemove,
  onRename,
  onRenameBookmark,
  padding,
  pages,
  ref,
  sections,
}: FileSectionsTreeProps) {
  const { t } = useTranslation()
  const navRef = useRef<HTMLElement>(null)
  const [editingState, setEditingState] = useState<{
    key: string
    sections: PdfSection[]
  } | null>(null)
  const [draftState, setDraftState] = useState<{
    pageNumber: number
    pages: PdfPageInfo[]
    path: number[]
    sectionId: number
    sections: PdfSection[]
  } | null>(null)
  const editing = editingState && editingState.sections === sections ? editingState.key : null
  const draft =
    draftState && draftState.sections === sections && draftState.pages === pages
      ? draftState
      : null
  const setEditing = useCallback(
    (key: string | null) => {
      if (key !== null) {
        setDraftState(null)
      }
      setEditingState(key === null ? null : { key, sections })
    },
    [sections],
  )
  const listRef = useRef<HTMLUListElement>(null)
  const drop = useSidebarDrop()

  useDropEdgeScroll(navRef)

  useImperativeHandle(
    ref,
    () => ({
      fileDropSlot: (point) => {
        const list = listRef.current
        const before = list ? runLanding(list, point.y).before : null

        return before ? { asFiles: true, at: before.first - 1 } : null
      },
    }),
    [],
  )
  const draggedAtRef = useRef(0)
  const runs = useMemo(() => fileRuns(pages), [pages])
  const files = useMemo(
    () => new Map(sections.map((section) => [section.id, section])),
    [sections],
  )
  const startAdd = useCallback(() => {
    if (busy || draft !== null) {
      return
    }

    const pageNumber = currentPage.get()
    const sectionId = pages[pageNumber - 1]?.section
    const section = sectionId === undefined ? undefined : files.get(sectionId)

    if (!section || sectionId === undefined) {
      return
    }

    const path = bookmarkInsertPath(section.outline, pageNumber)
    const unfolded = unfoldBookmarkAncestors(
      folds,
      sectionOutlineKey(sectionId),
      path,
      sectionId,
    )

    if (unfolded !== folds) {
      onFoldsChange(unfolded)
    }

    setEditingState(null)
    setDraftState({ pageNumber, pages, path, sectionId, sections })
  }, [busy, currentPage, draft, files, folds, onFoldsChange, pages, sections])
  const commitDraft = useCallback(
    (title: string | null) => {
      const current = draft

      setDraftState(null)

      if (!current || title === null || title.trim() === "") {
        return
      }

      onAddBookmark(
        current.sectionId,
        current.path,
        current.pageNumber,
        title.trim(),
        bookmarkParentKey(sectionOutlineKey(current.sectionId), current.path),
      )
    },
    [draft, onAddBookmark],
  )
  const filePages = useMemo(() => {
    const counts = new Map<number, number>()

    for (const run of runs) {
      counts.set(run.section, (counts.get(run.section) ?? 0) + run.count)
    }

    return counts
  }, [runs])

  const { drag } = useListDrag({
    active: editing === null && draft === null,
    listRef,
    onReorder: (moved, to) => {
      const from = moved[0]!
      const rest = runs.filter((_, index) => index !== from)

      draggedAtRef.current = performance.now()
      onMove(runs[from]!.section, rest[to]?.first ?? null)
    },
    // The name alone is the handle: the file's bookmarks and buttons are pressed.
    pressOnly: (target) => target.closest("[data-slot='file-section-title']") === null,
  })
  const dragged = drag ? files.get(runs[drag.index]?.section ?? -1) : undefined
  const targetKeyForPage = useCallback(
    (pageNumber: number) => {
      const target = activeFileOutlineTarget(runs, files, pageNumber, folds)
      return target ? `${target.kind}:${target.key}` : null
    },
    [files, folds, runs],
  )
  const outlineActive = useOutlineActive(currentPage, targetKeyForPage)
  const activeTargetKey = useOutlineActiveKey(outlineActive)
  const activeFileKey = activeTargetKey?.startsWith("file:") ? activeTargetKey.slice(5) : null
  const bookmarksActive = useDerivedOutlineActive(outlineActive, bookmarkOfTarget)

  useFollowOutlineRow({
    active,
    activeKey: activeTargetKey,
    currentPage,
    keyForPage: targetKeyForPage,
    navRef,
    paused: drag !== null || editing !== null || draft !== null,
  })

  // A file's bookmarks stand under its first run alone, so it folds once.
  const foldAll = useMemo(() => {
    const foldable = sections.filter((section) => section.outline.length > 0)
    return foldAllOf(
      folds,
      foldable.map((section) => fileFoldKey(section.id)),
      foldable.flatMap((section) => [
        fileFoldKey(section.id),
        ...foldableBookmarks(section.outline, sectionOutlineKey(section.id)),
      ]),
    )
  }, [folds, sections])

  return (
    <div className="flex h-full flex-col">
      <OutlineBar
        add={{
          active: draft !== null,
          disabled: busy,
          disabledLabel: t("annotate.historyBusy"),
          label: t("bookmarks.add"),
          onAdd: startAdd,
        }}
        fold={{
          canFold: foldAll.canFold,
          canUnfold: foldAll.canUnfold,
          foldLabel: t("sidebar.foldAll"),
          onFold: (folded) => onFoldsChange(foldAll.fold(folded)),
          unfoldLabel: t("sidebar.unfoldAll"),
        }}
      />
      <div className="relative min-h-0 flex-1" data-sidebar-drop-list>
        <nav
          aria-label={t("sidebar.files")}
          className="overlay-scroll-viewport h-full overflow-auto overscroll-contain p-2"
          data-slot="file-sections"
          ref={navRef}
        >
          <ul className="flex flex-col gap-0.5" ref={listRef}>
            {runs.map((run, index) => {
              const section = files.get(run.section)
              const rowKey = fileRunKey(run)

              if (!section) {
                return null
              }

              return (
                <FileRunRow
                  active={activeFileKey === rowKey}
                  bookmarksActive={bookmarksActive}
                  busy={busy}
                  canPaste={canPaste}
                  draft={
                    run.leads && draft?.sectionId === section.id
                      ? { path: draft.path, pageNumber: sheetNumber(draft.pageNumber, padding) }
                      : null
                  }
                  dragging={drag !== null}
                  editing={editing === rowKey}
                  editingKey={editing}
                  folded={folds.has(fileFoldKey(section.id))}
                  folds={folds}
                  index={index}
                  key={rowKey}
                  lifted={drag?.index === index}
                  navRef={navRef}
                  offset={drag?.cellOffsets[index] ?? 0}
                  onCommitDraft={commitDraft}
                  onDeleteBookmark={onDeleteBookmark}
                  onEdit={(on) => setEditing(on ? rowKey : null)}
                  onEditKey={setEditing}
                  onNavigate={(pageNumber) => {
                    if (performance.now() - draggedAtRef.current >= DRAG_CLICK_WINDOW) {
                      onNavigate(pageNumber)
                    }
                  }}
                  onFoldsChange={onFoldsChange}
                  onNavigateBookmark={onNavigate}
                  onPaste={onPaste}
                  onRemove={onRemove}
                  onRename={onRename}
                  onRenameBookmark={onRenameBookmark}
                  onToggle={() => onFoldsChange(toggledFold(folds, fileFoldKey(section.id)))}
                  // A document keeps a page; the last file's go no further.
                  removeDisabled={(filePages.get(section.id) ?? 0) >= pages.length}
                  run={run}
                  section={section}
                />
              )
            })}
          </ul>
        </nav>
        <OverlayScrollbars viewportRef={navRef} />
        <SidebarDropEdge>
          {drop === "over" ? <FilesDropMarker listRef={listRef} /> : null}
        </SidebarDropEdge>
      </div>
      {drag && dragged ? (
        <div
          className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-md border bg-background px-2 py-1.5 text-sm font-medium shadow-lg"
          style={{
            left: drag.pointer.x + drag.grip.x,
            top: drag.pointer.y + drag.grip.y,
            width: drag.width,
          }}
        >
          <FileText className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{dragged.title}</span>
        </div>
      ) : null}
    </div>
  )
}

const NO_BOOKMARKS: PdfSection["outline"] = []

/** One run of a file's pages, under the file's name. */
function FileRunRow({
  active,
  bookmarksActive,
  busy,
  canPaste,
  draft,
  dragging,
  editing,
  editingKey,
  folded,
  folds,
  index,
  lifted,
  navRef,
  offset,
  onCommitDraft,
  onDeleteBookmark,
  onEdit,
  onEditKey,
  onFoldsChange,
  onNavigate,
  onNavigateBookmark,
  onPaste,
  onRemove,
  onRename,
  onRenameBookmark,
  onToggle,
  removeDisabled,
  run,
  section,
}: {
  active: boolean
  bookmarksActive: OutlineActive
  busy: boolean
  canPaste: boolean
  draft: DraftBookmark | null
  dragging: boolean
  editing: boolean
  editingKey: string | null
  folded: boolean
  folds: OutlineFolds
  index: number
  lifted: boolean
  navRef: RefObject<HTMLElement | null>
  offset: number
  onCommitDraft: (title: string | null) => void
  onDeleteBookmark: (sectionId: number, path: number[], parentKey: string, index: number) => void
  onEdit: (editing: boolean) => void
  onEditKey: (key: string | null) => void
  onFoldsChange: (folds: OutlineFolds) => void
  onNavigate: (pageNumber: number) => void
  onNavigateBookmark: (pageNumber: number) => void
  onPaste: (sectionId: number, index: number) => void
  onRemove: (sectionId: number) => void
  onRename: (sectionId: number, title: string) => void
  onRenameBookmark: (sectionId: number, path: number[], title: string, previous: string) => void
  onToggle: () => void
  removeDisabled: boolean
  run: FileRun
  section: PdfSection
}) {
  const { t } = useTranslation()
  const macOS = isMacOS()
  const nameRef = useRef<HTMLSpanElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  // The file's own bookmarks stand under its first run, as a Save As writes them.
  const outline = run.leads ? section.outline : NO_BOOKMARKS
  const open = !dragging && !folded && (outline.length > 0 || draft !== null)
  // Kept as they are while the reader passes bookmarks, which then render
  // only the rows they light and leave.
  const deleteBookmark = useCallback(
    (path: number[], parentKey: string, bookmarkIndex: number) =>
      onDeleteBookmark(section.id, path, parentKey, bookmarkIndex),
    [onDeleteBookmark, section.id],
  )
  const editBookmark = useCallback(
    (key: string | null) => {
      if (key !== null && busy) {
        return
      }
      onEditKey(key)
    },
    [busy, onEditKey],
  )
  const renameBookmark = useCallback(
    (path: number[], title: string, previous: string) =>
      onRenameBookmark(section.id, path, title, previous),
    [onRenameBookmark, section.id],
  )

  return (
    <li
      // Hidden, not faded: the row making way slides onto its place.
      className={cn(lifted && "opacity-0")}
      data-list-index={index}
      data-run-first={run.first}
      data-section-id={section.id}
      style={offset ? { transform: `translateY(${offset}px)` } : undefined}
    >
      {/* Off while the name is typed: the field keeps the WebView's own cut,
          copy and paste menu. Also off on macOS, where native NSMenu handles
          right-clicks directly. */}
      <ContextMenu disabled={macOS || editing} onOpenChange={setMenuOpen}>
        <ContextMenuTrigger
          render={
            <div
              className={cn(
                FILE_ROW_CLASS,
                active && "bg-sidebar-accent text-sidebar-accent-foreground",
              )}
              data-outline-current={active ? "" : undefined}
              data-slot="file-section-row"
              onContextMenu={
                macOS
                  ? (event) => {
                      if (editing) {
                        return
                      }

                      event.preventDefault()
                      const fileActions: FileMenuActions = {
                        canPaste,
                        onPaste: (end) =>
                          onPaste(section.id, end === "start" ? run.first : run.first + run.count),
                        onRemove: () => onRemove(section.id),
                        onRename: () => onEdit(true),
                        removeDisabled,
                      }

                      void popupNativeContextMenu(buildFileMenuItems(fileActions, t)).then(
                        (chosen) => {
                          if (chosen) {
                            runFileMenuAction(chosen, fileActions)
                          }
                        },
                      )
                    }
                  : undefined
              }
            />
          }
        >
          <button
            aria-expanded={outline.length > 0 ? open : undefined}
            // Its own name, not the title the file's name beside it goes by.
            aria-label={t(folded ? "sidebar.unfoldItem" : "sidebar.foldItem", {
              name: section.title,
            })}
            className={cn(
              "grid size-6 shrink-0 place-items-center rounded text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
              outline.length === 0 && "invisible",
            )}
            onClick={onToggle}
            tabIndex={outline.length === 0 ? -1 : 0}
            type="button"
          >
            <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
          </button>
          {editing ? (
            <FileTitleEditor
              label={t("sidebar.fileName")}
              onDone={(title) => {
                onEdit(false)

                if (title !== null) {
                  onRename(section.id, title)
                }
              }}
              title={section.title}
            />
          ) : (
            <HintTooltip
              label={section.title}
              side="right"
              // Only a name the column cut short has more to say.
              cutShort={nameRef}
            >
              <button
                aria-current={active ? "location" : undefined}
                className={FILE_ROW_NAME_CLASS}
                data-slot="file-section-title"
                onClick={() => onNavigate(run.first)}
                onDoubleClick={() => onEdit(true)}
                type="button"
              >
                <FileText
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground",
                    active && "text-primary",
                  )}
                />
                <span className="truncate" ref={nameRef}>
                  {section.title}
                </span>
                <FileRowCount count={run.count} slot="file-section-count" />
              </button>
            </HintTooltip>
          )}
          {editing ? null : (
            <FileRowTools
              name={section.title}
              onRemove={() => onRemove(section.id)}
              onRename={() => onEdit(true)}
              removeDisabled={removeDisabled}
              slot="file-section"
            />
          )}
        </ContextMenuTrigger>
        {/* Gone with the menu, not faded out after it: a menu still on screen
            holds focus in itself, and would take it back from the field a
            rename has just put the caret in. */}
        {menuOpen ? (
          <FileMenuContent
            canPaste={canPaste}
            onPaste={(end) =>
              onPaste(section.id, end === "start" ? run.first : run.first + run.count)
            }
            onRemove={() => onRemove(section.id)}
            onRename={() => onEdit(true)}
            removeDisabled={removeDisabled}
          />
        ) : null}
      </ContextMenu>
      {open ? (
        <ul className="pl-5">
          <OutlineActiveContext.Provider value={bookmarksActive}>
            <BookmarkItems
              busy={busy}
              draft={draft}
              editingKey={editingKey}
              folds={folds}
              items={outline}
              navRef={navRef}
              onCommitDraft={onCommitDraft}
              onDelete={deleteBookmark}
              onEdit={editBookmark}
              onFoldsChange={onFoldsChange}
              onNavigate={onNavigateBookmark}
              onRename={renameBookmark}
              parentKey={sectionOutlineKey(section.id)}
              // A level under the file's arrow: a flat outline keeps the
              // arrows' room too, or its icons would line up with the name's.
              tree
            />
          </OutlineActiveContext.Provider>
        </ul>
      ) : null}
    </li>
  )
}

/** The bar between the runs files would go between, drawn over the list in
    the drop edge's own space: in front of a run's name, or after the last. */
function FilesDropMarker({ listRef }: { listRef: RefObject<HTMLUListElement | null> }) {
  const point = useSidebarDropPoint()
  const markerRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<{ left: number; top: number; width: number } | null>(null)

  useLayoutEffect(() => {
    const list = listRef.current
    const host = markerRef.current?.parentElement

    if (!list || !host) {
      setBox(null)
      return
    }

    const { before, rows } = runLanding(list, point?.y ?? null)
    const last = rows.at(-1)

    if (!last) {
      setBox(null)
      return
    }

    // In the middle of the list's own gap between two runs.
    const half = parseFloat(getComputedStyle(list).rowGap) / 2 || 0
    const edge = before
      ? before.item.getBoundingClientRect().top - half
      : last.item.getBoundingClientRect().bottom + half
    // Clear of the dashed line at either side.
    const origin = dropEdgeOrigin(host)
    const span = list.getBoundingClientRect()

    setBox({
      left: span.left - origin.left + 4,
      top: edge - origin.top - 1.5,
      width: span.width - 8,
    })
  }, [listRef, point])

  return (
    <div
      className="absolute h-[3px] rounded-full bg-primary"
      data-testid="files-drop-marker"
      hidden={box === null}
      ref={markerRef}
      style={box ?? undefined}
    />
  )
}
