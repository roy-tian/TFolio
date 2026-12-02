import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import {
  ArrowRightToLine,
  ChevronDown,
  CopyX,
  ExternalLink,
  FilePlus2,
  FileSignature,
  House,
  LoaderCircle,
  Plus,
  SquareX,
  X,
} from "lucide-react"
import { useTranslation } from "react-i18next"

import fileTinyIcon from "@/assets/brand/file-tiny.svg"
import { HintTooltip, HintTooltipGroup } from "@/components/HintTooltip"
import { OverlayScrollbars } from "@/components/OverlayScrollbars"
import { SignatureBadge } from "@/components/SignatureBadge"
import { ToolbarTooltip } from "@/components/ToolbarTooltip"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { useListDrag, type ListDragState } from "@/hooks/useListDrag"
import { useNativeDropdown } from "@/hooks/useNativeDropdown"
import { useSidebarSized } from "@/hooks/useSidebar"
import type { AppendOffer } from "@/hooks/usePageCarry"
import {
  HOME_TAB_ID,
  panelElementId,
  tabElementId,
  tabIdForKey,
  type OtherTabs,
  type TabId,
} from "@/lib/documentTabs"
import { TAB_SPRING_MS } from "@/lib/pageCarry"
import { popupNativeContextMenu, type NativeContextMenuItem } from "@/lib/nativeMenu"
import { signatureMark, type PdfSignatures } from "@/lib/pdf"
import { isMacOS } from "@/lib/platform"
import { shortcuts } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"

export type DocumentTabItem = {
  dirty: boolean
  /** Intact signatures mark a tab still bound to the signed file it opened. */
  document: { signatures: PdfSignatures }
  id: number
  name: string
  saving?: boolean
}

/** A dragged tab's ghost stays in sight at the window's edge, where the
    pointer has gone past it: the drag is still this window's to answer. */
const GHOST_EDGE_MARGIN = 4

type DocumentTabsProps = {
  activeId: TabId
  /** The tab whose end a release adds carried pages to — see `usePageCarry`. */
  appendOffer: AppendOffer | null
  /** The tab carried pages are resting on, which is about to open under them
      — see `usePageCarry`. The bar beneath counts the rest out. */
  armedTabId: number | null
  /** The page count a release on the strip's open space makes a new PDF of. */
  newDocumentOffer: number | null
  onActivate: (tabId: TabId) => void
  onClose: (documentId: number) => void
  onCloseAll: () => void
  /** Closes the document tabs around this one, as `otherTabIds` picks them. */
  onCloseOthers: (documentId: number, which: OtherTabs) => void
  onNew: () => void
  /** Reorders the document tabs, both indices among them; home stays first. */
  onReorder: (from: number, to: number) => void
  /** A release the strip did not keep: the workspace owns where the tab goes —
      another window, or a new one of its own. */
  onTabDropOutside?: (documentId: number, point: { x: number; y: number }) => void
  /** Follows a drag that has left the strip by the dragged tab's name, so the
      windows it passes over can say so; a null name reports the drag over
      wherever it went. */
  onTabDragMove?: (name: string | null, point: { x: number; y: number }) => void
  /** The context menu's ask: the tab becomes a window of its own. */
  onMoveToNewWindow?: (documentId: number) => void
  opening: boolean
  tabs: DocumentTabItem[]
}

// Document tabs pull `mb-[-1px]` over the strip's border so the selected one
// melts into the white panel below it; see the home tab for the exception.
const tabClassName =
  "group/tab relative flex h-8 items-center rounded-t-md border border-b-0"

/** The tab in hand, portalled above the strip and its clipped scroller so it
    follows the pointer past either edge. */
function TabDragGhost({ drag, tab }: {
  drag: ListDragState
  tab: DocumentTabItem
}) {
  const mark = signatureMark(tab.document.signatures)

  return createPortal(
    <div
      aria-hidden
      className="pointer-events-none fixed z-60 flex select-none items-center gap-1.5 rounded-md border bg-background px-3 text-sm text-foreground shadow-lg"
      data-slot="tab-drag-ghost"
      style={{
        height: drag.height,
        left: Math.min(
          Math.max(drag.pointer.x + drag.grip.x, GHOST_EDGE_MARGIN),
          window.innerWidth - drag.width - GHOST_EDGE_MARGIN,
        ),
        top: Math.min(
          Math.max(drag.pointer.y + drag.grip.y, GHOST_EDGE_MARGIN),
          window.innerHeight - drag.height - GHOST_EDGE_MARGIN,
        ),
        width: drag.width,
      }}
    >
      <img alt="" className="size-4 shrink-0" draggable={false} src={fileTinyIcon} />
      {tab.dirty ? (
        <span className="size-2 shrink-0 rounded-full bg-primary" />
      ) : null}
      <span className="truncate">{tab.name}</span>
      {mark ? (
        <FileSignature
          className={cn(
            "ml-auto size-3.5 shrink-0",
            mark === "broken" ? "text-warning" : "text-muted-foreground",
          )}
        />
      ) : null}
    </div>,
    document.body,
  )
}

/** Lists every tab once the strip scrolls. Its own component so its open
    state goes with it when the strip stops scrolling. */
function TabListMenu({
  activeId,
  onActivate,
  tabs,
}: Pick<DocumentTabsProps, "activeId" | "onActivate" | "tabs">) {
  const { t } = useTranslation()
  const menu = useNativeDropdown(() => ({
    choose: (chosen) => {
      const tab = tabs.find((candidate) => String(candidate.id) === chosen)
      if (tab) {
        onActivate(tab.id)
      }
    },
    items: tabs.map((tab) => ({
      checked: tab.id === activeId,
      id: String(tab.id),
      kind: "item",
      // AppKit's item has no room for the WebView list's dot.
      label: tab.dirty ? `• ${tab.name}` : tab.name,
    })),
  }))

  return (
    <DropdownMenu {...menu}>
      <ToolbarTooltip label={t("tabs.listAll")} side="top">
        <DropdownMenuTrigger
          render={
            <Button
              aria-label={t("tabs.listAll")}
              className="mb-0.5 shrink-0"
              data-slot="tab-overflow-menu"
              size="icon-sm"
              variant="ghost"
            />
          }
        >
          <ChevronDown />
        </DropdownMenuTrigger>
      </ToolbarTooltip>
      <DropdownMenuContent align="end" className="w-64">
        {tabs.map((tab) => (
          <DropdownMenuItem
            className={cn(
              "justify-between gap-2",
              tab.id === activeId && "bg-accent/60",
            )}
            key={tab.id}
            onClick={() => onActivate(tab.id)}
          >
            <img alt="" className="size-4 shrink-0" draggable={false} src={fileTinyIcon} />
            <span className="min-w-0 flex-1 truncate">{tab.name}</span>
            {signatureMark(tab.document.signatures) ? (
              <FileSignature
                aria-label={t(
                  signatureMark(tab.document.signatures) === "broken"
                    ? "signatures.brokenCount"
                    : "signatures.count",
                  { count: tab.document.signatures.count },
                )}
                className={cn(
                  "size-3.5 shrink-0",
                  signatureMark(tab.document.signatures) === "broken"
                    ? "text-warning"
                    : "text-muted-foreground",
                )}
                role="img"
              />
            ) : null}
            {tab.saving ? (
              <Spinner
                aria-label={t("tabs.saving")}
                className="size-3.5 shrink-0 text-primary"
                data-tab-saving=""
              />
            ) : tab.dirty ? (
              <span
                aria-label={t("tabs.unsaved")}
                className="size-2 shrink-0 rounded-full bg-primary"
              />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function DocumentTabs({
  activeId,
  appendOffer,
  armedTabId,
  newDocumentOffer,
  onActivate,
  onClose,
  onCloseAll,
  onCloseOthers,
  onNew,
  onReorder,
  onTabDropOutside,
  onTabDragMove,
  onMoveToNewWindow,
  opening,
  tabs,
}: DocumentTabsProps) {
  const { t } = useTranslation()
  const macOS = isMacOS()
  const scrollerRef = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const sizeStrip = useSidebarSized(stripRef)
  const [scrolls, setScrolls] = useState(false)
  const tabIds: TabId[] = [HOME_TAB_ID, ...tabs.map((tab) => tab.id)]
  const reorderable = tabs.length > 1
  // The strip's handle is the tab itself; only its close button is pressed.
  const { drag } = useListDrag({
    active: reorderable,
    axis: "x",
    listRef: scrollerRef,
    // A tab is never carried with others, so only the pressed one moves.
    onReorder: (moved, to) => onReorder(moved[0]!, to),
    onDropOutside: onTabDropOutside
      ? (point, index) => {
          const tab = tabs[index]

          if (tab) {
            onTabDropOutside(tab.id, point)
          }
        }
      : undefined,
    // The strip, not the scroller, bounds the drop: its trailing spacer and
    // the actions beside the list read as strip rather than as out.
    dropAreaRef: stripRef,
    pressOnly: (target) => target.closest("[data-tab-close]") !== null,
  })
  // A finished drag ends in a click-shaped burst on the tab it lifted, which
  // must not read as an activation — for that one tab only, so a pressless
  // click (WebDriver's) on any other still activates. The next real press,
  // anywhere, ends the drag's claim outright.
  const draggedClickRef = useRef<number | null>(null)

  useEffect(() => {
    if (drag) {
      draggedClickRef.current = tabs[drag.index]?.id ?? null
    }
  }, [drag, tabs])

  useEffect(() => {
    const clearDraggedClick = () => {
      draggedClickRef.current = null
    }

    document.addEventListener("pointerdown", clearDraggedClick, true)
    return () =>
      document.removeEventListener("pointerdown", clearDraggedClick, true)
  }, [])

  const draggedTab = drag ? tabs[drag.index] : undefined

  // Where the drag has gone is the workspace's to answer for: it owns the
  // other windows the tab could land on and the highlighting they show. Only
  // the moves that leave the strip are worth a word, and the drag's end is.
  const dragOutside = drag?.outside ? drag.pointer : null
  const reportedDragRef = useRef(false)

  useEffect(() => {
    if (dragOutside && draggedTab) {
      reportedDragRef.current = true
      onTabDragMove?.(draggedTab.name, dragOutside)
    } else if (reportedDragRef.current) {
      reportedDragRef.current = false
      onTabDragMove?.(null, { x: 0, y: 0 })
    }
  }, [dragOutside, draggedTab, onTabDragMove])

  useEffect(() => {
    const scroller = scrollerRef.current

    if (!scroller) {
      return
    }

    const measure = () => {
      setScrolls(scroller.scrollWidth - scroller.clientWidth > 1)
    }

    measure()

    const observer = new ResizeObserver(measure)
    observer.observe(scroller)

    return () => observer.disconnect()
  }, [tabs.length])

  // Also when `scrolls` flips: the menu button appearing takes its width off
  // the strip, which would otherwise clip the tab just scrolled into view.
  useEffect(() => {
    document.getElementById(tabElementId(activeId))?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    })
  }, [activeId, scrolls, tabs.length])

  const handleKeyDown = (event: React.KeyboardEvent, tabId: TabId) => {
    const targetId = tabIdForKey(tabIds, tabId, event.key)

    if (targetId === null) {
      return
    }

    event.preventDefault()
    onActivate(targetId)
    requestAnimationFrame(() => {
      document.getElementById(tabElementId(targetId))?.focus()
    })
  }

  const homeSelected = activeId === HOME_TAB_ID

  return (
    // A sidebar page drag hit-tests `data-tab-strip` to carry pages off its
    // column: resting on a tab opens it, and `data-strip-space` makes a new PDF.
    <div
      className="fixed top-(--toolbar-height) right-0 left-(--sidebar-inset) z-40 flex h-(--document-tabs-height) items-end gap-1 border-b bg-muted px-2"
      data-tab-strip
      ref={sizeStrip}
    >
      {/* The new and list actions sit outside the tablist: they are not tabs,
          and arrow-key tab navigation must not land on them. */}
      <div
        aria-label={t("tabs.list")}
        className="flex h-full min-w-0 items-end"
        role="tablist"
      >
        <button
          aria-controls={panelElementId(HOME_TAB_ID)}
          aria-selected={homeSelected}
          className={cn(
            // No overlap here, unlike document tabs: below the strip lies the
            // home tab's zinc backdrop, and the selected tab eating the border
            // row would leave a stray white pixel line under itself.
            tabClassName,
            "shrink-0 gap-1.5 px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            homeSelected
              ? "bg-background text-foreground"
              : "border-transparent text-muted-foreground hover:bg-background/60 hover:text-foreground",
          )}
          id={tabElementId(HOME_TAB_ID)}
          onClick={() => onActivate(HOME_TAB_ID)}
          onKeyDown={(event) => handleKeyDown(event, HOME_TAB_ID)}
          role="tab"
          tabIndex={homeSelected ? 0 : -1}
          type="button"
        >
          <House className="size-4" />
          <span>{t("tabs.home")}</span>
        </button>

        <div className="relative flex h-full min-w-0">
          {/* `overflow-x` alone promotes the other axis to `auto`, and each tab's
              `mb-[-1px]` is then overflow enough for a scrollbar to appear. */}
          <div
            className="overlay-scroll-viewport flex h-full min-w-0 items-end overflow-x-auto overflow-y-hidden"
            ref={scrollerRef}
          >
            <HintTooltipGroup>
              {tabs.map((tab, index) => {
                const selected = tab.id === activeId
                const armed = tab.id === armedTabId
                const appendCount =
                  appendOffer?.tabId === tab.id ? appendOffer.count : null
                // A selected tab is parted from its neighbours by its own border;
                // between two unselected ones nothing marks where one ends.
                const previousId: TabId = tabs[index - 1]?.id ?? HOME_TAB_ID
                const divided = !selected && previousId !== activeId
                const wayOffset = drag?.cellOffsets[index] ?? 0
                const mark = signatureMark(tab.document.signatures)

                return (
                  <ContextMenu disabled={macOS} key={tab.id}>
                    {/* A tab is its own menu trigger: the entries below act on
                        or from this tab, and no other surface here has any. */}
                    <ContextMenuTrigger
                      render={
                        <div
                          className={cn(
                            tabClassName,
                            "mb-[-1px] w-44 min-w-28 max-w-56",
                            selected
                              ? "bg-background text-foreground"
                              : "border-transparent text-muted-foreground hover:bg-background/60 hover:text-foreground",
                            divided &&
                              "before:pointer-events-none before:absolute before:inset-y-2 before:left-0 before:w-px before:bg-border",
                            // Held pages are over this tab: it reads as the one they are
                            // about to be taken to, ahead of it actually opening.
                            (armed || appendCount !== null) &&
                              "border-primary bg-background text-foreground",
                            drag &&
                              drag.index !== index &&
                              "transition-transform duration-200 ease-out",
                            // The portal ghost carries this tab; the real one stays as
                            // the hole the others slide around to fill.
                            drag?.index === index && "opacity-0",
                          )}
                          data-document-tab={tab.id}
                          data-list-index={index}
                          onContextMenu={
                            macOS
                              ? (event) => {
                                  event.preventDefault()

                                  const items: NativeContextMenuItem[] = [
                                    {
                                      kind: "item",
                                      id: "tab-move-new-window",
                                      label: t("tabs.moveToNewWindow"),
                                    },
                                    { kind: "separator" },
                                    {
                                      kind: "item",
                                      id: "tab-close",
                                      label: t("tabs.close", { name: tab.name }),
                                    },
                                  ]

                                  if (tabs.length > 1) {
                                    items.push({
                                      kind: "item",
                                      id: "tab-close-others",
                                      label: t("tabs.closeOthers"),
                                    })
                                  }

                                  if (index < tabs.length - 1) {
                                    items.push({
                                      kind: "item",
                                      id: "tab-close-right",
                                      label: t("tabs.closeToRight"),
                                    })
                                  }

                                  if (tabs.length > 1) {
                                    items.push({
                                      kind: "item",
                                      id: "tab-close-all",
                                      label: t("tabs.closeAll"),
                                    })
                                  }

                                  void popupNativeContextMenu(items).then((chosen) => {
                                    switch (chosen) {
                                      case "tab-move-new-window":
                                        onMoveToNewWindow?.(tab.id)
                                        break
                                      case "tab-close":
                                        onClose(tab.id)
                                        break
                                      case "tab-close-others":
                                        onCloseOthers(tab.id, "all")
                                        break
                                      case "tab-close-right":
                                        onCloseOthers(tab.id, "right")
                                        break
                                      case "tab-close-all":
                                        onCloseAll()
                                        break
                                    }
                                  })
                                }
                              : undefined
                          }
                          style={{
                            transform:
                              wayOffset === 0
                                ? undefined
                                : `translateX(${wayOffset}px)`,
                          }}
                        />
                      }
                    >
                    {/* The workspace puts focus on this button after every open,
                        and a hint opened by that would stand over the strip. */}
                    <HintTooltip inDelayGroup label={tab.name} openOnFocus={false}>
                      <button
                        aria-controls={panelElementId(tab.id)}
                        aria-selected={selected}
                        className="flex h-full min-w-0 flex-1 cursor-default items-center gap-1.5 px-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        id={tabElementId(tab.id)}
                        onClick={(event) => {
                          if (draggedClickRef.current === tab.id) {
                            draggedClickRef.current = null
                            return
                          }

                          // Starting a drag cancels the press's native focus, so
                          // the click that survives puts it back itself.
                          event.currentTarget.focus()
                          onActivate(tab.id)
                        }}
                        onKeyDown={(event) => handleKeyDown(event, tab.id)}
                        role="tab"
                        tabIndex={selected ? 0 : -1}
                        type="button"
                      >
                        <img alt="" className="size-4 shrink-0" draggable={false} src={fileTinyIcon} />
                        {tab.saving ? (
                          <Spinner
                            aria-label={t("tabs.saving")}
                            className="size-3.5 shrink-0 text-primary"
                            data-tab-saving=""
                          />
                        ) : tab.dirty ? (
                          <span
                            aria-label={t("tabs.unsaved")}
                            className="size-2 shrink-0 rounded-full bg-primary"
                          />
                        ) : null}
                        <span className="truncate">{tab.name}</span>
                      </button>
                    </HintTooltip>
                    {/* Beside the tab's button, not in it: its own hint, and
                        no text added to the name the button reads as. */}
                    {mark ? (
                      <SignatureBadge
                        broken={mark === "broken"}
                        className="size-6"
                        count={tab.document.signatures.count}
                        inDelayGroup
                        onClick={() => {
                          if (draggedClickRef.current === tab.id) {
                            draggedClickRef.current = null
                            return
                          }

                          onActivate(tab.id)
                        }}
                      />
                    ) : null}
                    {/* Runs the length of the wait the tab is about to end: the
                        dwell itself, so the bar cannot promise a different one. */}
                    {armed ? (
                      <span
                        aria-hidden
                        className="pointer-events-none absolute inset-x-1 bottom-1 h-1 origin-left animate-tab-spring rounded-full bg-primary"
                        data-tab-spring
                        style={{ animationDuration: `${TAB_SPRING_MS}ms` }}
                      />
                    ) : null}
                    <HintTooltip label={t("tabs.close", { name: tab.name })}>
                      <button
                        aria-label={t("tabs.close", { name: tab.name })}
                        className="mr-1 grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                        data-tab-close
                        onClick={() => onClose(tab.id)}
                        tabIndex={selected ? 0 : -1}
                        type="button"
                      >
                        <X className="size-3.5" />
                      </button>
                    </HintTooltip>
                    {/* Over the close button, which no drag can reach, so the
                        name keeps its width. */}
                    {appendCount !== null ? (
                      <span
                        aria-hidden
                        className="pointer-events-none absolute top-1.5 right-1 flex h-4.5 items-center rounded-full bg-primary px-1.5 text-xs leading-none font-medium text-primary-foreground tabular-nums"
                        data-append-offer
                      >
                        +{appendCount}
                      </span>
                    ) : null}
                    </ContextMenuTrigger>
                    <ContextMenuContent>
                      <ContextMenuItem
                        data-action="tab-move-new-window"
                        onClick={() => onMoveToNewWindow?.(tab.id)}
                      >
                        <ExternalLink />
                        {t("tabs.moveToNewWindow")}
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        data-action="tab-close"
                        onClick={() => onClose(tab.id)}
                      >
                        <X />
                        {t("tabs.close", { name: tab.name })}
                      </ContextMenuItem>
                      {/* Absent rather than disabled when they would close no
                          tab, or only this one, as its own entry already does. */}
                      {tabs.length > 1 ? (
                        <ContextMenuItem
                          data-action="tab-close-others"
                          onClick={() => onCloseOthers(tab.id, "all")}
                        >
                          <CopyX />
                          {t("tabs.closeOthers")}
                        </ContextMenuItem>
                      ) : null}
                      {index < tabs.length - 1 ? (
                        <ContextMenuItem
                          data-action="tab-close-right"
                          onClick={() => onCloseOthers(tab.id, "right")}
                        >
                          <ArrowRightToLine />
                          {t("tabs.closeToRight")}
                        </ContextMenuItem>
                      ) : null}
                      {tabs.length > 1 ? (
                        <ContextMenuItem
                          data-action="tab-close-all"
                          onClick={onCloseAll}
                        >
                          <SquareX />
                          {t("tabs.closeAll")}
                        </ContextMenuItem>
                      ) : null}
                    </ContextMenuContent>
                  </ContextMenu>
                )
              })}
            </HintTooltipGroup>
          </div>
          {/* Thin: a full bar would take the bottom third of every tab. */}
          <OverlayScrollbars thin viewportRef={scrollerRef} />
        </div>
      </div>

      <ToolbarTooltip
        label={t("tabs.newPdf")}
        shortcut={shortcuts.new}
        side="top"
      >
        <Button
          aria-label={t("tabs.newPdf")}
          className="mb-0.5 shrink-0"
          data-slot="tab-new-document"
          disabled={opening}
          onClick={onNew}
          size="icon-sm"
          variant="ghost"
        >
          {opening ? <LoaderCircle className="animate-spin" /> : <Plus />}
        </Button>
      </ToolbarTooltip>

      {scrolls ? (
        <TabListMenu activeId={activeId} onActivate={onActivate} tabs={tabs} />
      ) : null}

      <div
        className="relative h-full min-w-8 flex-1 self-stretch"
        data-strip-space
        data-tauri-drag-region="deep"
      >
        {/* Over the space it describes, never beside it: a target that pushed
            the strip's buttons over would slide out from under the pointer. */}
        {newDocumentOffer !== null ? (
          <div
            className="pointer-events-none absolute inset-x-0 top-1 bottom-0.5 flex items-center justify-center gap-1.5 overflow-hidden rounded-md border-2 border-dashed border-primary/60 bg-primary/5 px-2 text-sm font-medium text-foreground"
            data-new-document-offer
          >
            <FilePlus2 className="size-4 shrink-0" />
            <span className="truncate">
              {t("tabs.newFromPages", { count: newDocumentOffer })}
            </span>
          </div>
        ) : null}
      </div>

      {drag && draggedTab ? <TabDragGhost drag={drag} tab={draggedTab} /> : null}
    </div>
  )
}
